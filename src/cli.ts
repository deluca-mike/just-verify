import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Command } from 'commander';
import { isAddress, type Address, type Hex } from 'viem';
import { formatJsonReport, formatMarkdownReport, formatTerminalReport } from './formatter.ts';
import type { BytecodeHashMode, VerifyOptions } from './types.ts';
import { verifyContract } from './verifier.ts';

function readPackageVersion(): string {
    const pkgPath = new URL('../package.json', import.meta.url);
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: string };
    return pkg.version ?? '0.0.0';
}

function collectRepeatable(value: string, previous: string[]): string[] {
    return [...previous, value];
}

function parseBigIntOption(value: string, flagName: string): bigint {
    try {
        const cleaned = value.trim();
        const parsed = BigInt(cleaned);
        if (parsed < 0n) {
            throw new Error(`${flagName} must be non-negative`);
        }
        return parsed;
    } catch {
        throw new Error(`Invalid integer value for ${flagName}: "${value}"`);
    }
}

function parsePositiveNumberOption(value: string, flagName: string): number {
    const num = Number(value);
    if (!Number.isFinite(num) || num <= 0) {
        throw new Error(`${flagName} must be a positive number, got "${value}"`);
    }
    return num;
}

function parseNonNegativeIntOption(value: string, flagName: string): number {
    const num = Number(value);
    if (!Number.isInteger(num) || num < 0) {
        throw new Error(`${flagName} must be a non-negative integer, got "${value}"`);
    }
    return num;
}

export function resolvePositionalAddressAndContract(arg1?: string, arg2?: string, flagAddress?: string, flagContract?: string): { address: Address; contract: string } {
    if (flagAddress && flagContract) {
        if (!isAddress(flagAddress)) {
            throw new Error(`Invalid Ethereum address: "${flagAddress}"`);
        }
        return { address: flagAddress, contract: flagContract };
    }

    const positionals = [arg1, arg2].filter((x): x is string => Boolean(x));

    if (flagAddress && positionals.length === 1) {
        if (!isAddress(flagAddress)) {
            throw new Error(`Invalid Ethereum address: "${flagAddress}"`);
        }
        return { address: flagAddress, contract: positionals[0]! };
    }

    if (flagContract && positionals.length === 1) {
        if (!isAddress(positionals[0]!)) {
            throw new Error(`Invalid Ethereum address: "${positionals[0]}"`);
        }
        return { address: positionals[0]!, contract: flagContract };
    }

    if (positionals.length !== 2) {
        throw new Error('Expected <address> and <contract> arguments (e.g. `just-verify 0x... MyContract --rpc-url <url>`).');
    }

    const [first, second] = positionals as [string, string];
    const firstIsAddr = isAddress(first);
    const secondIsAddr = isAddress(second);

    if (firstIsAddr && !secondIsAddr) {
        return { address: first, contract: second };
    }
    if (!firstIsAddr && secondIsAddr) {
        return { address: second, contract: first };
    }
    if (firstIsAddr && secondIsAddr) {
        throw new Error('Both positional arguments look like Ethereum addresses; expected one address and one contract name/path.');
    }
    throw new Error(`Neither "${first}" nor "${second}" is a valid 20-byte Ethereum address (0x + 40 hex chars).`);
}

export function buildProgram(): Command {
    const program = new Command();

    program
        .name('just-verify')
        .description('Verify Ethereum smart contract bytecode locally against an archive RPC node — no block explorers or API keys required.')
        .version(readPackageVersion())
        .argument('[arg1]', 'Target contract address (0x...) or contract name/path')
        .argument('[arg2]', 'Contract name (MyToken), file:Name (src/MyToken.sol:MyToken), or address')
        .option('--address <address>', 'Target deployed contract address (alternative to positional)')
        .option('--contract <contract>', 'Target contract name or path:Name (alternative to positional)')
        .option('--rpc-url <url>', 'Archive RPC endpoint URL (defaults to ETH_RPC_URL or RPC_URL env var)')
        .option('--min-block <number>', 'Soft lower-bound block hint for deployment search (automatically expands backward if deployed earlier)')
        .option('--within-days <days>', 'Soft lookback hint in days for deployment search (automatically expands backward if deployed earlier; alias: --withinDays)')
        .option('--tx-hash <hash>', 'Deployment transaction hash (skips block search)')
        .option('--solc-version <version>', 'Solidity compiler version override (e.g. 0.8.28)')
        .option('--optimizer', 'Enable Solidity optimizer')
        .option('--no-optimizer', 'Disable Solidity optimizer')
        .option('--optimizer-runs <runs>', 'Optimizer runs count (implies --optimizer)')
        .option('--via-ir', 'Enable IR-based compilation (--via-ir)')
        .option('--no-via-ir', 'Disable IR-based compilation')
        .option('--evm-version <version>', 'Target EVM version (e.g. cancun, shanghai, paris, london)')
        .option('--bytecode-hash <mode>', 'Metadata hash mode: ipfs | bzzr1 | none')
        .option('--cbor-metadata', 'Include CBOR metadata in compiled bytecode')
        .option('--no-cbor-metadata', 'Exclude CBOR metadata from compiled bytecode')
        .option('--profile <name>', 'Foundry profile name if reading fallback settings from foundry.toml')
        .option('--remappings <mapping>', 'Solidity import remapping (repeatable, e.g. @oz/=lib/openzeppelin-contracts/)', collectRepeatable, [])
        .option('--remappings-file <path>', 'Load exact newline-delimited remappings from a file (replaces foundry.toml/remappings.txt/auto-detected remappings)')
        .option('--no-auto-remappings', 'Disable auto-detecting remappings from lib/ and node_modules/')
        .option('--libraries <spec>', 'Linked library in file.sol:LibName:0xAddress format (repeatable)', collectRepeatable, [])
        .option('--constructor-args <hexOrJson>', 'Assert on-chain constructor args match ABI-encoded 0x hex or JSON array')
        .option('--strict', 'Require FULL_MATCH (both creation and runtime bytecode + exact CBOR metadata)')
        .option('--markdown', 'Output GitHub-flavored Markdown (ideal for PR approval comments)')
        .option('--json', 'Output machine-readable JSON')
        .option('--cwd <dir>', 'Working directory containing Solidity sources (default: process.cwd())');

    return program;
}

