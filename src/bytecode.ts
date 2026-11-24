import { bytesToHex, getAddress, hexToBytes, type Address, type Hex } from 'viem';
import { findEmbeddedCborBlocks, parseCborAuxdataAt, splitTrailingCborAuxdata } from './cbor.ts';
import type { BytecodeCheckResult, ByteRange, DecodedCborMetadata, ImmutableReferences, LinkReferences, MismatchDiagnostic, UnlinkedLibraryInfo } from './types.ts';

export function normalizeHex(raw: string): Hex {
    const cleaned = raw.trim().replace(/^0x/i, '').toLowerCase();
    return `0x${cleaned}`;
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
        if (a[i] !== b[i]) return false;
    }
    return true;
}

function findFirstDiffOffset(a: Uint8Array, b: Uint8Array, maskedIndices?: Set<number>): number | null {
    const minLen = Math.min(a.length, b.length);
    for (let i = 0; i < minLen; i++) {
        if (maskedIndices?.has(i)) continue;
        if (a[i] !== b[i]) return i;
    }
    if (a.length !== b.length) return minLen;
    return null;
}

function formatHexWindow(bytes: Uint8Array, centerOffset: number, radius = 12): string {
    const start = Math.max(0, centerOffset - radius);
    const end = Math.min(bytes.length, centerOffset + radius);
    const slice = bytes.subarray(start, end);
    const prefix = start > 0 ? '...' : '';
    const suffix = end < bytes.length ? '...' : '';
    return `${prefix}${bytesToHex(slice)}${suffix} (bytes ${start}..${end})`;
}

function buildMismatchHints(local: Uint8Array, onChain: Uint8Array, localCbor?: DecodedCborMetadata, onChainCbor?: DecodedCborMetadata): string[] {
    const hints: string[] = [];

    if (localCbor?.solc && onChainCbor?.solc && localCbor.solc !== onChainCbor.solc) {
        hints.push(`Solc version differs: local ${localCbor.solc} vs on-chain ${onChainCbor.solc} (try --solc-version ${onChainCbor.solc}).`);
    }
    if (Boolean(localCbor) !== Boolean(onChainCbor)) {
        hints.push(
            onChainCbor
                ? 'On-chain bytecode includes CBOR metadata while local does not (try removing --no-cbor-metadata).'
                : 'On-chain bytecode has no CBOR metadata while local does (try --no-cbor-metadata).'
        );
    } else if (localCbor && onChainCbor && localCbor.bytecodeHashMode !== onChainCbor.bytecodeHashMode) {
        hints.push(
            `Metadata hash mode differs: local '${localCbor.bytecodeHashMode}' vs on-chain '${onChainCbor.bytecodeHashMode}' (try --bytecode-hash ${onChainCbor.bytecodeHashMode}).`
        );
    }

    const lengthDelta = Math.abs(local.length - onChain.length);
    if (lengthDelta > 0) {
        hints.push(
            `Executable bytecode length differs by ${lengthDelta} bytes (local ${local.length} vs on-chain ${onChain.length}). Check --optimizer, --optimizer-runs, --via-ir, --evm-version, or source commit.`
        );
    } else {
        hints.push('Executable bytecode lengths match but bytes differ. Check --evm-version, --optimizer-runs, constants/immutables, or linked library addresses (--libraries).');
    }

    return hints;
}

export function buildImmutableMask(immutableReferences: ImmutableReferences): Set<number> {
    const masked = new Set<number>();
    for (const ranges of Object.values(immutableReferences)) {
        for (const range of ranges) {
            for (let i = range.start; i < range.start + range.length; i++) {
                masked.add(i);
            }
        }
    }
    return masked;
}

interface EmbeddedCborMatchSummary {
    mask: Set<number>;
    embeddedCount: number;
    embeddedMismatches: number;
}

/**
 * Finds embedded Solidity CBOR auxdata blocks (e.g. child contracts inside factories)
 * that appear at identical byte offsets & lengths in both local and on-chain bytecodes.
 * Only aligned valid Solidity CBOR blocks are masked, preventing false positives on opcodes.
 */
