import { bytesToHex, hexToBytes, type Hex } from 'viem';
import type { BytecodeHashMode, DecodedCborMetadata } from './types.ts';

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

const KNOWN_SOLIDITY_CBOR_KEYS = new Set(['ipfs', 'bzzr1', 'bzzr0', 'solc', 'experimental']);

export function encodeBase58(bytes: Uint8Array): string {
    if (bytes.length === 0) return '';
    let leadingZeros = 0;
    while (leadingZeros < bytes.length && bytes[leadingZeros] === 0) {
        leadingZeros++;
    }

    const digits: number[] = [0];
    for (const byte of bytes) {
        let carry = byte;
        for (let i = 0; i < digits.length; i++) {
            carry += (digits[i] ?? 0) << 8;
            digits[i] = carry % 58;
            carry = Math.floor(carry / 58);
        }
        while (carry > 0) {
            digits.push(carry % 58);
            carry = Math.floor(carry / 58);
        }
    }

    let result = '1'.repeat(leadingZeros);
    for (let i = digits.length - 1; i >= 0; i--) {
        result += BASE58_ALPHABET[digits[i] ?? 0];
    }
    return result;
}

interface CborDecodeStep {
    value: unknown;
    nextOffset: number;
}

function readUint(bytes: Uint8Array, offset: number, additionalInfo: number): { value: number; nextOffset: number } {
    if (additionalInfo < 24) {
        return { value: additionalInfo, nextOffset: offset };
    }
    if (additionalInfo === 24) {
        if (offset + 1 > bytes.length) throw new Error('CBOR unexpected EOF (uint8)');
        return { value: bytes[offset]!, nextOffset: offset + 1 };
    }
    if (additionalInfo === 25) {
        if (offset + 2 > bytes.length) throw new Error('CBOR unexpected EOF (uint16)');
        return { value: (bytes[offset]! << 8) | bytes[offset + 1]!, nextOffset: offset + 2 };
    }
    if (additionalInfo === 26) {
        if (offset + 4 > bytes.length) throw new Error('CBOR unexpected EOF (uint32)');
        const value = ((bytes[offset]! << 24) >>> 0) + (bytes[offset + 1]! << 16) + (bytes[offset + 2]! << 8) + bytes[offset + 3]!;
        return { value, nextOffset: offset + 4 };
    }
    if (additionalInfo === 27) {
        if (offset + 8 > bytes.length) throw new Error('CBOR unexpected EOF (uint64)');
        let big = 0n;
        for (let i = 0; i < 8; i++) {
            big = (big << 8n) | BigInt(bytes[offset + i]!);
        }
        if (big > BigInt(Number.MAX_SAFE_INTEGER)) {
            throw new Error('CBOR uint64 exceeds MAX_SAFE_INTEGER');
        }
        return { value: Number(big), nextOffset: offset + 8 };
    }
    throw new Error(`Unsupported CBOR additional info: ${additionalInfo}`);
}

