import { createPublicClient, getAddress, getContractAddress, http, type Address, type Hex } from 'viem';
import { DEFAULT_CREATE_FACTORIES, DETERMINISTIC_CREATE2_PROXY, isKnownFactoryAddress, matchVerifiedFactoryTransaction, type CreateFactoryAdapter } from './factories.ts';
import type { DeploymentInfo } from './types.ts';

export { DETERMINISTIC_CREATE2_PROXY };

export const KNOWN_CHAINS: Record<number, string> = {
    1: 'Ethereum Mainnet',
    10: 'OP Mainnet',
    56: 'BNB Smart Chain',
    100: 'Gnosis',
    130: 'Unichain',
    137: 'Polygon',
    146: 'Sonic',
    250: 'Fantom',
    324: 'zkSync Era',
    480: 'World Chain',
    1101: 'Polygon zkEVM',
    5000: 'Mantle',
    8453: 'Base',
    17000: 'Holesky',
    34443: 'Mode',
    42161: 'Arbitrum One',
    42220: 'Celo',
    43114: 'Avalanche C-Chain',
    57073: 'Ink',
    59144: 'Linea',
    81457: 'Blast',
    534352: 'Scroll',
    560048: 'Hoodi',
    11155111: 'Sepolia',
    11155420: 'OP Sepolia',
    84532: 'Base Sepolia',
    421614: 'Arbitrum Sepolia',
};

/**
 * Approximate recent block times (seconds/block) used solely as initial probe hints.
 * Unknown chains default to Ethereum Mainnet's 12s/block; interpolation search refines
 * from actual observed block timestamps after 2 data points.
 */
export const KNOWN_BLOCK_TIME_SEC: Record<number, number> = {
    1: 12,
    10: 2,
    56: 3,
    100: 5,
    130: 1,
    137: 2,
    146: 1,
    324: 1,
    480: 2,
    5000: 2,
    8453: 2,
    17000: 12,
    34443: 2,
    42161: 0.25,
    42220: 1,
    43114: 2,
    57073: 1,
    59144: 2,
    81457: 2,
    534352: 3,
    560048: 12,
    11155111: 12,
    11155420: 2,
    84532: 2,
    421614: 0.25,
};

export const DEFAULT_BLOCK_TIME_SEC = 12;

export interface RpcBlockHeader {
    number: bigint;
    timestamp: bigint;
}

export interface RpcTransaction {
    hash: Hex;
    blockNumber: bigint | null;
    from: Address;
    to: Address | null;
    nonce: number;
    input: Hex;
}

export interface RpcBlockWithTransactions extends RpcBlockHeader {
    transactions: RpcTransaction[];
}

export interface RpcTransactionReceipt {
    contractAddress: Address | null;
    blockNumber: bigint;
    status: 'success' | 'reverted';
}

export interface RpcClient {
    getChainId(): Promise<number>;
    getBlockNumber(): Promise<bigint>;
    getCode(address: Address, blockNumber?: bigint): Promise<Hex>;
    getBlockHeader(blockNumber: bigint): Promise<RpcBlockHeader>;
    getBlockWithTransactions(blockNumber: bigint): Promise<RpcBlockWithTransactions>;
    getTransaction(hash: Hex): Promise<RpcTransaction | null>;
    getTransactionReceipt(hash: Hex): Promise<RpcTransactionReceipt | null>;
}

export function createViemRpcClient(rpcUrl: string): RpcClient {
    const client = createPublicClient({
        transport: http(rpcUrl),
    });

    return {
        async getChainId(): Promise<number> {
            return client.getChainId();
        },
        async getBlockNumber(): Promise<bigint> {
            return client.getBlockNumber();
        },
        async getCode(address: Address, blockNumber?: bigint): Promise<Hex> {
            const code = await client.getCode({
                address,
                ...(blockNumber !== undefined ? { blockNumber } : {}),
            });
            return code ?? '0x';
        },
        async getBlockHeader(blockNumber: bigint): Promise<RpcBlockHeader> {
            const block = await client.getBlock({
                blockNumber,
                includeTransactions: false,
            });
            return {
                number: block.number,
                timestamp: block.timestamp,
            };
        },
        async getBlockWithTransactions(blockNumber: bigint): Promise<RpcBlockWithTransactions> {
            const block = await client.getBlock({
                blockNumber,
                includeTransactions: true,
            });
            return {
                number: block.number,
                timestamp: block.timestamp,
                transactions: block.transactions.map((tx) => ({
                    hash: tx.hash,
                    blockNumber: tx.blockNumber,
                    from: getAddress(tx.from),
                    to: tx.to ? getAddress(tx.to) : null,
                    nonce: tx.nonce,
                    input: tx.input,
                })),
            };
        },
        async getTransaction(hash: Hex): Promise<RpcTransaction | null> {
            try {
                const tx = await client.getTransaction({ hash });
                return {
                    hash: tx.hash,
                    blockNumber: tx.blockNumber,
                    from: getAddress(tx.from),
                    to: tx.to ? getAddress(tx.to) : null,
                    nonce: tx.nonce,
                    input: tx.input,
                };
            } catch {
                return null;
            }
        },
        async getTransactionReceipt(hash: Hex): Promise<RpcTransactionReceipt | null> {
            try {
                const receipt = await client.getTransactionReceipt({ hash });
                return {
                    contractAddress: receipt.contractAddress ? getAddress(receipt.contractAddress) : null,
                    blockNumber: receipt.blockNumber,
                    status: receipt.status,
                };
            } catch {
                return null;
            }
        },
    };
}

