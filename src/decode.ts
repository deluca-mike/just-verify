import { bytesToHex, decodeAbiParameters, encodeAbiParameters, hexToBytes, type Abi, type AbiParameter, type Hex } from 'viem';
import { normalizeHex } from './bytecode.ts';
import type { ConstructorArgsAssertion, ConstructorArgsResult, DecodedArg, ExtractedImmutable, ImmutableReferences } from './types.ts';

export function formatDecodedValue(value: unknown): string {
    if (typeof value === 'bigint') return value.toString();
    if (typeof value === 'string') return value;
    if (typeof value === 'boolean' || typeof value === 'number') return String(value);
    if (value === null || value === undefined) return String(value);
    return JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
}

function coerceJsonValueForAbi(value: unknown, param: AbiParameter): unknown {
    if (param.type.startsWith('uint') || param.type.startsWith('int')) {
        if (Array.isArray(value)) {
            const elemParam = { ...param, type: param.type.replace(/\[\d*\]$/, '') } as AbiParameter;
            return value.map((v) => coerceJsonValueForAbi(v, elemParam));
        }
        if (typeof value === 'string' || typeof value === 'number') {
            return BigInt(value);
        }
    }
    if (param.type.endsWith(']') && Array.isArray(value)) {
        const elemParam = { ...param, type: param.type.replace(/\[\d*\]$/, '') } as AbiParameter;
        return value.map((v) => coerceJsonValueForAbi(v, elemParam));
    }
    if (param.type === 'tuple' && 'components' in param && Array.isArray(param.components)) {
        if (Array.isArray(value)) {
            return value.map((v, idx) => (param.components[idx] ? coerceJsonValueForAbi(v, param.components[idx]!) : v));
        }
        if (value && typeof value === 'object') {
            const rec = value as Record<string, unknown>;
            const out: Record<string, unknown> = {};
            for (const comp of param.components) {
                if (comp.name && comp.name in rec) {
                    out[comp.name] = coerceJsonValueForAbi(rec[comp.name], comp);
                }
            }
            return out;
        }
    }
    return value;
}

function evaluateConstructorArgsAssertion(expectedInput: string, actualHex: Hex, constructorInputs: readonly AbiParameter[]): ConstructorArgsAssertion {
    const trimmed = expectedInput.trim();
    const actualNormalized = normalizeHex(actualHex);

    // Raw hex assertion (0x...)
    if (/^0x[0-9a-fA-F]*$/.test(trimmed)) {
        const expectedHex = normalizeHex(trimmed);
        return {
            provided: trimmed,
            matched: expectedHex === actualNormalized,
            expectedHex,
        };
    }

    // JSON array assertion (encoded against constructor ABI)
    try {
        const parsed = JSON.parse(trimmed);
        if (!Array.isArray(parsed)) {
            return {
                provided: trimmed,
                matched: false,
                warning: '--constructor-args must be either a 0x-prefixed ABI-encoded hex string or a JSON array of constructor arguments.',
            };
        }
        if (parsed.length !== constructorInputs.length) {
            return {
                provided: trimmed,
                matched: false,
                warning: `--constructor-args JSON array has ${parsed.length} item(s), but constructor ABI expects ${constructorInputs.length}.`,
            };
        }
        const coerced = parsed.map((val, idx) => coerceJsonValueForAbi(val, constructorInputs[idx]!));
        const encoded = normalizeHex(encodeAbiParameters(constructorInputs, coerced));
        return {
            provided: trimmed,
            matched: encoded === actualNormalized,
            expectedHex: encoded,
        };
    } catch (err) {
        return {
            provided: trimmed,
            matched: false,
            warning: `Failed to parse/encode --constructor-args: ${err instanceof Error ? err.message : String(err)}`,
        };
    }
}

export function decodeConstructorArgs(abi: Abi, rawArgsHex: Hex | undefined, expectedAssertion?: string): ConstructorArgsResult {
    if (rawArgsHex === undefined) {
        return {
            available: false,
            ...(expectedAssertion
                ? {
                      assertion: {
                          provided: expectedAssertion,
                          matched: false,
                          warning: 'Cannot verify --constructor-args because creation bytecode / deployment transaction input was not available.',
                      },
                  }
                : {}),
        };
    }

    const normalized = normalizeHex(rawArgsHex);
    const rawByteLen = (normalized.length - 2) / 2;

    const ctor = abi.find((item): item is Extract<Abi[number], { type: 'constructor' }> => item.type === 'constructor');
    const inputs: readonly AbiParameter[] = ctor?.inputs ?? [];

    const assertion = expectedAssertion ? evaluateConstructorArgsAssertion(expectedAssertion, normalized, inputs) : undefined;

    if (inputs.length === 0) {
        if (rawByteLen === 0) {
            return {
                available: true,
                rawHex: normalized,
                decoded: [],
                assertion,
            };
        }
        return {
            available: true,
            rawHex: normalized,
            decoded: [],
            decodeWarning: `Contract constructor takes 0 arguments, but deployment tx contains ${rawByteLen} trailing byte(s) after creation bytecode.`,
            assertion,
        };
    }

    if (rawByteLen === 0) {
        return {
            available: true,
            rawHex: normalized,
            decodeWarning: `Constructor ABI expects ${inputs.length} argument(s), but deployment tx has 0 trailing bytes after creation bytecode.`,
            assertion,
        };
    }

    try {
        const decodedValues = decodeAbiParameters(inputs, normalized);
        const decoded: DecodedArg[] = inputs.map((param, idx) => {
            const value = decodedValues[idx];
            return {
                name: param.name || `arg${idx}`,
                type: param.type,
                value,
                formatted: formatDecodedValue(value),
            };
        });

        // Check for unconsumed trailing bytes or non-canonical encoding via round-trip check
        let decodeWarning: string | undefined;
        try {
            const reEncoded = normalizeHex(encodeAbiParameters(inputs, decodedValues));
            if (reEncoded.length < normalized.length) {
                const extraBytes = (normalized.length - reEncoded.length) / 2;
                decodeWarning = `Decoded constructor args, but deployment tx had ${extraBytes} extra trailing byte(s) beyond canonical ABI encoding.`;
            }
        } catch {
            // ignore re-encode quirks for exotic types
        }

        return {
            available: true,
            rawHex: normalized,
            decoded,
            decodeWarning,
            assertion,
        };
    } catch (err) {
        return {
            available: true,
            rawHex: normalized,
            decodeWarning: `Could not cleanly decode ${rawByteLen} trailing byte(s) against constructor ABI: ${err instanceof Error ? err.message : String(err)}`,
            assertion,
        };
    }
}