export function decodeCborItem(bytes: Uint8Array, startOffset = 0): CborDecodeStep {
    if (startOffset >= bytes.length) {
        throw new Error('CBOR unexpected EOF');
    }

    const initialByte = bytes[startOffset]!;
    const majorType = initialByte >> 5;
    const additionalInfo = initialByte & 0x1f;
    let offset = startOffset + 1;

    switch (majorType) {
        case 0: {
            const { value, nextOffset } = readUint(bytes, offset, additionalInfo);
            return { value, nextOffset };
        }
        case 1: {
            const { value, nextOffset } = readUint(bytes, offset, additionalInfo);
            return { value: -1 - value, nextOffset };
        }
        case 2: {
            const { value: length, nextOffset } = readUint(bytes, offset, additionalInfo);
            if (nextOffset + length > bytes.length) {
                throw new Error('CBOR byte string exceeds buffer');
            }
            return {
                value: bytes.subarray(nextOffset, nextOffset + length),
                nextOffset: nextOffset + length,
            };
        }
        case 3: {
            const { value: length, nextOffset } = readUint(bytes, offset, additionalInfo);
            if (nextOffset + length > bytes.length) {
                throw new Error('CBOR text string exceeds buffer');
            }
            const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(nextOffset, nextOffset + length));
            return { value: text, nextOffset: nextOffset + length };
        }
        case 4: {
            const { value: length, nextOffset } = readUint(bytes, offset, additionalInfo);
            offset = nextOffset;
            const arr: unknown[] = [];
            for (let i = 0; i < length; i++) {
                const item = decodeCborItem(bytes, offset);
                arr.push(item.value);
                offset = item.nextOffset;
            }
            return { value: arr, nextOffset: offset };
        }
        case 5: {
            const { value: length, nextOffset } = readUint(bytes, offset, additionalInfo);
            offset = nextOffset;
            const obj: Record<string, unknown> = {};
            for (let i = 0; i < length; i++) {
                const keyItem = decodeCborItem(bytes, offset);
                if (typeof keyItem.value !== 'string') {
                    throw new Error('Expected string key in Solidity CBOR metadata map');
                }
                const valItem = decodeCborItem(bytes, keyItem.nextOffset);
                obj[keyItem.value] = valItem.value;
                offset = valItem.nextOffset;
            }
            return { value: obj, nextOffset: offset };
        }
        case 7: {
            if (additionalInfo === 20) return { value: false, nextOffset: offset };
            if (additionalInfo === 21) return { value: true, nextOffset: offset };
            if (additionalInfo === 22) return { value: null, nextOffset: offset };
            if (additionalInfo === 23) return { value: undefined, nextOffset: offset };
            throw new Error(`Unsupported CBOR simple value: ${additionalInfo}`);
        }
        default:
            throw new Error(`Unsupported CBOR major type: ${majorType}`);
    }
}

function buildDecodedMetadata(map: Record<string, unknown>, rawBytes: Uint8Array, cborLength: number): DecodedCborMetadata | undefined {
    const keys = Object.keys(map);
    if (keys.length === 0) return undefined;
    const hasKnownKey = keys.some((k) => KNOWN_SOLIDITY_CBOR_KEYS.has(k));
    if (!hasKnownKey) return undefined;

    let solc: string | undefined;
    if (map.solc instanceof Uint8Array && map.solc.length === 3) {
        solc = `${map.solc[0]}.${map.solc[1]}.${map.solc[2]}`;
    } else if (typeof map.solc === 'string') {
        solc = map.solc;
    }

    let ipfs: string | undefined;
    let ipfsHex: Hex | undefined;
    if (map.ipfs instanceof Uint8Array) {
        ipfsHex = bytesToHex(map.ipfs);
        ipfs = encodeBase58(map.ipfs);
    }

    let bzzr1: Hex | undefined;
    if (map.bzzr1 instanceof Uint8Array) {
        bzzr1 = bytesToHex(map.bzzr1);
    }

    let bzzr0: Hex | undefined;
    if (map.bzzr0 instanceof Uint8Array) {
        bzzr0 = bytesToHex(map.bzzr0);
    }

    const experimental = typeof map.experimental === 'boolean' ? map.experimental : undefined;

    let bytecodeHashMode: BytecodeHashMode = 'none';
    if (ipfsHex) {
        bytecodeHashMode = 'ipfs';
    } else if (bzzr1) {
        bytecodeHashMode = 'bzzr1';
    }

    const rawFields: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(map)) {
        rawFields[k] = v instanceof Uint8Array ? bytesToHex(v) : v;
    }

    return {
        rawHex: bytesToHex(rawBytes),
        cborLength,
        totalSuffixBytes: cborLength + 2,
        solc,
        ipfs,
        ipfsHex,
        bzzr1,
        bzzr0,
        experimental,
        bytecodeHashMode,
        rawFields,
    };
}

export interface SplitBytecodeResult {
    codeWithoutCbor: Uint8Array;
    cbor?: DecodedCborMetadata;
}

/**
 * Parses and strips Solidity's trailing CBOR auxdata from the end of a bytecode buffer.
 * Solidity appends: <cbor_map (L bytes)><L as big-endian uint16 (2 bytes)>.
 */
