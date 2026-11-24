import { describe, expect, it } from 'vitest';
import { getContractAddress, type Address, type Hex } from 'viem';
import { ARACHNID_PROXY_RUNTIME_BYTECODE, ARACHNID_PROXY_RUNTIME_CODE_HASH } from '../src/factories.ts';
import { DETERMINISTIC_CREATE2_PROXY, findDeploymentTransaction, type RpcBlockWithTransactions, type RpcClient } from '../src/rpc.ts';

const DEPLOYER = '0x1111111111111111111111111111111111111111' as Address;
const OTHER_EOA = '0x2222222222222222222222222222222222222222' as Address;
const DEPLOY_NONCE = 7n;
const CONTRACT_ADDR = getContractAddress({ from: DEPLOYER, nonce: DEPLOY_NONCE });
const DEPLOY_TX_HASH = `0x${'aa'.repeat(32)}` as Hex;
const OTHER_TX_HASH = `0x${'bb'.repeat(32)}` as Hex;
const DEPLOY_INPUT = '0x6080604052deadbeef' as Hex;
const RUNTIME_CODE = '0x6080604052' as Hex;

function createMockRpc(opts: { latestBlock: bigint; deployBlock: bigint; blockTimeSec?: bigint; isCreate1?: boolean; prunedBelowBlock?: bigint }): RpcClient {
    const blockTime = opts.blockTimeSec ?? 12n;
    const genesisTs = 1_700_000_000n;
    const isCreate1 = opts.isCreate1 ?? true;

    return {
        async getChainId() {
            return 1;
        },
        async getBlockNumber() {
            return opts.latestBlock;
        },
        async getCode(address, blockNumber) {
            const bn = blockNumber ?? opts.latestBlock;
            if (opts.prunedBelowBlock !== undefined && bn < opts.prunedBelowBlock) {
                throw new Error(`missing trie node at block ${bn} (state is not available)`);
            }
            if (address.toLowerCase() === CONTRACT_ADDR.toLowerCase() && bn >= opts.deployBlock) {
                return RUNTIME_CODE;
            }
            return '0x';
        },
        async getBlockHeader(blockNumber) {
            return {
                number: blockNumber,
                timestamp: genesisTs + blockNumber * blockTime,
            };
        },
        async getBlockWithTransactions(blockNumber): Promise<RpcBlockWithTransactions> {
            const base = {
                number: blockNumber,
                timestamp: genesisTs + blockNumber * blockTime,
            };
            if (blockNumber !== opts.deployBlock) {
                return { ...base, transactions: [] };
            }
            if (!isCreate1) {
                return {
                    ...base,
                    transactions: [
                        {
                            hash: OTHER_TX_HASH,
                            blockNumber,
                            from: OTHER_EOA,
                            to: '0x3333333333333333333333333333333333333333',
                            nonce: 1,
                            input: '0x12345678',
                        },
                    ],
                };
            }
            return {
                ...base,
                transactions: [
                    {
                        hash: OTHER_TX_HASH,
                        blockNumber,
                        from: OTHER_EOA,
                        to: null,
                        nonce: 0,
                        input: '0x6000',
                    },
                    {
                        hash: DEPLOY_TX_HASH,
                        blockNumber,
                        from: DEPLOYER,
                        to: null,
                        nonce: Number(DEPLOY_NONCE),
                        input: DEPLOY_INPUT,
                    },
                ],
            };
        },
        async getTransaction(hash) {
            if (hash === DEPLOY_TX_HASH) {
                return {
                    hash: DEPLOY_TX_HASH,
                    blockNumber: opts.deployBlock,
                    from: DEPLOYER,
                    to: null,
                    nonce: Number(DEPLOY_NONCE),
                    input: DEPLOY_INPUT,
                };
            }
            return null;
        },
        async getTransactionReceipt(hash) {
            if (hash === DEPLOY_TX_HASH) {
                return {
                    contractAddress: CONTRACT_ADDR,
                    blockNumber: opts.deployBlock,
                    status: 'success',
                };
            }
            return null;
        },
    };
}

