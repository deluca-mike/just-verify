import { describe, expect, it } from 'vitest';
import { hexToBytes, type Hex } from 'viem';
import { encodeBase58, parseCborAuxdataAt, splitTrailingCborAuxdata } from '../src/cbor.ts';

// Real Solidity 0.8.28 CBOR auxdata: { ipfs: <34 bytes>, solc: 0x00081c } (51 bytes + 0x0033)
const SAMPLE_IPFS_MULTIHASH = '1220' + 'ab'.repeat(32);
const SAMPLE_CBOR_HEX = `a264697066735822${SAMPLE_IPFS_MULTIHASH}64736f6c634300081c0033` as const;

// Solidity CBOR with bytecodeHash=none: { solc: 0x00081a } (10 bytes + 0x000a)
const SAMPLE_SOLC_ONLY_CBOR = 'a164736f6c634300081a000a' as const;

describe('cbor auxdata parsing', () => {
    it('decodes standard Solidity ipfs + solc trailing CBOR metadata', () => {
        const code = `0x6080604052${SAMPLE_CBOR_HEX}` as Hex;
        const split = splitTrailingCborAuxdata(code);

        expect(split.codeWithoutCbor).toEqual(hexToBytes('0x6080604052'));
        expect(split.cbor).toBeDefined();
        expect(split.cbor?.solc).toBe('0.8.28');
        expect(split.cbor?.bytecodeHashMode).toBe('ipfs');
        expect(split.cbor?.ipfsHex).toBe(`0x${SAMPLE_IPFS_MULTIHASH}`);
        expect(split.cbor?.ipfs).toBe(encodeBase58(hexToBytes(`0x${SAMPLE_IPFS_MULTIHASH}`)));
        expect(split.cbor?.cborLength).toBe(51);
        expect(split.cbor?.totalSuffixBytes).toBe(53);
    });

    it('decodes solc-only CBOR metadata (bytecodeHash=none)', () => {
        const code = `0x60016002${SAMPLE_SOLC_ONLY_CBOR}` as Hex;
        const split = splitTrailingCborAuxdata(code);

        expect(split.codeWithoutCbor).toEqual(hexToBytes('0x60016002'));
        expect(split.cbor?.solc).toBe('0.8.26');
        expect(split.cbor?.bytecodeHashMode).toBe('none');
        expect(split.cbor?.ipfs).toBeUndefined();
    });

    it('returns raw bytecode untouched when no valid CBOR metadata is present', () => {
        const code = '0x6080604052600080fdfe' as Hex;
        const split = splitTrailingCborAuxdata(code);

        expect(split.cbor).toBeUndefined();
        expect(split.codeWithoutCbor).toEqual(hexToBytes(code));
    });

    it('parses CBOR auxdata at an arbitrary offset inside tx.input before constructor args', () => {
        const prefix = '6080604052';
        const ctorArgs = '000000000000000000000000000000000000000000000000000000000000002a';
        const txInput = hexToBytes(`0x${prefix}${SAMPLE_CBOR_HEX}${ctorArgs}`);

        const parsed = parseCborAuxdataAt(txInput, prefix.length / 2);
        expect(parsed).toBeDefined();
        expect(parsed?.solc).toBe('0.8.28');
        expect(parsed?.totalSuffixBytes).toBe(53);
    });
});