export async function runCli(argv: string[] = process.argv): Promise<number> {
    const program = buildProgram();

    // Normalize camelCase alias --withinDays -> --within-days
    const normalizedArgv = argv.map((arg) => {
        if (arg === '--withinDays') return '--within-days';
        if (arg.startsWith('--withinDays=')) return `--within-days=${arg.slice('--withinDays='.length)}`;
        return arg;
    });

    // Distinguish explicit --optimizer / --no-optimizer / --via-ir / --no-via-ir / --cbor-metadata / --no-cbor-metadata
    // from omitted flags so Commander defaults don't override foundry.toml / on-chain CBOR detection.
    const rawArgs = normalizedArgv.slice(2);
    const hasExplicitFlag = (flag: string) => rawArgs.some((a) => a === flag || a.startsWith(`${flag}=`));

    program.parse(normalizedArgv);
    const opts = program.opts();
    const [arg1, arg2] = program.args;

    const { address, contract } = resolvePositionalAddressAndContract(arg1, arg2, opts.address as string | undefined, opts.contract as string | undefined);

    const rpcUrl = (opts.rpcUrl as string | undefined) ?? process.env.ETH_RPC_URL ?? process.env.RPC_URL;
    if (!rpcUrl) {
        throw new Error('Missing RPC URL. Pass --rpc-url <url> or set ETH_RPC_URL / RPC_URL environment variable.');
    }

    const withinDaysRaw = (opts.withinDays as string | undefined) ?? undefined;

    let bytecodeHash: BytecodeHashMode | undefined;
    if (opts.bytecodeHash !== undefined) {
        const mode = String(opts.bytecodeHash).toLowerCase();
        if (mode !== 'ipfs' && mode !== 'bzzr1' && mode !== 'none') {
            throw new Error(`Invalid --bytecode-hash "${opts.bytecodeHash}". Expected ipfs, bzzr1, or none.`);
        }
        bytecodeHash = mode;
    }

    let txHash: Hex | undefined;
    if (opts.txHash !== undefined) {
        const rawHash = String(opts.txHash).trim();
        if (!/^0x[0-9a-fA-F]{64}$/.test(rawHash)) {
            throw new Error(`Invalid --tx-hash "${rawHash}". Expected 0x followed by 64 hex characters.`);
        }
        txHash = rawHash as Hex;
    }

    const optimizer = hasExplicitFlag('--optimizer') ? true : hasExplicitFlag('--no-optimizer') ? false : undefined;

    const viaIr = hasExplicitFlag('--via-ir') ? true : hasExplicitFlag('--no-via-ir') ? false : undefined;

    const cborMetadata = hasExplicitFlag('--cbor-metadata') ? true : hasExplicitFlag('--no-cbor-metadata') ? false : undefined;

    const verifyOptions: VerifyOptions = {
        address,
        contract,
        rpcUrl,
        cwd: opts.cwd as string | undefined,
        minBlock: opts.minBlock !== undefined ? parseBigIntOption(String(opts.minBlock), '--min-block') : undefined,
        withinDays: withinDaysRaw !== undefined ? parsePositiveNumberOption(withinDaysRaw, '--within-days') : undefined,
        txHash,
        solcVersion: opts.solcVersion as string | undefined,
        optimizer,
        optimizerRuns: opts.optimizerRuns !== undefined ? parseNonNegativeIntOption(String(opts.optimizerRuns), '--optimizer-runs') : undefined,
        viaIr,
        evmVersion: opts.evmVersion as string | undefined,
        bytecodeHash,
        cborMetadata,
        profile: opts.profile as string | undefined,
        remappings: (opts.remappings as string[] | undefined) ?? [],
        remappingsFile: opts.remappingsFile as string | undefined,
        noAutoRemappings: hasExplicitFlag('--no-auto-remappings') ? true : undefined,
        libraries: (opts.libraries as string[] | undefined) ?? [],
        constructorArgs: opts.constructorArgs as string | undefined,
        strict: Boolean(opts.strict),
    };

    const result = await verifyContract(verifyOptions);

    if (opts.json) {
        process.stdout.write(formatJsonReport(result));
    } else if (opts.markdown) {
        process.stdout.write(formatMarkdownReport(result));
    } else {
        const useColor = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
        process.stdout.write(formatTerminalReport(result, useColor));
    }

    return result.passed ? 0 : 1;
}

function isDirectCliInvocation(): boolean {
    if (!process.argv[1]) return false;
    try {
        return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
    } catch {
        return false;
    }
}

if (isDirectCliInvocation()) {
    runCli().then(
        (code) => {
            process.exitCode = code;
        },
        (err: unknown) => {
            const message = err instanceof Error ? err.message : String(err);
            process.stderr.write(`Error: ${message}\n`);
            process.exitCode = 1;
        }
    );
}
