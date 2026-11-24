import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bytesToHex, encodeAbiParameters, getContractAddress, hexToBytes, type Address, type Hex } from 'viem';
import { resolveCompilerSettings } from '../src/config.ts';
import { substituteLibrarySelfAddress } from '../src/bytecode.ts';
import { compileContract } from '../src/solc.ts';
import type { RpcClient } from '../src/rpc.ts';
import { verifyContract } from '../src/verifier.ts';

const SOLC_VERSION = '0.8.28';
const DEPLOYER = '0x1111111111111111111111111111111111111111' as Address;
const ADMIN = '0xAb5801a7D398351b8bE11C439e05C5B3259aeC9B' as Address;
const LIB_ADDRESS = '0x9999999999999999999999999999999999999999' as Address;
const INNER_LIB_ADDRESS = '0x8888888888888888888888888888888888888888' as Address;
const OUTER_LIB_ADDRESS = '0x7777777777777777777777777777777777777777' as Address;
const CAP = 1_000_000n;
const DEPLOY_TX_HASH = `0x${'ef'.repeat(32)}` as Hex;

let tempDir: string;

function patchImmutablesInRuntime(
    deployedBytecode: Hex,
    immutableReferences: Record<string, Array<{ start: number; length: number }>>,
    asts: Record<string, unknown>,
    valuesByName: Record<string, Hex>
): Hex {
    const bytes = new Uint8Array(hexToBytes(deployedBytecode));

    // Map AST ID -> variable name
    const idToName = new Map<string, string>();
    const walk = (node: unknown) => {
        if (!node || typeof node !== 'object') return;
        if (Array.isArray(node)) {
            node.forEach(walk);
            return;
        }
        const rec = node as Record<string, unknown>;
        if (rec.nodeType === 'VariableDeclaration' && rec.id !== undefined && typeof rec.name === 'string') {
            idToName.set(String(rec.id), rec.name);
        }
        Object.values(rec).forEach(walk);
    };
    Object.values(asts).forEach(walk);

    for (const [astId, ranges] of Object.entries(immutableReferences)) {
        const name = idToName.get(astId);
        const valHex = name ? valuesByName[name] : undefined;
        if (!valHex) continue;
        const valBytes = hexToBytes(valHex);
        for (const range of ranges) {
            bytes.set(valBytes.subarray(0, range.length), range.start);
        }
    }
    return bytesToHex(bytes);
}

function makeMockRpc(params: { address: Address; nonce: bigint; runtimeCode: Hex; txInput: Hex; isCreate1?: boolean }): RpcClient {
    const deployBlock = 50n;
    const latestBlock = 100n;
    const isCreate1 = params.isCreate1 ?? true;

    return {
        async getChainId() {
            return 1;
        },
        async getBlockNumber() {
            return latestBlock;
        },
        async getCode(address, blockNumber) {
            const bn = blockNumber ?? latestBlock;
            if (address.toLowerCase() === params.address.toLowerCase() && bn >= deployBlock) {
                return params.runtimeCode;
            }
            return '0x';
        },
        async getBlockHeader(blockNumber) {
            return { number: blockNumber, timestamp: 1_700_000_000n + blockNumber * 12n };
        },
        async getBlockWithTransactions(blockNumber) {
            return {
                number: blockNumber,
                timestamp: 1_700_000_000n + blockNumber * 12n,
                transactions:
                    blockNumber === deployBlock && isCreate1
                        ? [
                              {
                                  hash: DEPLOY_TX_HASH,
                                  blockNumber,
                                  from: DEPLOYER,
                                  to: null,
                                  nonce: Number(params.nonce),
                                  input: params.txInput,
                              },
                          ]
                        : [],
            };
        },
        async getTransaction(hash) {
            if (hash === DEPLOY_TX_HASH && isCreate1) {
                return {
                    hash: DEPLOY_TX_HASH,
                    blockNumber: deployBlock,
                    from: DEPLOYER,
                    to: null,
                    nonce: Number(params.nonce),
                    input: params.txInput,
                };
            }
            return null;
        },
        async getTransactionReceipt(hash) {
            if (hash === DEPLOY_TX_HASH && isCreate1) {
                return {
                    contractAddress: params.address,
                    blockNumber: deployBlock,
                    status: 'success',
                };
            }
            return null;
        },
    };
}

