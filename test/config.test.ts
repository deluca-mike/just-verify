import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseLibraryFlag, resolveCompilerSettings } from '../src/config.ts';
import { resolveContractTarget } from '../src/contract.ts';
import type { DecodedCborMetadata, VerifyOptions } from '../src/types.ts';

const tempDirs: string[] = [];

function createTempProject(): string {
    const dir = mkdtempSync(join(tmpdir(), 'just-verify-cfg-'));
    tempDirs.push(dir);
    return dir;
}

afterEach(() => {
    while (tempDirs.length > 0) {
        rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
});

const BASE_OPTIONS: VerifyOptions = {
    address: '0x1111111111111111111111111111111111111111',
    contract: 'MyToken',
    rpcUrl: 'https://rpc.example.com/secret-key',
};

describe('config and provenance resolution', () => {
    it('prefers on-chain CBOR solc version over foundry.toml unless --solc-version flag is passed', () => {
        const dir = createTempProject();
        writeFileSync(
            join(dir, 'foundry.toml'),
            `
[profile.default]
solc_version = "0.8.20"
optimizer = true
optimizer_runs = 500
evm_version = "paris"
`
        );

        const onChainCbor: DecodedCborMetadata = {
            rawHex: '0xa164736f6c634300081c000b',
            cborLength: 11,
            totalSuffixBytes: 13,
            solc: '0.8.28',
            bytecodeHashMode: 'none',
            rawFields: { solc: '0x00081c' },
        };

        const resolved = resolveCompilerSettings({
            cwd: dir,
            options: BASE_OPTIONS,
            onChainCbor,
            hasOnChainCode: true,
            pragmaSolcVersion: '0.8.19',
        });

        expect(resolved.solcVersion).toEqual({ value: '0.8.28', source: 'on-chain CBOR' });
        expect(resolved.bytecodeHash).toEqual({ value: 'none', source: 'on-chain CBOR' });
        expect(resolved.optimizerEnabled.value).toBe(true);
        expect(resolved.optimizerEnabled.source).toBe('foundry.toml');
        expect(resolved.optimizerRuns.value).toBe(500);
        expect(resolved.evmVersion.value).toBe('paris');

        // Explicit CLI flags override everything
        const overridden = resolveCompilerSettings({
            cwd: dir,
            options: {
                ...BASE_OPTIONS,
                solcVersion: '0.8.24',
                optimizerRuns: 999,
                evmVersion: 'cancun',
            },
            onChainCbor,
            hasOnChainCode: true,
        });

        expect(overridden.solcVersion).toEqual({ value: '0.8.24', source: 'flag' });
        expect(overridden.optimizerRuns).toEqual({ value: 999, source: 'flag' });
        expect(overridden.optimizerEnabled.source).toBe('flag');
        expect(overridden.evmVersion).toEqual({ value: 'cancun', source: 'flag' });
    });

    it('merges remappings from flags > remappings.txt > foundry.toml > auto-detected lib/', () => {
        const dir = createTempProject();
        mkdirSync(join(dir, 'lib', 'forge-std', 'src'), { recursive: true });
        writeFileSync(join(dir, 'lib', 'forge-std', 'src', 'Test.sol'), 'contract Test {}\n');
        writeFileSync(join(dir, 'remappings.txt'), '@custom/=lib/custom/src/\n');
        writeFileSync(join(dir, 'foundry.toml'), `[profile.default]\nremappings = ["@toml/=lib/toml/"]\n`);

        const resolved = resolveCompilerSettings({
            cwd: dir,
            options: { ...BASE_OPTIONS, solcVersion: '0.8.28', remappings: ['@flag/=lib/flag/'] },
            hasOnChainCode: false,
        });

        expect(resolved.remappings).toContainEqual({
            mapping: '@flag/=lib/flag/',
            source: 'flag',
        });
        expect(resolved.remappings).toContainEqual({
            mapping: '@custom/=lib/custom/src/',
            source: 'remappings.txt',
        });
        expect(resolved.remappings).toContainEqual({
            mapping: '@toml/=lib/toml/',
            source: 'foundry.toml',
        });
        expect(resolved.remappings).toContainEqual({
            mapping: 'forge-std/=lib/forge-std/src/',
            source: 'auto-detected',
        });
    });

    it('auto-detects nested lib/ submodules and lifts dependency remappings.txt globally like Foundry', () => {
        const dir = createTempProject();
        mkdirSync(join(dir, 'lib', 'forge-std', 'src'), { recursive: true });
        writeFileSync(join(dir, 'lib', 'forge-std', 'src', 'Test.sol'), 'contract Test {}\n');
        mkdirSync(join(dir, 'lib', 'aave-v3-origin', 'src', 'core', 'contracts'), { recursive: true });
        writeFileSync(join(dir, 'lib', 'aave-v3-origin', 'src', 'core', 'contracts', 'IAToken.sol'), 'interface IAToken {}\n');
        mkdirSync(join(dir, 'lib', 'openzeppelin', 'contracts'), { recursive: true });
        mkdirSync(join(dir, 'lib', 'openzeppelin', 'lib', 'erc4626-tests'), { recursive: true });
        mkdirSync(join(dir, 'lib', 'openzeppelin', 'lib', 'forge-std', 'src'), { recursive: true });
        writeFileSync(join(dir, 'lib', 'openzeppelin', 'remappings.txt'), '@openzeppelin/contracts/=contracts/\n');

        const resolved = resolveCompilerSettings({
            cwd: dir,
            options: { ...BASE_OPTIONS, solcVersion: '0.8.34' },
            hasOnChainCode: false,
        });

        const mappings = resolved.remappings.map((r) => r.mapping);
        expect(mappings).toEqual([
            '@openzeppelin/contracts/=lib/openzeppelin/contracts/',
            'aave-v3-origin/=lib/aave-v3-origin/',
            'erc4626-tests/=lib/openzeppelin/lib/erc4626-tests/',
            'forge-std/=lib/forge-std/src/',
            'openzeppelin/=lib/openzeppelin/',
        ]);
    });

    it('supports --remappings-file (replacing local/auto remappings) and --no-auto-remappings', () => {
        const dir = createTempProject();
        mkdirSync(join(dir, 'lib', 'forge-std', 'src'), { recursive: true });
        writeFileSync(join(dir, 'foundry.toml'), `[profile.default]\nremappings = ["@toml/=lib/toml/"]\n`);
        writeFileSync(join(dir, 'exact-remappings.txt'), '# comment\n@exact/=lib/exact/\n@other/=lib/other/\n');

        const fromFile = resolveCompilerSettings({
            cwd: dir,
            options: {
                ...BASE_OPTIONS,
                solcVersion: '0.8.34',
                remappingsFile: 'exact-remappings.txt',
            },
            hasOnChainCode: false,
        });
        expect(fromFile.remappingsFileUsed).toBe('exact-remappings.txt');
        expect(fromFile.remappings.map((r) => r.mapping)).toEqual(['@exact/=lib/exact/', '@other/=lib/other/']);

        const noAuto = resolveCompilerSettings({
            cwd: dir,
            options: {
                ...BASE_OPTIONS,
                solcVersion: '0.8.34',
                noAutoRemappings: true,
                remappings: ['@pkg/=lib/pkg/protocol'],
            },
            hasOnChainCode: false,
        });
        expect(noAuto.remappings.map((r) => r.mapping)).toEqual(['@pkg/=lib/pkg/protocol/', '@toml/=lib/toml/']);
    });

    it('parses --libraries flag format and rejects malformed specs', () => {
        const parsed = parseLibraryFlag('src/MathLib.sol:MathLib:0x1111111111111111111111111111111111111111');
        expect(parsed).toEqual({
            file: 'src/MathLib.sol',
            name: 'MathLib',
            address: '0x1111111111111111111111111111111111111111',
            source: 'flag',
        });
        expect(() => parseLibraryFlag('MathLib:0x123')).toThrow(/Invalid --libraries/);
    });

    it('resolves bare contract names across ./src and ./contracts and handles path:Name', () => {
        const dir = createTempProject();
        mkdirSync(join(dir, 'contracts', 'nested'), { recursive: true });
        writeFileSync(join(dir, 'contracts', 'nested', 'Vault.sol'), 'pragma solidity ^0.8.20;\ncontract Vault {}\n');

        const byName = resolveContractTarget(dir, 'Vault');
        expect(byName.sourcePath).toBe('contracts/nested/Vault.sol');
        expect(byName.contractName).toBe('Vault');

        const byPathAndName = resolveContractTarget(dir, 'contracts/nested/Vault.sol:Vault');
        expect(byPathAndName.sourcePath).toBe('contracts/nested/Vault.sol');
        expect(byPathAndName.contractName).toBe('Vault');
    });
});
