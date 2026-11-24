import { getContractAddress, keccak256, type Address, type Hex } from 'viem';

export interface FactoryTransactionCandidate {
    from: Address;
    to: Address;
    input: Hex;
    nonce: number;
}

export interface FactoryCalldataMatch {
    method: 'CREATE1' | 'CREATE2';
    salt?: Hex;
    initCode: Hex;
}

export interface VerifiedFactoryMatch extends FactoryCalldataMatch {
    factoryId: string;
    factoryName: string;
    factoryAddress: Address;
    factoryBytecodeHash: Hex;
    factoryBytecodeVerified: boolean;
}

/**
 * Abstraction for canonical public contract-deployment factories (e.g. Arachnid Deterministic
 * Deployment Proxy, and in the future: CreateX, Safe Singleton Factory, EIP-2470 Singleton
 * Factory, Zoltu Deterministic Deployment Proxy, ERC-7955 Universal Factory).
 *
 * Each adapter combines:
 *  1. Optional canonical singleton addresses (`knownAddresses`) for fast priority lookup.
 *  2. Canonical runtime bytecode hashes (`canonicalRuntimeCodeHashes`) so `tx.to` is
 *     cryptographically verified on-chain via `keccak256(eth_getCode(tx.to, deployBlock))`
 *     (protecting against non-canonical or spoofed contracts, and also supporting canonical
 *     factory bytecode deployed at non-standard addresses).
 *  3. Pure-local calldata decoding & deterministic address derivation (`matchTransaction`).
 */
export interface CreateFactoryAdapter {
    readonly id: string;
    readonly name: string;
    readonly knownAddresses: readonly Address[];
    readonly canonicalRuntimeCodeHashes: readonly Hex[];
    matchTransaction(tx: FactoryTransactionCandidate, targetAddress: Address): FactoryCalldataMatch | undefined;
}

export const DETERMINISTIC_CREATE2_PROXY: Address = '0x4e59b44847b379578588920cA78FbF26c0B4956C';

/**
 * Canonical 69-byte runtime bytecode of Arachnid's Deterministic Deployment Proxy
 * (0x4e59b44847b379578588920cA78FbF26c0B4956C), used by Foundry (`forge create` / `forge script`).
 */
export const ARACHNID_PROXY_RUNTIME_BYTECODE: Hex =
    '0x7fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffe03601600081602082378035828234f58015156039578182fd5b8082525050506014600cf3';

export const ARACHNID_PROXY_RUNTIME_CODE_HASH: Hex = keccak256(ARACHNID_PROXY_RUNTIME_BYTECODE);

export const ARACHNID_DETERMINISTIC_PROXY_FACTORY: CreateFactoryAdapter = {
    id: 'arachnid-deterministic-deployment-proxy',
    name: 'Arachnid Deterministic Deployment Proxy',
    knownAddresses: [DETERMINISTIC_CREATE2_PROXY],
    canonicalRuntimeCodeHashes: [ARACHNID_PROXY_RUNTIME_CODE_HASH],
    matchTransaction(tx, targetAddress) {
        // Calldata layout: <32-byte salt><initCode>
        if (tx.input.length <= 66 || tx.input.length % 2 !== 0) {
            return undefined;
        }
        const salt = tx.input.slice(0, 66) as Hex;
        const initCode = `0x${tx.input.slice(66)}` as Hex;
        try {
            const predicted = getContractAddress({
                opcode: 'CREATE2',
                from: tx.to,
                salt,
                bytecode: initCode,
            });
            if (predicted.toLowerCase() === targetAddress.toLowerCase()) {
                return { method: 'CREATE2', salt, initCode };
            }
        } catch {
            // ignore malformed hex
        }
        return undefined;
    },
};

/**
 * Built-in registry of supported public deployment factories.
 * Future adapters (CreateX, Safe Singleton Factory, EIP-2470 Singleton Factory,
 * Zoltu Deterministic Deployment Proxy, ERC-7955 Universal Factory) can be appended here.
 */
export const DEFAULT_CREATE_FACTORIES: readonly CreateFactoryAdapter[] = [ARACHNID_DETERMINISTIC_PROXY_FACTORY];

export function isKnownFactoryAddress(address: Address, factories: readonly CreateFactoryAdapter[] = DEFAULT_CREATE_FACTORIES): boolean {
    const lower = address.toLowerCase();
    return factories.some((f) => f.knownAddresses.some((known) => known.toLowerCase() === lower));
}

/**
 * Checks whether a single transaction matches any registered factory adapter both by
 * deterministic address derivation AND by verified on-chain factory runtime bytecode hash.
 */
export async function matchVerifiedFactoryTransaction(
    tx: FactoryTransactionCandidate,
    targetAddress: Address,
    getFactoryCode: (factoryAddress: Address) => Promise<Hex>,
    factories: readonly CreateFactoryAdapter[] = DEFAULT_CREATE_FACTORIES
): Promise<{ match?: VerifiedFactoryMatch; rpcCalls: number }> {
    let rpcCalls = 0;
    let cachedFactoryCodeHash: Hex | undefined;

    // Prefer adapters that list tx.to as a known singleton address first
    const toLower = tx.to.toLowerCase();
    const orderedAdapters = [
        ...factories.filter((f) => f.knownAddresses.some((addr) => addr.toLowerCase() === toLower)),
        ...factories.filter((f) => !f.knownAddresses.some((addr) => addr.toLowerCase() === toLower)),
    ];

    for (const adapter of orderedAdapters) {
        const calldataMatch = adapter.matchTransaction(tx, targetAddress);
        if (!calldataMatch) continue;

        if (cachedFactoryCodeHash === undefined) {
            const code = await getFactoryCode(tx.to);
            rpcCalls++;
            if (!code || code === '0x' || code.length <= 2) {
                return { rpcCalls };
            }
            cachedFactoryCodeHash = keccak256(code);
        }

        const codeHashLower = cachedFactoryCodeHash.toLowerCase();
        const isCanonicalBytecode = adapter.canonicalRuntimeCodeHashes.some((expected) => expected.toLowerCase() === codeHashLower);

        if (isCanonicalBytecode) {
            return {
                rpcCalls,
                match: {
                    ...calldataMatch,
                    factoryId: adapter.id,
                    factoryName: adapter.name,
                    factoryAddress: tx.to,
                    factoryBytecodeHash: cachedFactoryCodeHash,
                    factoryBytecodeVerified: true,
                },
            };
        }
    }

    return { rpcCalls };
}
