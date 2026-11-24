import { describe, expect, it } from 'vitest';
import type { Hex } from 'viem';
import { compareCreationBytecode, compareRuntimeBytecode } from '../src/bytecode.ts';

const CBOR_A = `a2646970667358221220${'11'.repeat(32)}64736f6c634300081c0033`;
const CBOR_B = `a2646970667358221220${'22'.repeat(32)}64736f6c634300081c0033`;

describe('bytecode comparison', () => {
    it('matches runtime bytecode with immutables masked (full match)', () => {
        const localRuntime = `0x60806040527f${'00'.repeat(32)}600052${CBOR_A}` as Hex;
        const onChainRuntime = `0x60806040527f${'de'.repeat(32)}600052${CBOR_A}` as Hex;

        const result = compareRuntimeBytecode(localRuntime, onChainRuntime, {
            '42': [{ start: 6, length: 32 }],
        });

        expect(result.verified).toBe(true);
        expect(result.matchType).toBe('full');
        expect(result.codeMatches).toBe(true);
        expect(result.metadataMatches).toBe(true);
        expect(result.maskedImmutableBytes).toBe(32);
    });

    it('detects partial match when only CBOR metadata hash differs', () => {
        const localRuntime = `0x6080604052${CBOR_A}` as Hex;
        const onChainRuntime = `0x6080604052${CBOR_B}` as Hex;

        const result = compareRuntimeBytecode(localRuntime, onChainRuntime, {});
        expect(result.verified).toBe(true);
        expect(result.matchType).toBe('partial');
        expect(result.codeMatches).toBe(true);
        expect(result.metadataMatches).toBe(false);
    });

    it('produces actionable diagnostics on runtime mismatch', () => {
        const localRuntime = `0x608060405201${CBOR_A}` as Hex;
        const onChainRuntime = `0x608060405202${CBOR_A}` as Hex;

        const result = compareRuntimeBytecode(localRuntime, onChainRuntime, {});
        expect(result.verified).toBe(false);
        expect(result.matchType).toBe('mismatch');
        expect(result.mismatch?.firstDiffByteOffset).toBe(5);
        expect(result.mismatch?.hints.length).toBeGreaterThan(0);
    });

    it('matches creation bytecode (full match) and extracts constructor args', () => {
        const ctorArgs = '000000000000000000000000000000000000000000000000000000000000007b';
        const localCreation = `0x6080604052${CBOR_A}` as Hex;
        const txInput = `0x6080604052${CBOR_A}${ctorArgs}` as Hex;

        const { check, constructorArgsHex } = compareCreationBytecode(localCreation, txInput);
        expect(check.verified).toBe(true);
        expect(check.matchType).toBe('full');
        expect(constructorArgsHex).toBe(`0x${ctorArgs}`);
    });

    it('matches creation bytecode (partial match with different CBOR) and still extracts constructor args', () => {
        const ctorArgs = '00000000000000000000000000000000000000000000000000000000000000ff';
        const localCreation = `0x6080604052${CBOR_A}` as Hex;
        const txInput = `0x6080604052${CBOR_B}${ctorArgs}` as Hex;

        const { check, constructorArgsHex } = compareCreationBytecode(localCreation, txInput);
        expect(check.verified).toBe(true);
        expect(check.matchType).toBe('partial');
        expect(check.metadataMatches).toBe(false);
        expect(constructorArgsHex).toBe(`0x${ctorArgs}`);
    });

    it('recognizes embedded child contract CBOR metadata inside factory contracts', () => {
        // Factory bytecode containing child creation code (with embedded CBOR) + outer CBOR
        const localFactory = `0x6080604052${CBOR_A}0000${CBOR_A}` as Hex;
        const onChainFull = `0x6080604052${CBOR_A}0000${CBOR_A}` as Hex;
        const onChainChildDiff = `0x6080604052${CBOR_B}0000${CBOR_B}` as Hex;

        const fullRt = compareRuntimeBytecode(localFactory, onChainFull, {});
        expect(fullRt.verified).toBe(true);
        expect(fullRt.matchType).toBe('full');
        expect(fullRt.embeddedCborCount).toBe(1);
        expect(fullRt.embeddedCborMismatches).toBe(0);

        const partialRt = compareRuntimeBytecode(localFactory, onChainChildDiff, {});
        expect(partialRt.verified).toBe(true);
        expect(partialRt.matchType).toBe('partial');
        expect(partialRt.metadataMatches).toBe(false);
        expect(partialRt.embeddedCborCount).toBe(1);
        expect(partialRt.embeddedCborMismatches).toBe(1);

        const partialCr = compareCreationBytecode(localFactory, `${onChainChildDiff}00` as Hex);
        expect(partialCr.check.verified).toBe(true);
        expect(partialCr.check.matchType).toBe('partial');
        expect(partialCr.check.embeddedCborCount).toBe(1);
        expect(partialCr.check.embeddedCborMismatches).toBe(1);
        expect(partialCr.constructorArgsHex).toBe('0x00');
    });

    it('handles back-to-back and multi-level nested factory CBOR metadata blocks', () => {
        // GrandFactory -> MidFactory -> LeafContract where Leaf and Mid CBORs sit back-to-back right before GrandFactory's trailing CBOR
        const localNested = `0x6080604052${CBOR_A}${CBOR_A}${CBOR_A}` as Hex;
        const onChainDiff = `0x6080604052${CBOR_B}${CBOR_B}${CBOR_B}` as Hex;

        const fullRt = compareRuntimeBytecode(localNested, localNested, {});
        expect(fullRt.verified).toBe(true);
        expect(fullRt.matchType).toBe('full');
        expect(fullRt.embeddedCborCount).toBe(2);
        expect(fullRt.embeddedCborMismatches).toBe(0);

        const partialRt = compareRuntimeBytecode(localNested, onChainDiff, {});
        expect(partialRt.verified).toBe(true);
        expect(partialRt.matchType).toBe('partial');
        expect(partialRt.embeddedCborCount).toBe(2);
        expect(partialRt.embeddedCborMismatches).toBe(2);
    });
});