function alignEmbeddedCborBlocks(localCode: Uint8Array, onChainCode: Uint8Array): EmbeddedCborMatchSummary {
    const mask = new Set<number>();
    if (localCode.length !== onChainCode.length) {
        return { mask, embeddedCount: 0, embeddedMismatches: 0 };
    }

    const localBlocks = findEmbeddedCborBlocks(localCode);
    if (localBlocks.length === 0) {
        return { mask, embeddedCount: 0, embeddedMismatches: 0 };
    }

    const onChainBlocks = findEmbeddedCborBlocks(onChainCode);
    const onChainByOffset = new Map(onChainBlocks.map((b) => [b.start, b]));

    let embeddedCount = 0;
    let embeddedMismatches = 0;

    for (const lb of localBlocks) {
        const ob = onChainByOffset.get(lb.start);
        if (!ob || ob.length !== lb.length) continue;

        embeddedCount++;
        if (lb.cbor.rawHex.toLowerCase() !== ob.cbor.rawHex.toLowerCase()) {
            embeddedMismatches++;
        }
        for (let i = lb.start; i < lb.start + lb.length; i++) {
            mask.add(i);
        }
    }

    return { mask, embeddedCount, embeddedMismatches };
}

/**
 * Solidity libraries prepend a self-address protection guard to their deployed bytecode:
 *   `0x73` (PUSH20) + <20 bytes of 0x00 locally, replaced with deployed library address on-chain> + `0x30` (ADDRESS) + `0x14` (EQ)
 * When `expectedAddress` is provided and `localCode` has this exact zeroed guard, substitutes
 * `expectedAddress` into bytes 1..21 so we cryptographically verify the guard matches the library's own address.
 */
export function substituteLibrarySelfAddress(localCode: Uint8Array, expectedAddress?: Address): Uint8Array {
    if (!expectedAddress || localCode.length < 23) return localCode;
    if (localCode[0] !== 0x73 || localCode[21] !== 0x30 || localCode[22] !== 0x14) {
        return localCode;
    }
    for (let i = 1; i < 21; i++) {
        if (localCode[i] !== 0) return localCode;
    }
    const patched = new Uint8Array(localCode);
    const addrBytes = hexToBytes(expectedAddress);
    patched.set(addrBytes, 1);
    return patched;
}

export function compareRuntimeBytecode(
    localDeployedHex: Hex,
    onChainRuntimeHex: Hex,
    immutableReferences: ImmutableReferences,
    expectedContractAddress?: Address
): BytecodeCheckResult {
    const localBytes = hexToBytes(normalizeHex(localDeployedHex));
    const onChainBytes = hexToBytes(normalizeHex(onChainRuntimeHex));

    const localSplit = splitTrailingCborAuxdata(localBytes);
    const onChainSplit = splitTrailingCborAuxdata(onChainBytes);

    const immutableMask = buildImmutableMask(immutableReferences);

    const localCode = substituteLibrarySelfAddress(localSplit.codeWithoutCbor, expectedContractAddress);
    const onChainCode = onChainSplit.codeWithoutCbor;

    const embedded = alignEmbeddedCborBlocks(localCode, onChainCode);
    const combinedMask = new Set<number>(immutableMask);
    for (const idx of embedded.mask) combinedMask.add(idx);

    let codeMatches = false;
    let firstDiff: number | null = null;

    if (localCode.length === onChainCode.length) {
        firstDiff = findFirstDiffOffset(localCode, onChainCode, combinedMask);
        codeMatches = firstDiff === null;
    } else {
        firstDiff = findFirstDiffOffset(localCode, onChainCode, combinedMask);
        codeMatches = false;
    }

    const outerMetadataMatches =
        (localSplit.cbor === undefined && onChainSplit.cbor === undefined) ||
        (localSplit.cbor !== undefined && onChainSplit.cbor !== undefined && localSplit.cbor.rawHex.toLowerCase() === onChainSplit.cbor.rawHex.toLowerCase());
    const metadataMatches = outerMetadataMatches && embedded.embeddedMismatches === 0;

    if (codeMatches) {
        return {
            verified: true,
            matchType: metadataMatches ? 'full' : 'partial',
            codeMatches: true,
            metadataMatches,
            localCbor: localSplit.cbor,
            onChainCbor: onChainSplit.cbor,
            embeddedCborCount: embedded.embeddedCount,
            embeddedCborMismatches: embedded.embeddedMismatches,
            localByteLength: localBytes.length,
            onChainByteLength: onChainBytes.length,
            maskedImmutableBytes: immutableMask.size,
        };
    }

    const mismatch: MismatchDiagnostic = {
        localByteLength: localCode.length,
        onChainByteLength: onChainCode.length,
        firstDiffByteOffset: firstDiff,
        localHexWindow: firstDiff !== null ? formatHexWindow(localCode, firstDiff) : undefined,
        onChainHexWindow: firstDiff !== null ? formatHexWindow(onChainCode, firstDiff) : undefined,
        hints: buildMismatchHints(localCode, onChainCode, localSplit.cbor, onChainSplit.cbor),
    };

    return {
        verified: false,
        matchType: 'mismatch',
        codeMatches: false,
        metadataMatches,
        localCbor: localSplit.cbor,
        onChainCbor: onChainSplit.cbor,
        embeddedCborCount: embedded.embeddedCount,
        embeddedCborMismatches: embedded.embeddedMismatches,
        localByteLength: localBytes.length,
        onChainByteLength: onChainBytes.length,
        maskedImmutableBytes: immutableMask.size,
        mismatch,
    };
}