beforeAll(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'just-verify-e2e-'));
    mkdirSync(join(tempDir, 'src'), { recursive: true });
    mkdirSync(join(tempDir, 'lib', 'helpers', 'src'), { recursive: true });

    writeFileSync(join(tempDir, 'remappings.txt'), '@helpers/=lib/helpers/src/\n');

    writeFileSync(
        join(tempDir, 'lib', 'helpers', 'src', 'Owned.sol'),
        `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

abstract contract Owned {
    address public immutable OWNER;
    constructor(address _owner) {
        OWNER = _owner;
    }
}
`
    );

    writeFileSync(
        join(tempDir, 'src', 'RegistryVault.sol'),
        `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Owned} from "@helpers/Owned.sol";

contract RegistryVault is Owned {
    uint256 public immutable MAX_CAP;
    string public label;

    constructor(address _owner, uint256 _maxCap, string memory _label) Owned(_owner) {
        MAX_CAP = _maxCap;
        label = _label;
    }

    function check(uint256 x) external view returns (bool) {
        return x <= MAX_CAP && msg.sender == OWNER;
    }
}
`
    );

    writeFileSync(
        join(tempDir, 'src', 'ExternalMath.sol'),
        `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

library ExternalMath {
    function add(uint256 a, uint256 b) external pure returns (uint256) {
        return a + b;
    }
}

contract UsesLibrary {
    function compute(uint256 a, uint256 b) external pure returns (uint256) {
        return ExternalMath.add(a, b);
    }
}
`
    );

    writeFileSync(
        join(tempDir, 'src', 'NestedFactories.sol'),
        `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

contract LeafContract {
    uint256 public value;
    constructor(uint256 v) {
        value = v;
    }
}

contract MidFactory {
    function deployLeaf(uint256 v) external returns (address) {
        return address(new LeafContract(v));
    }
}

contract GrandFactory {
    function deployMid() external returns (address) {
        return address(new MidFactory());
    }
}
`
    );

    writeFileSync(
        join(tempDir, 'src', 'NestedLibraries.sol'),
        `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

library InnerLib {
    function mul(uint256 a, uint256 b) external pure returns (uint256) {
        return a * b;
    }
}

library OuterLib {
    function mulPlusOne(uint256 a, uint256 b) external pure returns (uint256) {
        return InnerLib.mul(a, b) + 1;
    }
}

contract UsesNestedLib {
    function run(uint256 a, uint256 b) external pure returns (uint256) {
        return OuterLib.mulPlusOne(a, b);
    }
}
`
    );
});

afterAll(() => {
    rmSync(tempDir, { recursive: true, force: true });
});