export function isEmptyCode(code: Hex | undefined): boolean {
    return !code || code === '0x' || code === '0x0' || code.length <= 2;
}

export interface FindDeploymentParams {
    address: Address;
    /** Soft lower-bound block hint; automatically expands backward if deployed earlier */
    minBlock?: bigint;
    /** Soft lookback hint in days; automatically expands backward if deployed earlier */
    withinDays?: number;
    txHash?: Hex;
    chainId?: number;
    /** Upper bound block (defaults to `eth_blockNumber()`; internal/benchmark use) */
    latestBlock?: bigint;
    factories?: readonly CreateFactoryAdapter[];
}

const HISTORICAL_STATE_ERROR_PATTERNS = [
    /missing trie node/i,
    /state (?:is )?not available/i,
    /historical state/i,
    /pruned/i,
    /distance to target block exceeds/i,
    /old data not available/i,
    /ancient block/i,
    /header not found/i,
    /block not found/i,
    /unknown block/i,
    /beyond.*history/i,
];

export function isHistoricalStateUnavailableError(err: unknown): boolean {
    const msg = err instanceof Error ? err.message : String(err);
    return HISTORICAL_STATE_ERROR_PATTERNS.some((pattern) => pattern.test(msg));
}

export async function findDeploymentTransaction(client: RpcClient, params: FindDeploymentParams): Promise<DeploymentInfo> {
    const targetAddress = getAddress(params.address);
    const targetLower = targetAddress.toLowerCase();
    const factories = params.factories ?? DEFAULT_CREATE_FACTORIES;

    // Direct shortcut when --tx-hash is provided
    if (params.txHash) {
        const [tx, receipt] = await Promise.all([client.getTransaction(params.txHash), client.getTransactionReceipt(params.txHash)]);
        if (!tx || !receipt) {
            return {
                found: false,
                method: 'unknown',
                txHash: params.txHash,
                reason: `Transaction ${params.txHash} was not found on-chain.`,
            };
        }
        const header = await client.getBlockHeader(receipt.blockNumber);
        if (tx.to === null && receipt.contractAddress?.toLowerCase() === targetLower && receipt.status === 'success') {
            return {
                found: true,
                method: 'tx-hash',
                blockNumber: receipt.blockNumber,
                blockTimestamp: header.timestamp,
                txHash: tx.hash,
                deployer: tx.from,
                txInput: tx.input,
            };
        }

        if (receipt.status === 'success' && tx.to !== null) {
            const { match } = await matchVerifiedFactoryTransaction(
                { from: tx.from, to: tx.to, input: tx.input, nonce: tx.nonce },
                targetAddress,
                (factoryAddr) => client.getCode(factoryAddr, receipt.blockNumber),
                factories
            );
            if (match) {
                return {
                    found: true,
                    method: match.method,
                    blockNumber: receipt.blockNumber,
                    blockTimestamp: header.timestamp,
                    txHash: tx.hash,
                    deployer: tx.from,
                    factory: match.factoryAddress,
                    factoryName: match.factoryName,
                    factoryBytecodeHash: match.factoryBytecodeHash,
                    factoryBytecodeVerified: match.factoryBytecodeVerified,
                    salt: match.salt,
                    txInput: match.initCode,
                };
            }
        }

        return {
            found: false,
            method: 'unsupported-factory',
            blockNumber: receipt.blockNumber,
            blockTimestamp: header.timestamp,
            txHash: tx.hash,
            deployer: tx.from,
            reason: `Transaction ${params.txHash} is not a successful EOA CREATE1 or supported public factory deployment of ${targetAddress} (tx.to=${tx.to ?? 'null'}, receipt.contractAddress=${receipt.contractAddress ?? 'null'}, status=${receipt.status}).`,
        };
    }

    let rpcCalls = 0;
    const latestBlock = params.latestBlock ?? (await client.getBlockNumber());
    if (params.latestBlock === undefined) rpcCalls++;

    const approxBlockTimeSec = (params.chainId !== undefined ? KNOWN_BLOCK_TIME_SEC[params.chainId] : undefined) ?? DEFAULT_BLOCK_TIME_SEC;
    const blocksPerDay = BigInt(Math.max(1, Math.round(86_400 / approxBlockTimeSec)));

    type CodeProbeResult = { ok: true; empty: boolean } | { ok: false; blockNumber: bigint; message: string };

    const probeCode = async (blockNumber: bigint): Promise<CodeProbeResult> => {
        try {
            const code = await client.getCode(targetAddress, blockNumber);
            rpcCalls++;
            return { ok: true, empty: isEmptyCode(code) };
        } catch (err) {
            rpcCalls++;
            if (isHistoricalStateUnavailableError(err)) {
                return {
                    ok: false,
                    blockNumber,
                    message: err instanceof Error ? err.message : String(err),
                };
            }
            throw err;
        }
    };

    let lo = 0n;
    let hi = latestBlock;
    let bracketed = false;

    // Exponential backward expansion helper: steps backward from `hi` using geometric 4x steps
    // until an empty-code block is found, genesis 0 is reached, or RPC historical state ends.
    const expandBackward = async (initialStep: bigint): Promise<DeploymentInfo | undefined> => {
        let step = initialStep > 0n ? initialStep : 1n;
        while (hi > 0n) {
            const probe = hi > step ? hi - step : 0n;
            const res = await probeCode(probe);
            if (!res.ok) {
                return {
                    found: false,
                    method: 'history-unavailable',
                    searchRange: { minBlock: probe, maxBlock: latestBlock, rpcCalls },
                    reason: `RPC node does not have historical state at block ${res.blockNumber} (${res.message}). Use an archive RPC node or pass --tx-hash to verify creation bytecode.`,
                };
            }
            if (res.empty) {
                lo = probe + 1n;
                bracketed = true;
                return undefined;
            }
            // Code still exists at `probe`
            if (probe === 0n) {
                return {
                    found: false,
                    method: 'history-unavailable',
                    blockNumber: 0n,
                    searchRange: { minBlock: 0n, maxBlock: latestBlock, rpcCalls },
                    reason: `Contract bytecode already exists at genesis block 0 (genesis predeploy; no deployment transaction).`,
                };
            }
            hi = probe;
            step = step * 4n;
        }
        return undefined;
    };

    // Mode 1: Explicit --min-block soft hint
    if (params.minBlock !== undefined && params.minBlock > 0n && params.minBlock <= hi) {
        const hintBefore = params.minBlock - 1n;
        const res = await probeCode(hintBefore);
        if (!res.ok) {
            return {
                found: false,
                method: 'history-unavailable',
                searchRange: { minBlock: hintBefore, maxBlock: latestBlock, rpcCalls },
                reason: `RPC node does not have historical state at block ${res.blockNumber} (${res.message}). Use an archive RPC node or pass --tx-hash to verify creation bytecode.`,
            };
        }
        if (res.empty) {
            lo = params.minBlock;
            bracketed = true;
        } else {
            // Contract was already deployed before --min-block; expand backward seamlessly
            if (hintBefore === 0n) {
                return {
                    found: false,
                    method: 'history-unavailable',
                    blockNumber: 0n,
                    searchRange: { minBlock: 0n, maxBlock: latestBlock, rpcCalls },
                    reason: `Contract bytecode already exists at genesis block 0 (genesis predeploy; no deployment transaction).`,
                };
            }
            hi = hintBefore;
            const initialBackStep = latestBlock - hi > blocksPerDay ? latestBlock - hi : blocksPerDay;
            const earlyExit = await expandBackward(initialBackStep);
            if (earlyExit) return earlyExit;
        }
    } else if (params.withinDays !== undefined) {
        // Mode 2: Soft --within-days hint (zero getBlockHeader calls; expands backward if older)
        const hintBlocks = BigInt(Math.max(1, Math.round(params.withinDays * Number(blocksPerDay))));
        const earlyExit = await expandBackward(hintBlocks);
        if (earlyExit) return earlyExit;

        // If the user passed a wide lookback (e.g. --within-days 30) and the contract is within 1 day,
        // one quick 1-day probe narrows [lo, hi] sharply before bisecting.
        if (bracketed && hi - lo > blocksPerDay * 2n && hi > blocksPerDay) {
            const recentProbe = hi - blocksPerDay;
            if (recentProbe > lo) {
                const recentRes = await probeCode(recentProbe);
                if (recentRes.ok) {
                    if (recentRes.empty) {
                        lo = recentProbe + 1n;
                    } else {
                        hi = recentProbe;
                    }
                }
            }
        }
    } else {
        // Mode 3: Default — recent-first galloping search (1d -> 4d -> 16d -> 64d -> ... -> 0)
        const earlyExit = await expandBackward(blocksPerDay);
        if (earlyExit) return earlyExit;
    }

    // Binary search [lo, hi] for the earliest block where code is non-empty
    while (lo < hi) {
        const mid = lo + (hi - lo) / 2n;
        const res = await probeCode(mid);
        if (!res.ok) {
            return {
                found: false,
                method: 'history-unavailable',
                searchRange: { minBlock: lo, maxBlock: hi, rpcCalls },
                reason: `RPC node does not have historical state at block ${res.blockNumber} (${res.message}). Use an archive RPC node or pass --tx-hash to verify creation bytecode.`,
            };
        }
        if (!res.empty) {
            hi = mid;
        } else {
            lo = mid + 1n;
        }
    }

    const deployBlock = lo;
    const searchMin = lo;
    const block = await client.getBlockWithTransactions(deployBlock);
    rpcCalls++;

    const create1Txs = block.transactions.filter((tx) => tx.to === null);

    // First pass: fast deterministic CREATE1 address calculation (from, nonce) + receipt verification
    for (const tx of create1Txs) {
        const predicted = getContractAddress({
            from: tx.from,
            nonce: BigInt(tx.nonce),
        });
        if (predicted.toLowerCase() === targetLower) {
            const receipt = await client.getTransactionReceipt(tx.hash);
            rpcCalls++;
            if (receipt && receipt.status === 'success' && receipt.contractAddress?.toLowerCase() === targetLower) {
                return {
                    found: true,
                    method: 'CREATE1',
                    blockNumber: deployBlock,
                    blockTimestamp: block.timestamp,
                    txHash: tx.hash,
                    deployer: tx.from,
                    txInput: tx.input,
                    searchRange: { minBlock: searchMin, maxBlock: latestBlock, rpcCalls },
                };
            }
        }
    }

    // Fallback pass: check receipts of any remaining tx.to === null transactions in the deploy block
    // (covers chains with non-standard CREATE1 derivation if any)
    for (const tx of create1Txs) {
        const predicted = getContractAddress({
            from: tx.from,
            nonce: BigInt(tx.nonce),
        });
        if (predicted.toLowerCase() === targetLower) continue; // already checked above
        const receipt = await client.getTransactionReceipt(tx.hash);
        rpcCalls++;
        if (receipt && receipt.status === 'success' && receipt.contractAddress?.toLowerCase() === targetLower) {
            return {
                found: true,
                method: 'CREATE1',
                blockNumber: deployBlock,
                blockTimestamp: block.timestamp,
                txHash: tx.hash,
                deployer: tx.from,
                txInput: tx.input,
                searchRange: { minBlock: searchMin, maxBlock: latestBlock, rpcCalls },
            };
        }
    }

    // Third pass: check registered public CREATE/CREATE2 factory adapters (prioritizing known
    // singleton addresses, and verifying tx.to's on-chain runtime bytecode hash against canonical hashes).
    const nonNullTxs = block.transactions.filter((tx) => tx.to !== null);
    const orderedFactoryCandidates = [
        ...nonNullTxs.filter((tx) => isKnownFactoryAddress(tx.to!, factories)),
        ...nonNullTxs.filter((tx) => !isKnownFactoryAddress(tx.to!, factories)),
    ];

    for (const tx of orderedFactoryCandidates) {
        const factoryCheck = await matchVerifiedFactoryTransaction(
            { from: tx.from, to: tx.to!, input: tx.input, nonce: tx.nonce },
            targetAddress,
            (factoryAddr) => client.getCode(factoryAddr, deployBlock),
            factories
        );
        rpcCalls += factoryCheck.rpcCalls;
        if (!factoryCheck.match) continue;

        const receipt = await client.getTransactionReceipt(tx.hash);
        rpcCalls++;
        if (receipt && receipt.status === 'success') {
            return {
                found: true,
                method: factoryCheck.match.method,
                blockNumber: deployBlock,
                blockTimestamp: block.timestamp,
                txHash: tx.hash,
                deployer: tx.from,
                factory: factoryCheck.match.factoryAddress,
                factoryName: factoryCheck.match.factoryName,
                factoryBytecodeHash: factoryCheck.match.factoryBytecodeHash,
                factoryBytecodeVerified: factoryCheck.match.factoryBytecodeVerified,
                salt: factoryCheck.match.salt,
                txInput: factoryCheck.match.initCode,
                searchRange: { minBlock: searchMin, maxBlock: latestBlock, rpcCalls },
            };
        }
    }

    return {
        found: false,
        method: 'unsupported-factory',
        blockNumber: deployBlock,
        blockTimestamp: block.timestamp,
        searchRange: { minBlock: searchMin, maxBlock: latestBlock, rpcCalls },
        reason: `Bytecode first appeared at block ${deployBlock}, but no EOA CREATE1 or supported public factory deployment in that block deployed ${targetAddress} (likely deployed via a custom factory or internal transaction).`,
    };
}