export interface CreationComparisonOutput {
    check: BytecodeCheckResult;
    constructorArgsHex?: Hex;
}

/**
 * Compares compiled creation bytecode against on-chain `tx.input` (= creationBytecode + constructorArgs).
 * Strips CBOR auxdata from compiled creation bytecode to check exact prefix match
 * (allowing aligned embedded child-contract CBOR auxdata blocks for factory contracts),
 * then inspects the on-chain CBOR auxdata (if any) immediately following the executable prefix
 * and slices out the trailing constructor arguments.
 */
export function compareCreationBytecode(localCreationHex: Hex, onChainTxInputHex: Hex): CreationComparisonOutput {
    const localBytes = hexToBytes(normalizeHex(localCreationHex));
    const onChainBytes = hexToBytes(normalizeHex(onChainTxInputHex));

    const localSplit = splitTrailingCborAuxdata(localBytes);
    const localCode = localSplit.codeWithoutCbor;

    // Fast path: exact full prefix match (compiled creation bytecode including CBOR is an exact prefix of tx.input)
    if (onChainBytes.length >= localBytes.length) {
        const onChainPrefix = onChainBytes.subarray(0, localBytes.length);
        if (bytesEqual(localBytes, onChainPrefix)) {
            const embeddedBlocks = findEmbeddedCborBlocks(localCode);
            const argsBytes = onChainBytes.subarray(localBytes.length);
            return {
                check: {
                    verified: true,
                    matchType: 'full',
                    codeMatches: true,
                    metadataMatches: true,
                    localCbor: localSplit.cbor,
                    onChainCbor: localSplit.cbor,
                    embeddedCborCount: embeddedBlocks.length,
                    embeddedCborMismatches: 0,
                    localByteLength: localBytes.length,
                    onChainByteLength: localBytes.length,
                },
                constructorArgsHex: bytesToHex(argsBytes),
            };
        }
    }

    // Partial path: compare executable creation code (allowing aligned embedded child-contract CBOR blocks)
    if (onChainBytes.length >= localCode.length) {
        const onChainCodePrefix = onChainBytes.subarray(0, localCode.length);
        const embedded = alignEmbeddedCborBlocks(localCode, onChainCodePrefix);
        const firstDiff = findFirstDiffOffset(localCode, onChainCodePrefix, embedded.mask);

        if (firstDiff === null) {
            const onChainCbor = parseCborAuxdataAt(onChainBytes, localCode.length);
            const auxBytesLen = onChainCbor ? onChainCbor.totalSuffixBytes : 0;
            const creationEndOffset = localCode.length + auxBytesLen;
            const argsBytes = onChainBytes.subarray(creationEndOffset);

            const outerMetadataMatches =
                (localSplit.cbor === undefined && onChainCbor === undefined) ||
                (localSplit.cbor !== undefined && onChainCbor !== undefined && localSplit.cbor.rawHex.toLowerCase() === onChainCbor.rawHex.toLowerCase());
            const metadataMatches = outerMetadataMatches && embedded.embeddedMismatches === 0;

            return {
                check: {
                    verified: true,
                    matchType: metadataMatches ? 'full' : 'partial',
                    codeMatches: true,
                    metadataMatches,
                    localCbor: localSplit.cbor,
                    onChainCbor,
                    embeddedCborCount: embedded.embeddedCount,
                    embeddedCborMismatches: embedded.embeddedMismatches,
                    localByteLength: localBytes.length,
                    onChainByteLength: creationEndOffset,
                },
                constructorArgsHex: bytesToHex(argsBytes),
            };
        }
    }

    // Mismatch path: diagnose difference between localCode and the prefix of onChainBytes
    const comparableOnChain = onChainBytes.subarray(0, Math.min(onChainBytes.length, localCode.length));
    const embedded = alignEmbeddedCborBlocks(localCode, comparableOnChain);
    const firstDiff = findFirstDiffOffset(localCode, comparableOnChain, embedded.mask);
    const onChainCborGuess = onChainBytes.length >= localCode.length ? parseCborAuxdataAt(onChainBytes, localCode.length) : undefined;

    const mismatch: MismatchDiagnostic = {
        localByteLength: localBytes.length,
        onChainByteLength: onChainBytes.length,
        firstDiffByteOffset: firstDiff,
        localHexWindow: firstDiff !== null ? formatHexWindow(localCode, firstDiff) : undefined,
        onChainHexWindow: firstDiff !== null ? formatHexWindow(onChainBytes, firstDiff) : undefined,
        hints: buildMismatchHints(localCode, comparableOnChain, localSplit.cbor, onChainCborGuess),
    };

    return {
        check: {
            verified: false,
            matchType: 'mismatch',
            codeMatches: false,
            metadataMatches: false,
            localCbor: localSplit.cbor,
            onChainCbor: onChainCborGuess,
            embeddedCborCount: embedded.embeddedCount,
            embeddedCborMismatches: embedded.embeddedMismatches,
            localByteLength: localBytes.length,
            onChainByteLength: onChainBytes.length,
            mismatch,
        },
    };
}

