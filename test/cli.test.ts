import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { buildProgram, resolvePositionalAddressAndContract, runCli } from '../src/cli.ts';

const VALID_ADDR = '0x1111111111111111111111111111111111111111';
const VALID_ADDR_2 = '0x2222222222222222222222222222222222222222';

describe('CLI program & argument validation', () => {
    it('syncs --version dynamically from package.json', () => {
        const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
        const program = buildProgram();
        expect(program.version()).toBe(pkg.version);
    });

    it('resolves --address and --contract flags as alternatives to positionals', () => {
        expect(resolvePositionalAddressAndContract(undefined, undefined, VALID_ADDR, 'src/Vault.sol:Vault')).toEqual({
            address: VALID_ADDR,
            contract: 'src/Vault.sol:Vault',
        });
        expect(resolvePositionalAddressAndContract('Vault', undefined, VALID_ADDR, undefined)).toEqual({
            address: VALID_ADDR,
            contract: 'Vault',
        });
        expect(resolvePositionalAddressAndContract(VALID_ADDR, undefined, undefined, 'Vault')).toEqual({
            address: VALID_ADDR,
            contract: 'Vault',
        });
    });

    it('rejects invalid positional or flag combinations', () => {
        expect(() => resolvePositionalAddressAndContract(VALID_ADDR, VALID_ADDR_2)).toThrow(/Both positional arguments/);
        expect(() => resolvePositionalAddressAndContract('Vault', 'OtherVault')).toThrow(/valid 20-byte Ethereum address/);
        expect(() => resolvePositionalAddressAndContract(VALID_ADDR)).toThrow(/Expected <address> and <contract>/);
        expect(() => resolvePositionalAddressAndContract(undefined, undefined, '0xbad', 'Vault')).toThrow(/Invalid Ethereum address/);
    });

    it('validates RPC URL and CLI options cleanly', async () => {
        const prevEthRpc = process.env.ETH_RPC_URL;
        const prevRpc = process.env.RPC_URL;
        delete process.env.ETH_RPC_URL;
        delete process.env.RPC_URL;

        try {
            await expect(runCli(['node', 'just-verify', VALID_ADDR, 'Vault'])).rejects.toThrow(/Missing RPC URL/);
            await expect(runCli(['node', 'just-verify', VALID_ADDR, 'Vault', '--rpc-url', 'https://rpc.example.com', '--tx-hash', '0x1234'])).rejects.toThrow(/Invalid --tx-hash/);
            await expect(runCli(['node', 'just-verify', VALID_ADDR, 'Vault', '--rpc-url', 'https://rpc.example.com', '--bytecode-hash', 'sha256'])).rejects.toThrow(
                /Invalid --bytecode-hash/
            );
            await expect(runCli(['node', 'just-verify', VALID_ADDR, 'Vault', '--rpc-url', 'https://rpc.example.com', '--min-block', '-5'])).rejects.toThrow(
                /Invalid integer value for --min-block/
            );
        } finally {
            if (prevEthRpc !== undefined) process.env.ETH_RPC_URL = prevEthRpc;
            if (prevRpc !== undefined) process.env.RPC_URL = prevRpc;
        }
    });
});
