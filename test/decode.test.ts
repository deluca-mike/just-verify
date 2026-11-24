import { describe, expect, it } from 'vitest';
import { encodeAbiParameters, type Abi } from 'viem';
import { decodeConstructorArgs, extractImmutables } from '../src/decode.ts';

const SAMPLE_ABI: Abi = [
    {
        type: 'constructor',
        stateMutability: 'nonpayable',
        inputs: [
            { name: 'owner', type: 'address' },
            { name: 'cap', type: 'uint256' },
            { name: 'label', type: 'string' },
        ],
    },
];

describe('constructor args and immutable decoding', () => {
    it('decodes constructor args and validates matching --constructor-args (hex & json)', () => {
        const encoded = encodeAbiParameters(
            [
                { name: 'owner', type: 'address' },
                { name: 'cap', type: 'uint256' },
                { name: 'label', type: 'string' },
            ],
            ['0x1111111111111111111111111111111111111111', 1000000n, 'Treasury']
        );

        const resJson = decodeConstructorArgs(SAMPLE_ABI, encoded, '["0x1111111111111111111111111111111111111111", "1000000", "Treasury"]');
        expect(resJson.decodeWarning).toBeUndefined();
        expect(resJson.decoded).toHaveLength(3);
        expect(resJson.decoded?.[0]?.formatted).toBe('0x1111111111111111111111111111111111111111');
        expect(resJson.decoded?.[1]?.formatted).toBe('1000000');
        expect(resJson.decoded?.[2]?.formatted).toBe('Treasury');
        expect(resJson.assertion?.matched).toBe(true);

        const resMismatch = decodeConstructorArgs(SAMPLE_ABI, encoded, '["0x1111111111111111111111111111111111111111", "999", "Treasury"]');
        expect(resMismatch.assertion?.matched).toBe(false);
    });

    it('emits a succinct warning instead of throwing when trailing bytes cannot decode', () => {
        const res = decodeConstructorArgs(SAMPLE_ABI, '0xdeadbeef');
        expect(res.available).toBe(true);
        expect(res.decodeWarning).toMatch(/Could not cleanly decode/);
    });

    it('extracts named immutable values from runtime bytecode using AST metadata', () => {
        const addrWord = encodeAbiParameters([{ type: 'address' }], ['0xAb5801a7D398351b8bE11C439e05C5B3259aeC9B']).slice(2);
        const runtime = `0x6080${addrWord}00${addrWord}` as const;

        const immutables = extractImmutables(
            runtime,
            {
                '101': [
                    { start: 2, length: 32 },
                    { start: 35, length: 32 },
                ],
            },
            {
                'src/Test.sol': {
                    nodeType: 'SourceUnit',
                    nodes: [
                        {
                            nodeType: 'VariableDeclaration',
                            id: 101,
                            name: 'ADMIN',
                            typeDescriptions: { typeString: 'address' },
                        },
                    ],
                },
            }
        );

        expect(immutables).toHaveLength(1);
        expect(immutables[0]?.name).toBe('ADMIN');
        expect(immutables[0]?.formatted).toBe('0xAb5801a7D398351b8bE11C439e05C5B3259aeC9B');
        expect(immutables[0]?.consistentAcrossReferences).toBe(true);
    });
});