interface AstVarMeta {
    name: string;
    typeString: string;
    typeIdentifier?: string;
}

function collectAstVariableDeclarations(node: unknown, out: Map<string, AstVarMeta>): void {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
        for (const item of node) collectAstVariableDeclarations(item, out);
        return;
    }

    const rec = node as Record<string, unknown>;
    if (rec.nodeType === 'VariableDeclaration' && rec.id !== undefined) {
        const typeDescriptions = rec.typeDescriptions as Record<string, unknown> | undefined;
        const name = typeof rec.name === 'string' && rec.name ? rec.name : `immutable_${rec.id}`;
        const typeString = typeof typeDescriptions?.typeString === 'string' ? typeDescriptions.typeString : 'bytes32';
        const typeIdentifier = typeof typeDescriptions?.typeIdentifier === 'string' ? typeDescriptions.typeIdentifier : undefined;
        out.set(String(rec.id), { name, typeString, typeIdentifier });
    }

    for (const val of Object.values(rec)) {
        if (val && typeof val === 'object') {
            collectAstVariableDeclarations(val, out);
        }
    }
}

function resolveAbiTypeForImmutable(typeString: string, typeIdentifier?: string): string {
    const cleaned = typeString.trim();
    if (cleaned === 'address' || cleaned === 'address payable' || cleaned.startsWith('contract ')) {
        return 'address';
    }
    if (cleaned === 'bool') return 'bool';
    if (/^u?int(\d+)?$/.test(cleaned)) {
        return cleaned === 'uint' ? 'uint256' : cleaned === 'int' ? 'int256' : cleaned;
    }
    if (/^bytes([1-9]|[12]\d|3[0-2])$/.test(cleaned)) {
        return cleaned;
    }
    if (cleaned.startsWith('enum ')) {
        return 'uint8';
    }
    if (typeIdentifier) {
        if (typeIdentifier.includes('t_address')) return 'address';
        if (typeIdentifier.includes('t_bool')) return 'bool';
        const uintMatch = typeIdentifier.match(/t_(u?int\d+)/);
        if (uintMatch) return uintMatch[1]!;
        const bytesMatch = typeIdentifier.match(/t_(bytes\d+)/);
        if (bytesMatch) return bytesMatch[1]!;
    }
    return 'bytes32';
}

export function extractImmutables(onChainRuntimeHex: Hex, immutableReferences: ImmutableReferences, asts: Record<string, unknown>): ExtractedImmutable[] {
    const entries = Object.entries(immutableReferences);
    if (entries.length === 0) return [];

    const runtimeBytes = hexToBytes(normalizeHex(onChainRuntimeHex));
    const varMap = new Map<string, AstVarMeta>();
    for (const ast of Object.values(asts)) {
        collectAstVariableDeclarations(ast, varMap);
    }

    const results: ExtractedImmutable[] = [];

    for (const [astId, offsets] of entries) {
        if (offsets.length === 0) continue;
        const meta = varMap.get(astId);
        const name = meta?.name ?? `immutable_${astId}`;
        const typeString = meta?.typeString ?? 'bytes32';
        const abiType = resolveAbiTypeForImmutable(typeString, meta?.typeIdentifier);

        const extractedHexes: Hex[] = [];
        for (const range of offsets) {
            if (range.start + range.length <= runtimeBytes.length) {
                extractedHexes.push(bytesToHex(runtimeBytes.subarray(range.start, range.start + range.length)));
            }
        }

        const firstHex: Hex = extractedHexes[0] ?? '0x';
        const consistentAcrossReferences = extractedHexes.every((h) => h.toLowerCase() === firstHex.toLowerCase());

        let formatted: string = firstHex;
        if (firstHex.length === 66) {
            // Standard 32-byte immutable word
            try {
                const [decoded] = decodeAbiParameters([{ type: abiType }], firstHex);
                formatted = formatDecodedValue(decoded);
            } catch {
                formatted = firstHex;
            }
        }

        results.push({
            astId,
            name,
            type: typeString,
            rawHex: firstHex,
            formatted,
            offsets,
            consistentAcrossReferences,
        });
    }

    return results;
}