describe('end-to-end real solc verification', () => {
    it('verifies FULL_MATCH with immutables, constructor args, remappings, and CBOR solc auto-detection', async () => {
        const address = getContractAddress({ from: DEPLOYER, nonce: 1n });
        const baseSettings = resolveCompilerSettings({
            cwd: tempDir,
            options: {
                address,
                contract: 'RegistryVault',
                rpcUrl: 'https://unused-mock-rpc.local',
                solcVersion: SOLC_VERSION,
                optimizer: true,
                optimizerRuns: 200,
                evmVersion: 'cancun',
            },
            hasOnChainCode: false,
        });

        const compiled = await compileContract({
            cwd: tempDir,
            sourcePath: 'src/RegistryVault.sol',
            contractName: 'RegistryVault',
            settings: baseSettings,
        });

        const runtimeOnChain = patchImmutablesInRuntime(compiled.deployedBytecode, compiled.immutableReferences, compiled.asts, {
            OWNER: encodeAbiParameters([{ type: 'address' }], [ADMIN]),
            MAX_CAP: encodeAbiParameters([{ type: 'uint256' }], [CAP]),
        });

        const encodedCtor = encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }, { type: 'string' }], [ADMIN, CAP, 'MainnetRegistry']);
        const txInput = `${compiled.creationBytecode}${encodedCtor.slice(2)}` as Hex;
        const rpc = makeMockRpc({ address, nonce: 1n, runtimeCode: runtimeOnChain, txInput });

        // Notice: we DO NOT pass --solc-version; it must be auto-detected from on-chain CBOR!
        const result = await verifyContract(
            {
                address,
                contract: 'RegistryVault', // bare name lookup in ./src
                rpcUrl: 'https://unused-mock-rpc.local',
                cwd: tempDir,
                optimizer: true,
                optimizerRuns: 200,
                evmVersion: 'cancun',
                constructorArgs: JSON.stringify([ADMIN, CAP.toString(), 'MainnetRegistry']),
            },
            { rpcClient: rpc }
        );

        expect(result.verdict).toBe('FULL_MATCH');
        expect(result.passed).toBe(true);
        expect(result.compiler.solcVersion).toEqual({
            value: SOLC_VERSION,
            source: 'on-chain CBOR',
        });
        expect(result.constructorArgs.decoded).toHaveLength(3);
        expect(result.constructorArgs.assertion?.matched).toBe(true);
        expect(result.immutables.find((i) => i.name === 'OWNER')?.formatted).toBe(ADMIN);
        expect(result.immutables.find((i) => i.name === 'MAX_CAP')?.formatted).toBe('1000000');

        // Partial match: pass an extra unused remapping -> identical opcodes, different IPFS metadata hash
        const partialRes = await verifyContract(
            {
                address,
                contract: 'RegistryVault',
                rpcUrl: 'https://unused-mock-rpc.local',
                cwd: tempDir,
                optimizer: true,
                optimizerRuns: 200,
                evmVersion: 'cancun',
                remappings: ['@extra/=lib/helpers/src/'],
            },
            { rpcClient: rpc }
        );
        expect(partialRes.verdict).toBe('PARTIAL_MATCH');
        expect(partialRes.passed).toBe(true);
        expect(partialRes.creation.metadataMatches).toBe(false);
        expect(partialRes.runtime.metadataMatches).toBe(false);

        // Strict mode fails on PARTIAL_MATCH
        const strictPartial = await verifyContract(
            {
                address,
                contract: 'RegistryVault',
                rpcUrl: 'https://unused-mock-rpc.local',
                cwd: tempDir,
                optimizer: true,
                optimizerRuns: 200,
                evmVersion: 'cancun',
                remappings: ['@extra/=lib/helpers/src/'],
                strict: true,
            },
            { rpcClient: rpc }
        );
        expect(strictPartial.verdict).toBe('PARTIAL_MATCH');
        expect(strictPartial.passed).toBe(false);

        // Non-CREATE1 factory fallback -> RUNTIME_ONLY_FULL_MATCH
        const factoryRpc = makeMockRpc({
            address,
            nonce: 1n,
            runtimeCode: runtimeOnChain,
            txInput,
            isCreate1: false,
        });
        const factoryResult = await verifyContract(
            {
                address,
                contract: 'src/RegistryVault.sol:RegistryVault',
                rpcUrl: 'https://unused-mock-rpc.local',
                cwd: tempDir,
                optimizer: true,
                optimizerRuns: 200,
                evmVersion: 'cancun',
            },
            { rpcClient: factoryRpc }
        );
        expect(factoryResult.verdict).toBe('RUNTIME_ONLY_FULL_MATCH');
        expect(factoryResult.passed).toBe(true);
        expect(factoryResult.unverifiedItems.some((s) => s.includes('Creation bytecode'))).toBe(true);

        // Strict mode fails on RUNTIME_ONLY_FULL_MATCH
        const strictFactory = await verifyContract(
            {
                address,
                contract: 'src/RegistryVault.sol:RegistryVault',
                rpcUrl: 'https://unused-mock-rpc.local',
                cwd: tempDir,
                optimizer: true,
                optimizerRuns: 200,
                evmVersion: 'cancun',
                strict: true,
            },
            { rpcClient: factoryRpc }
        );
        expect(strictFactory.passed).toBe(false);

        // Wrong --constructor-args assertion fails
        const wrongArgs = await verifyContract(
            {
                address,
                contract: 'RegistryVault',
                rpcUrl: 'https://unused-mock-rpc.local',
                cwd: tempDir,
                optimizer: true,
                optimizerRuns: 200,
                evmVersion: 'cancun',
                constructorArgs: JSON.stringify([ADMIN, '999', 'MainnetRegistry']),
            },
            { rpcClient: rpc }
        );
        expect(wrongArgs.verdict).toBe('FULL_MATCH');
        expect(wrongArgs.passed).toBe(false);
    }, 60_000);

    it('auto-detects linked libraries from on-chain bytecode and verifies their deployed bytecode', async () => {
        const address = getContractAddress({ from: DEPLOYER, nonce: 2n });
        const linkedSettings = resolveCompilerSettings({
            cwd: tempDir,
            options: {
                address,
                contract: 'src/ExternalMath.sol:UsesLibrary',
                rpcUrl: 'https://unused-mock-rpc.local',
                solcVersion: SOLC_VERSION,
                libraries: [`src/ExternalMath.sol:ExternalMath:${LIB_ADDRESS}`],
            },
            hasOnChainCode: false,
        });

        const compiled = await compileContract({
            cwd: tempDir,
            sourcePath: 'src/ExternalMath.sol',
            contractName: 'UsesLibrary',
            settings: linkedSettings,
        });

        const libCompiled = compiled.allContracts!['src/ExternalMath.sol']!['ExternalMath']!;
        // Simulate real on-chain Solidity library deployment (PUSH20 self-address guard at bytes 1..21)
        const libOnChainRuntime = bytesToHex(substituteLibrarySelfAddress(hexToBytes(libCompiled.deployedBytecode), LIB_ADDRESS));

        const makeRpcWithLib = (libCode: Hex): RpcClient => {
            const baseRpc = makeMockRpc({
                address,
                nonce: 2n,
                runtimeCode: compiled.deployedBytecode,
                txInput: compiled.creationBytecode,
            });
            return {
                ...baseRpc,
                async getCode(addr, bn) {
                    if (addr.toLowerCase() === LIB_ADDRESS.toLowerCase()) {
                        return libCode;
                    }
                    return baseRpc.getCode(addr, bn);
                },
            };
        };

        // 1. Without --libraries, auto-detects ExternalMath at LIB_ADDRESS and verifies both!
        const autoRes = await verifyContract(
            {
                address,
                contract: 'src/ExternalMath.sol:UsesLibrary',
                rpcUrl: 'https://unused-mock-rpc.local',
                cwd: tempDir,
            },
            { rpcClient: makeRpcWithLib(libOnChainRuntime) }
        );
        expect(autoRes.verdict).toBe('FULL_MATCH');
        expect(autoRes.passed).toBe(true);
        expect(autoRes.linkedLibraries).toHaveLength(1);
        expect(autoRes.linkedLibraries[0]).toMatchObject({
            file: 'src/ExternalMath.sol',
            name: 'ExternalMath',
            address: LIB_ADDRESS,
            source: 'auto-detected',
            verified: true,
            matchType: 'full',
        });

        // 2. If the linked library on-chain has backdoored/mismatched bytecode, verification MUST fail!
        const backdooredRes = await verifyContract(
            {
                address,
                contract: 'src/ExternalMath.sol:UsesLibrary',
                rpcUrl: 'https://unused-mock-rpc.local',
                cwd: tempDir,
            },
            { rpcClient: makeRpcWithLib('0x60006000fd') }
        );
        expect(backdooredRes.passed).toBe(false);
        expect(backdooredRes.linkedLibraries[0]?.matchType).toBe('mismatch');

        // 3. Explicit --libraries flag also works and records source: 'flag'
        const explicitRes = await verifyContract(
            {
                address,
                contract: 'src/ExternalMath.sol:UsesLibrary',
                rpcUrl: 'https://unused-mock-rpc.local',
                cwd: tempDir,
                libraries: [`src/ExternalMath.sol:ExternalMath:${LIB_ADDRESS}`],
            },
            { rpcClient: makeRpcWithLib(libOnChainRuntime) }
        );
        expect(explicitRes.verdict).toBe('FULL_MATCH');
        expect(explicitRes.passed).toBe(true);
        expect(explicitRes.linkedLibraries[0]?.source).toBe('flag');
    }, 60_000);

    it('verifies multi-level nested factories (GrandFactory -> MidFactory -> LeafContract) for both FULL and PARTIAL matches', async () => {
        const address = getContractAddress({ from: DEPLOYER, nonce: 3n });
        const settings = resolveCompilerSettings({
            cwd: tempDir,
            options: {
                address,
                contract: 'src/NestedFactories.sol:GrandFactory',
                rpcUrl: 'https://unused-mock-rpc.local',
                solcVersion: SOLC_VERSION,
                optimizer: true,
                optimizerRuns: 200,
            },
            hasOnChainCode: false,
        });

        const compiled = await compileContract({
            cwd: tempDir,
            sourcePath: 'src/NestedFactories.sol',
            contractName: 'GrandFactory',
            settings,
        });

        const rpc = makeMockRpc({
            address,
            nonce: 3n,
            runtimeCode: compiled.deployedBytecode,
            txInput: compiled.creationBytecode,
        });

        const fullRes = await verifyContract(
            {
                address,
                contract: 'src/NestedFactories.sol:GrandFactory',
                rpcUrl: 'https://unused-mock-rpc.local',
                cwd: tempDir,
                optimizer: true,
                optimizerRuns: 200,
            },
            { rpcClient: rpc }
        );
        expect(fullRes.verdict).toBe('FULL_MATCH');
        expect(fullRes.passed).toBe(true);
        // MidFactory CBOR + LeafContract CBOR both embedded inside GrandFactory
        expect(fullRes.runtime.embeddedCborCount).toBe(2);
        expect(fullRes.runtime.embeddedCborMismatches).toBe(0);

        // Adding an unused remapping shifts ALL 3 CBOR IPFS hashes (Grand + Mid + Leaf)
        const partialRes = await verifyContract(
            {
                address,
                contract: 'src/NestedFactories.sol:GrandFactory',
                rpcUrl: 'https://unused-mock-rpc.local',
                cwd: tempDir,
                optimizer: true,
                optimizerRuns: 200,
                remappings: ['@nested-extra/=lib/helpers/src/'],
            },
            { rpcClient: rpc }
        );
        expect(partialRes.verdict).toBe('PARTIAL_MATCH');
        expect(partialRes.passed).toBe(true);
        expect(partialRes.creation.embeddedCborCount).toBe(2);
        expect(partialRes.creation.embeddedCborMismatches).toBe(2);
        expect(partialRes.runtime.embeddedCborCount).toBe(2);
        expect(partialRes.runtime.embeddedCborMismatches).toBe(2);
    }, 60_000);

    it('auto-detects and verifies transitive library-calls-library chains (UsesNestedLib -> OuterLib -> InnerLib)', async () => {
        const address = getContractAddress({ from: DEPLOYER, nonce: 4n });
        const linkedSettings = resolveCompilerSettings({
            cwd: tempDir,
            options: {
                address,
                contract: 'src/NestedLibraries.sol:UsesNestedLib',
                rpcUrl: 'https://unused-mock-rpc.local',
                solcVersion: SOLC_VERSION,
                libraries: [`src/NestedLibraries.sol:InnerLib:${INNER_LIB_ADDRESS}`, `src/NestedLibraries.sol:OuterLib:${OUTER_LIB_ADDRESS}`],
            },
            hasOnChainCode: false,
        });

        const compiled = await compileContract({
            cwd: tempDir,
            sourcePath: 'src/NestedLibraries.sol',
            contractName: 'UsesNestedLib',
            settings: linkedSettings,
        });

        const innerArt = compiled.allContracts!['src/NestedLibraries.sol']!['InnerLib']!;
        const outerArt = compiled.allContracts!['src/NestedLibraries.sol']!['OuterLib']!;

        const innerOnChain = bytesToHex(substituteLibrarySelfAddress(hexToBytes(innerArt.deployedBytecode), INNER_LIB_ADDRESS));
        const outerOnChain = bytesToHex(substituteLibrarySelfAddress(hexToBytes(outerArt.deployedBytecode), OUTER_LIB_ADDRESS));

        const makeNestedLibRpc = (innerCode: Hex): RpcClient => {
            const baseRpc = makeMockRpc({
                address,
                nonce: 4n,
                runtimeCode: compiled.deployedBytecode,
                txInput: compiled.creationBytecode,
            });
            return {
                ...baseRpc,
                async getCode(addr, bn) {
                    if (addr.toLowerCase() === INNER_LIB_ADDRESS.toLowerCase()) return innerCode;
                    if (addr.toLowerCase() === OUTER_LIB_ADDRESS.toLowerCase()) return outerOnChain;
                    return baseRpc.getCode(addr, bn);
                },
            };
        };

        // Zero --libraries flags: auto-detects OuterLib from UsesNestedLib, then InnerLib from OuterLib, and verifies both!
        const res = await verifyContract(
            {
                address,
                contract: 'src/NestedLibraries.sol:UsesNestedLib',
                rpcUrl: 'https://unused-mock-rpc.local',
                cwd: tempDir,
            },
            { rpcClient: makeNestedLibRpc(innerOnChain) }
        );
        expect(res.verdict).toBe('FULL_MATCH');
        expect(res.passed).toBe(true);
        expect(res.linkedLibraries).toHaveLength(2);
        expect(res.linkedLibraries.find((l) => l.name === 'OuterLib')).toMatchObject({
            address: OUTER_LIB_ADDRESS,
            source: 'auto-detected',
            verified: true,
            matchType: 'full',
        });
        expect(res.linkedLibraries.find((l) => l.name === 'InnerLib')).toMatchObject({
            address: INNER_LIB_ADDRESS,
            source: 'auto-detected',
            verified: true,
            matchType: 'full',
        });

        // Backdoored transitive InnerLib must fail verification!
        const tampered = await verifyContract(
            {
                address,
                contract: 'src/NestedLibraries.sol:UsesNestedLib',
                rpcUrl: 'https://unused-mock-rpc.local',
                cwd: tempDir,
            },
            { rpcClient: makeNestedLibRpc('0x60006000fd') }
        );
        expect(tampered.passed).toBe(false);
        expect(tampered.linkedLibraries.find((l) => l.name === 'InnerLib')?.matchType).toBe('mismatch');
    }, 60_000);
});