describe('RPC deployment discovery', () => {
    it('gallops backward from latest and identifies EOA CREATE1 tx with zero header queries', async () => {
        const rpc = createMockRpc({ latestBlock: 1_000_000n, deployBlock: 734_219n });

        const info = await findDeploymentTransaction(rpc, {
            address: CONTRACT_ADDR,
            latestBlock: 1_000_000n,
            chainId: 1,
        });

        expect(info.found).toBe(true);
        expect(info.method).toBe('CREATE1');
        expect(info.blockNumber).toBe(734_219n);
        expect(info.txHash).toBe(DEPLOY_TX_HASH);
        expect(info.deployer).toBe(DEPLOYER);
        expect(info.txInput).toBe(DEPLOY_INPUT);
        expect(info.searchRange!.rpcCalls).toBeLessThan(30);
    });

    it('uses recent-first galloping search to cut RPC calls for recently deployed contracts', async () => {
        const latest = 25_000_000n;
        const recentRpc = createMockRpc({ latestBlock: latest, deployBlock: latest - 100n, blockTimeSec: 12n });
        const recentInfo = await findDeploymentTransaction(recentRpc, {
            address: CONTRACT_ADDR,
            latestBlock: latest,
            chainId: 1,
        });
        expect(recentInfo.found).toBe(true);
        expect(recentInfo.blockNumber).toBe(latest - 100n);
        // 1-day probe narrows to 7,200 blocks -> ~14 getCode calls + block + receipt = 16
        expect(recentInfo.searchRange!.rpcCalls).toBeLessThanOrEqual(17);
    });

    it('treats --within-days and --min-block as soft hints and automatically expands backward when deployed earlier', async () => {
        // Contract deployed 400,000 blocks ago (~9 days on a 2s L2), user guesses --within-days 2
        const rpc = createMockRpc({
            latestBlock: 1_000_000n,
            deployBlock: 600_000n,
            blockTimeSec: 2n,
        });

        const viaWithinDays = await findDeploymentTransaction(rpc, {
            address: CONTRACT_ADDR,
            latestBlock: 1_000_000n,
            withinDays: 2,
            chainId: 10, // OP Mainnet (2s)
        });
        expect(viaWithinDays.found).toBe(true);
        expect(viaWithinDays.blockNumber).toBe(600_000n);

        // User passes --min-block 900_000 (too recent), still expands backward and finds 600_000
        const viaMinBlock = await findDeploymentTransaction(rpc, {
            address: CONTRACT_ADDR,
            latestBlock: 1_000_000n,
            minBlock: 900_000n,
            chainId: 10,
        });
        expect(viaMinBlock.found).toBe(true);
        expect(viaMinBlock.blockNumber).toBe(600_000n);
    });

    it('gracefully falls back to history-unavailable on pruned/non-archive RPC nodes', async () => {
        const rpc = createMockRpc({
            latestBlock: 1_000_000n,
            deployBlock: 100_000n,
            prunedBelowBlock: 950_000n,
        });

        const info = await findDeploymentTransaction(rpc, {
            address: CONTRACT_ADDR,
            latestBlock: 1_000_000n,
            chainId: 1,
        });

        expect(info.found).toBe(false);
        expect(info.method).toBe('history-unavailable');
        expect(info.reason).toMatch(/historical state/);
    });

    it('handles genesis predeploys (bytecode already present at block 0)', async () => {
        const rpc = createMockRpc({
            latestBlock: 10_000n,
            deployBlock: 0n,
        });

        const info = await findDeploymentTransaction(rpc, {
            address: CONTRACT_ADDR,
            latestBlock: 10_000n,
            chainId: 1,
        });

        expect(info.found).toBe(false);
        expect(info.method).toBe('history-unavailable');
        expect(info.blockNumber).toBe(0n);
        expect(info.reason).toMatch(/genesis block 0/);
    });

    it('falls back cleanly with unsupported-factory when deployed by a custom factory', async () => {
        const rpc = createMockRpc({
            latestBlock: 1000n,
            deployBlock: 420n,
            isCreate1: false,
        });

        const info = await findDeploymentTransaction(rpc, {
            address: CONTRACT_ADDR,
            latestBlock: 1000n,
        });

        expect(info.found).toBe(false);
        expect(info.method).toBe('unsupported-factory');
        expect(info.blockNumber).toBe(420n);
        expect(info.reason).toMatch(/custom factory/);
    });

    it('supports direct --tx-hash shortcut without block search', async () => {
        const rpc = createMockRpc({ latestBlock: 1000n, deployBlock: 420n });

        const info = await findDeploymentTransaction(rpc, {
            address: CONTRACT_ADDR,
            latestBlock: 1000n,
            txHash: DEPLOY_TX_HASH,
        });

        expect(info.found).toBe(true);
        expect(info.method).toBe('tx-hash');
        expect(info.blockNumber).toBe(420n);
        expect(info.txInput).toBe(DEPLOY_INPUT);
    });

    it('discovers CREATE2 deployments via Arachnid Deterministic Deployment Proxy and verifies factory bytecode hash', async () => {
        const salt = `0x${'12'.repeat(32)}` as Hex;
        const initCode = '0x6080604052600080fd' as Hex;
        const create2Addr = getContractAddress({
            opcode: 'CREATE2',
            from: DETERMINISTIC_CREATE2_PROXY,
            salt,
            bytecode: initCode,
        });
        const calldata = `${salt}${initCode.slice(2)}` as Hex;
        const create2TxHash = `0x${'dd'.repeat(32)}` as Hex;

        const makeFactoryRpc = (factoryRuntimeCode: Hex): RpcClient => ({
            async getChainId() {
                return 42161;
            },
            async getBlockNumber() {
                return 200n;
            },
            async getCode(address, blockNumber) {
                if (address.toLowerCase() === DETERMINISTIC_CREATE2_PROXY.toLowerCase()) {
                    return factoryRuntimeCode;
                }
                if (address.toLowerCase() === create2Addr.toLowerCase() && (blockNumber ?? 200n) >= 123n) {
                    return RUNTIME_CODE;
                }
                return '0x';
            },
            async getBlockHeader(blockNumber) {
                return { number: blockNumber, timestamp: 1_700_000_000n + blockNumber };
            },
            async getBlockWithTransactions(blockNumber) {
                return {
                    number: blockNumber,
                    timestamp: 1_700_000_000n + blockNumber,
                    transactions:
                        blockNumber === 123n
                            ? [
                                  {
                                      hash: create2TxHash,
                                      blockNumber: 123n,
                                      from: DEPLOYER,
                                      to: DETERMINISTIC_CREATE2_PROXY,
                                      nonce: 5,
                                      input: calldata,
                                  },
                              ]
                            : [],
                };
            },
            async getTransaction(hash) {
                if (hash !== create2TxHash) return null;
                return {
                    hash: create2TxHash,
                    blockNumber: 123n,
                    from: DEPLOYER,
                    to: DETERMINISTIC_CREATE2_PROXY,
                    nonce: 5,
                    input: calldata,
                };
            },
            async getTransactionReceipt(hash) {
                if (hash !== create2TxHash) return null;
                return {
                    contractAddress: null,
                    blockNumber: 123n,
                    status: 'success',
                };
            },
        });

        const canonicalRpc = makeFactoryRpc(ARACHNID_PROXY_RUNTIME_BYTECODE);
        const viaSearch = await findDeploymentTransaction(canonicalRpc, {
            address: create2Addr,
            latestBlock: 200n,
        });
        expect(viaSearch.found).toBe(true);
        expect(viaSearch.method).toBe('CREATE2');
        expect(viaSearch.blockNumber).toBe(123n);
        expect(viaSearch.deployer).toBe(DEPLOYER);
        expect(viaSearch.factory).toBe(DETERMINISTIC_CREATE2_PROXY);
        expect(viaSearch.factoryName).toBe('Arachnid Deterministic Deployment Proxy');
        expect(viaSearch.factoryBytecodeVerified).toBe(true);
        expect(viaSearch.factoryBytecodeHash).toBe(ARACHNID_PROXY_RUNTIME_CODE_HASH);
        expect(viaSearch.salt).toBe(salt);
        expect(viaSearch.txInput).toBe(initCode);

        const viaTxHash = await findDeploymentTransaction(canonicalRpc, {
            address: create2Addr,
            latestBlock: 200n,
            txHash: create2TxHash,
        });
        expect(viaTxHash.found).toBe(true);
        expect(viaTxHash.method).toBe('CREATE2');
        expect(viaTxHash.factoryBytecodeVerified).toBe(true);
        expect(viaTxHash.txInput).toBe(initCode);

        // Non-canonical bytecode at tx.to must be rejected even if CREATE2 address preimage matches
        const nonCanonicalRpc = makeFactoryRpc('0x60006000fd');
        const rejected = await findDeploymentTransaction(nonCanonicalRpc, {
            address: create2Addr,
            latestBlock: 200n,
        });
        expect(rejected.found).toBe(false);
        expect(rejected.method).toBe('unsupported-factory');
    });
});
