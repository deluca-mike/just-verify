import { describe, expect, it } from 'vitest';
import { resolvePositionalAddressAndContract } from '../src/cli.ts';
import { formatJsonReport, formatMarkdownReport, formatTerminalReport } from '../src/formatter.ts';
import type { VerificationResult } from '../src/types.ts';

const SAMPLE_RESULT: VerificationResult = {
    verdict: 'FULL_MATCH',
    passed: true,
    strict: false,
    chainId: 1,
    chainName: 'Ethereum Mainnet',
    address: '0x1111111111111111111111111111111111111111',
    contract: { sourcePath: 'src/Vault.sol', contractName: 'Vault' },
    deployment: {
        found: true,
        method: 'CREATE1',
        blockNumber: 21000000n,
        blockTimestamp: 1730000000n,
        txHash: `0x${'cc'.repeat(32)}`,
        deployer: '0x2222222222222222222222222222222222222222',
    },
    creation: {
        verified: true,
        matchType: 'full',
        codeMatches: true,
        metadataMatches: true,
        localByteLength: 500,
        onChainByteLength: 500,
    },
    runtime: {
        verified: true,
        matchType: 'full',
        codeMatches: true,
        metadataMatches: true,
        localByteLength: 400,
        onChainByteLength: 400,
        maskedImmutableBytes: 32,
    },
    constructorArgs: {
        available: true,
        rawHex: '0x',
        decoded: [{ name: 'cap', type: 'uint256', value: 100n, formatted: '100' }],
    },
    immutables: [
        {
            astId: '10',
            name: 'CAP',
            type: 'uint256',
            rawHex: `0x${'00'.repeat(31)}64`,
            formatted: '100',
            offsets: [{ start: 10, length: 32 }],
            consistentAcrossReferences: true,
        },
    ],
    linkedLibraries: [],
    unlinkedLibraries: [],
    compiler: {
        solcVersion: { value: '0.8.28', source: 'on-chain CBOR' },
        optimizerEnabled: { value: true, source: 'flag' },
        optimizerRuns: { value: 200, source: 'default' },
        viaIr: { value: false, source: 'default' },
        evmVersion: { value: 'cancun', source: 'flag' },
        bytecodeHash: { value: 'ipfs', source: 'on-chain CBOR' },
        cborMetadata: { value: true, source: 'on-chain CBOR' },
        remappings: [],
        libraries: [],
        foundryTomlUsed: false,
        remappingsTxtUsed: false,
    },
    git: {
        isGitRepo: true,
        commit: 'abcdef1234567890abcdef1234567890abcdef12',
        shortCommit: 'abcdef1',
        branch: 'main',
        dirty: false,
        dirtyFilesCount: 0,
        targetFileDirty: false,
    },
    verifiedItems: ['Creation bytecode opcodes', 'Runtime bytecode opcodes'],
    unverifiedItems: [],
    warnings: [],
    verifiedAtIso: '2026-11-24T05:00:00.000Z',
};

describe('formatters and CLI argument parsing', () => {
    it('renders clean PR markdown without ANSI escape codes or RPC URLs', () => {
        const md = formatMarkdownReport(SAMPLE_RESULT);
        expect(md).toContain('### ✅ Bytecode Verification: FULL MATCH — VERIFIED');
        expect(md).toContain('| solc version | `0.8.28` | on-chain CBOR |');
        expect(md).toContain('#### Constructor Arguments');
        expect(md).toContain('#### Immutable Variables');
        expect(md).not.toMatch(/\u001b\[/);
        expect(md.toLowerCase()).not.toContain('rpc');
    });

    it('renders PARTIAL_MATCH with ✅ (not caution) and clarifies executable bytecode matched', () => {
        const partialResult: VerificationResult = {
            ...SAMPLE_RESULT,
            verdict: 'PARTIAL_MATCH',
            passed: true,
            creation: { ...SAMPLE_RESULT.creation, matchType: 'partial', metadataMatches: false },
            runtime: { ...SAMPLE_RESULT.runtime, matchType: 'partial', metadataMatches: false },
        };

        const md = formatMarkdownReport(partialResult);
        expect(md).toContain('### ✅ Bytecode Verification: PARTIAL MATCH (Executable Bytecode Verified) — VERIFIED');
        expect(md).toContain('100% of executable creation and runtime opcodes match on-chain');

        const term = formatTerminalReport(partialResult, false);
        expect(term).toContain('✅ PARTIAL MATCH (Executable Bytecode Verified) — VERIFIED');
        expect(term).toContain('only non-executing CBOR metadata hash(es) differ');
    });

    it('renders terminal output without ANSI codes when useColor=false', () => {
        const out = formatTerminalReport(SAMPLE_RESULT, false);
        expect(out).toContain('FULL MATCH — VERIFIED');
        expect(out).toContain('[on-chain CBOR]');
        expect(out).not.toMatch(/\u001b\[/);
    });

    it('serializes bigints cleanly in JSON output', () => {
        const json = formatJsonReport(SAMPLE_RESULT);
        const parsed = JSON.parse(json) as Record<string, unknown>;
        expect(parsed.verdict).toBe('FULL_MATCH');
        expect((parsed.deployment as Record<string, unknown>).blockNumber).toBe('21000000');
    });

    it('accepts <address> <contract> and <contract> <address> in either positional order', () => {
        const addr = '0x1111111111111111111111111111111111111111';
        expect(resolvePositionalAddressAndContract(addr, 'src/Vault.sol:Vault')).toEqual({
            address: addr,
            contract: 'src/Vault.sol:Vault',
        });
        expect(resolvePositionalAddressAndContract('Vault', addr)).toEqual({
            address: addr,
            contract: 'Vault',
        });
    });
});