export function splitTrailingCborAuxdata(bytecode: Uint8Array | Hex): SplitBytecodeResult {
    const bytes = typeof bytecode === 'string' ? hexToBytes(bytecode) : bytecode;
    if (bytes.length < 4) {
        return { codeWithoutCbor: bytes };
    }

    const cborLength = (bytes[bytes.length - 2]! << 8) | bytes[bytes.length - 1]!;
    if (cborLength === 0 || cborLength + 2 > bytes.length) {
        return { codeWithoutCbor: bytes };
    }

    const cborStart = bytes.length - 2 - cborLength;
    const cborSlice = bytes.subarray(cborStart, bytes.length - 2);

    try {
        const decoded = decodeCborItem(cborSlice, 0);
        if (decoded.nextOffset !== cborLength) {
            return { codeWithoutCbor: bytes };
        }
        if (!decoded.value || typeof decoded.value !== 'object' || Array.isArray(decoded.value)) {
            return { codeWithoutCbor: bytes };
        }
        const rawAux = bytes.subarray(cborStart);
        const metadata = buildDecodedMetadata(decoded.value as Record<string, unknown>, rawAux, cborLength);
        if (!metadata) {
            return { codeWithoutCbor: bytes };
        }
        return {
            codeWithoutCbor: bytes.subarray(0, cborStart),
            cbor: metadata,
        };
    } catch {
        return { codeWithoutCbor: bytes };
    }
}

/**
 * Attempts to parse a Solidity CBOR auxdata block starting at `startOffset` inside a larger buffer
 * (e.g. `tx.input` right after creation code and right before ABI-encoded constructor arguments).
 */
export function parseCborAuxdataAt(bytes: Uint8Array, startOffset: number): DecodedCborMetadata | undefined {
    if (startOffset >= bytes.length) return undefined;
    // Must start with a CBOR map (major type 5 -> 0xa0..0xbf)
    const initialByte = bytes[startOffset]!;
    if (initialByte >> 5 !== 5) return undefined;

    try {
        const decoded = decodeCborItem(bytes, startOffset);
        if (!decoded.value || typeof decoded.value !== 'object' || Array.isArray(decoded.value)) {
            return undefined;
        }
        const cborLength = decoded.nextOffset - startOffset;
        if (cborLength <= 0 || decoded.nextOffset + 2 > bytes.length) {
            return undefined;
        }
        const declaredLength = (bytes[decoded.nextOffset]! << 8) | bytes[decoded.nextOffset + 1]!;
        if (declaredLength !== cborLength) {
            return undefined;
        }
        const rawAux = bytes.subarray(startOffset, decoded.nextOffset + 2);
        return buildDecodedMetadata(decoded.value as Record<string, unknown>, rawAux, cborLength);
    } catch {
        return undefined;
    }
}

export interface EmbeddedCborBlock {
    start: number;
    length: number;
    cbor: DecodedCborMetadata;
}

/**
 * Scans a bytecode slice (with its own trailing CBOR already stripped) for embedded
 * Solidity CBOR auxdata blocks — e.g. child contract creation bytecodes embedded inside
 * factory contracts.
 */
export function findEmbeddedCborBlocks(bytes: Uint8Array): EmbeddedCborBlock[] {
    const blocks: EmbeddedCborBlock[] = [];
    let i = 0;

    while (i < bytes.length - 4) {
        const b = bytes[i]!;
        // Solidity CBOR metadata is always a small CBOR map (major type 5, 1..5 entries: 0xa1..0xa5)
        if (b >= 0xa1 && b <= 0xa5) {
            // Fast pre-check: first key in map must be a CBOR text string of length 4, 5, or 12
            // ("ipfs"=0x64, "solc"=0x64, "bzzr1"=0x65, "bzzr0"=0x65, "experimental"=0x6c)
            const next = bytes[i + 1]!;
            if (next === 0x64 || next === 0x65 || next === 0x6c) {
                const parsed = parseCborAuxdataAt(bytes, i);
                if (parsed) {
                    blocks.push({
                        start: i,
                        length: parsed.totalSuffixBytes,
                        cbor: parsed,
                    });
                    i += parsed.totalSuffixBytes;
                    continue;
                }
            }
        }
        i++;
    }

    return blocks;
}