/**
 * Checks if a hex bytecode string contains unlinked Solidity library placeholders (`__$...$__`).
 */
export function hasUnlinkedLibraryPlaceholders(rawHex: string): boolean {
    return rawHex.includes('__$') || rawHex.includes('__');
}

export function flattenLinkReferences(linkRefs: Record<string, Record<string, ByteRange[]>>): Array<{ file: string; name: string; offsets: ByteRange[] }> {
    const result: Array<{ file: string; name: string; offsets: ByteRange[] }> = [];
    for (const [file, libs] of Object.entries(linkRefs)) {
        for (const [name, offsets] of Object.entries(libs)) {
            if (offsets.length > 0) {
                result.push({ file, name, offsets });
            }
        }
    }
    return result;
}

export interface ExtractedLibraryAddress {
    file: string;
    name: string;
    address: Address;
    consistentAcrossReferences: boolean;
    occurrences: number;
}

/**
 * Extracts deployed 20-byte library addresses from on-chain runtime bytecode (and creation
 * `tx.input` for constructor-only libraries) using `solc`'s `linkReferences` byte offsets.
 */
export function extractLinkedLibraryAddresses(
    creationLinkRefs: LinkReferences,
    deployedLinkRefs: LinkReferences,
    onChainRuntimeHex: Hex,
    onChainTxInputHex?: Hex
): { extracted: ExtractedLibraryAddress[]; unresolved: UnlinkedLibraryInfo[] } {
    const runtimeBytes = hexToBytes(normalizeHex(onChainRuntimeHex));
    const txInputBytes = onChainTxInputHex ? hexToBytes(normalizeHex(onChainTxInputHex)) : undefined;

    const deployedList = flattenLinkReferences(deployedLinkRefs);
    const creationList = flattenLinkReferences(creationLinkRefs);

    const byKey = new Map<string, { file: string; name: string; deployedOffsets: ByteRange[]; creationOffsets: ByteRange[] }>();

    for (const item of deployedList) {
        const key = `${item.file}:${item.name}`;
        byKey.set(key, {
            file: item.file,
            name: item.name,
            deployedOffsets: item.offsets,
            creationOffsets: [],
        });
    }
    for (const item of creationList) {
        const key = `${item.file}:${item.name}`;
        const existing = byKey.get(key);
        if (existing) {
            existing.creationOffsets.push(...item.offsets);
        } else {
            byKey.set(key, {
                file: item.file,
                name: item.name,
                deployedOffsets: [],
                creationOffsets: [...item.offsets],
            });
        }
    }

    const extracted: ExtractedLibraryAddress[] = [];
    const unresolved: UnlinkedLibraryInfo[] = [];

    for (const entry of byKey.values()) {
        const extractedAddrs: Address[] = [];

        for (const range of entry.deployedOffsets) {
            if (range.length === 20 && range.start + 20 <= runtimeBytes.length) {
                const addrHex = bytesToHex(runtimeBytes.subarray(range.start, range.start + 20));
                extractedAddrs.push(getAddress(addrHex));
            }
        }

        if (txInputBytes) {
            for (const range of entry.creationOffsets) {
                if (range.length === 20 && range.start + 20 <= txInputBytes.length) {
                    const addrHex = bytesToHex(txInputBytes.subarray(range.start, range.start + 20));
                    extractedAddrs.push(getAddress(addrHex));
                }
            }
        }

        if (extractedAddrs.length === 0) {
            unresolved.push({
                file: entry.file,
                name: entry.name,
                offsets: [...entry.deployedOffsets, ...entry.creationOffsets],
            });
            continue;
        }

        const firstAddr = extractedAddrs[0]!;
        const consistent = extractedAddrs.every((a) => a.toLowerCase() === firstAddr.toLowerCase());

        extracted.push({
            file: entry.file,
            name: entry.name,
            address: firstAddr,
            consistentAcrossReferences: consistent,
            occurrences: extractedAddrs.length,
        });
    }

    return { extracted, unresolved };
}
