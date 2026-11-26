import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { arch, homedir, platform } from 'node:os';
import { join } from 'node:path';
import type { Abi, Hex } from 'viem';
import { normalizeHex } from './bytecode.ts';
import { collectSoliditySources } from './contract.ts';
import type { CompiledContractOutput, CompiledLibraryArtifact, ImmutableReferences, LinkReferences, ResolvedCompilerSettings } from './types.ts';

interface SolcListJson {
    builds: Array<{
        path: string;
        version: string;
        build: string;
        longVersion: string;
        sha256?: string;
    }>;
    releases: Record<string, string>;
}

function getSolcPlatformKey(): string {
    const p = platform();
    const a = arch();
    if (p === 'darwin' && (a === 'x64' || a === 'arm64')) {
        return 'macosx-amd64';
    }
    if (p === 'linux' && a === 'x64') {
        return 'linux-amd64';
    }
    if (p === 'win32' && a === 'x64') {
        return 'windows-amd64';
    }
    throw new Error(`Automatic solc binary download is not supported on ${p}/${a}. Install the matching solc version on PATH or via svm (~/.svm).`);
}

function getCandidateCachePaths(version: string): string[] {
    const home = homedir();
    const exe = platform() === 'win32' ? '.exe' : '';
    const binName = `solc-${version}${exe}`;
    return [
        // just-verify cache
        join(home, '.cache', 'just-verify', 'solc', version, binName),
        // Foundry svm caches (macOS + Linux variants)
        join(home, '.svm', version, binName),
        join(home, 'Library', 'Application Support', 'svm', version, binName),
        join(home, '.local', 'share', 'svm', version, binName),
        join(home, '.solcx', binName),
    ];
}

async function execCapture(cmd: string, args: string[], stdinData?: string): Promise<{ code: number; stdout: string; stderr: string }> {
    return new Promise((resolvePromise, rejectPromise) => {
        const child = spawn(cmd, args, {
            stdio: ['pipe', 'pipe', 'pipe'],
        });
        const stdoutChunks: Buffer[] = [];
        const stderrChunks: Buffer[] = [];

        child.stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk));
        child.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk));
        child.on('error', rejectPromise);
        child.on('close', (code) => {
            resolvePromise({
                code: code ?? 1,
                stdout: Buffer.concat(stdoutChunks).toString('utf8'),
                stderr: Buffer.concat(stderrChunks).toString('utf8'),
            });
        });

        if (stdinData !== undefined) {
            child.stdin.write(stdinData);
        }
        child.stdin.end();
    });
}

async function checkSystemSolc(targetVersion: string): Promise<string | undefined> {
    try {
        const res = await execCapture('solc', ['--version']);
        if (res.code !== 0) return undefined;
        const match = res.stdout.match(/Version:\s*(\d+\.\d+\.\d+)/);
        if (match && match[1] === targetVersion) {
            return 'solc';
        }
    } catch {
        // system solc not available
    }
    return undefined;
}

/**
 * Locates a cached native solc binary (svm or just-verify cache or PATH),
 * or downloads and SHA-256 verifies it from binaries.soliditylang.org.
 */
export async function ensureSolcBinary(version: string): Promise<string> {
    const cleanVersion = version.replace(/^v/i, '');

    for (const candidate of getCandidateCachePaths(cleanVersion)) {
        if (existsSync(candidate)) {
            return candidate;
        }
    }

    const sysSolc = await checkSystemSolc(cleanVersion);
    if (sysSolc) return sysSolc;

    const platformKey = getSolcPlatformKey();
    const baseUrl = `https://binaries.soliditylang.org/${platformKey}`;
    const listRes = await fetch(`${baseUrl}/list.json`);
    if (!listRes.ok) {
        throw new Error(`Failed to fetch solc release list from ${baseUrl}/list.json (HTTP ${listRes.status})`);
    }
    const listJson = (await listRes.json()) as SolcListJson;
    const filename = listJson.releases[cleanVersion];
    if (!filename) {
        throw new Error(`Solc version ${cleanVersion} is not available in ${baseUrl}/list.json`);
    }
    if (filename.toLowerCase().endsWith('.zip')) {
        throw new Error(
            `Solc ${cleanVersion} on ${platformKey} is distributed as a .zip archive (${filename}), which automatic download does not extract. Install solc ${cleanVersion} via svm (~/.svm) or on PATH.`
        );
    }

    const buildEntry = listJson.builds.find((b) => b.path === filename);
    const binRes = await fetch(`${baseUrl}/${filename}`);
    if (!binRes.ok) {
        throw new Error(`Failed to download solc ${cleanVersion} from ${baseUrl}/${filename} (HTTP ${binRes.status})`);
    }
    const binBuffer = Buffer.from(await binRes.arrayBuffer());

    if (buildEntry?.sha256) {
        const expectedHash = buildEntry.sha256.replace(/^0x/i, '').toLowerCase();
        const actualHash = createHash('sha256').update(binBuffer).digest('hex').toLowerCase();
        if (actualHash !== expectedHash) {
            throw new Error(`SHA-256 checksum mismatch for solc ${cleanVersion}: expected ${expectedHash}, got ${actualHash}`);
        }
    }

    const cacheDir = join(homedir(), '.cache', 'just-verify', 'solc', cleanVersion);
    mkdirSync(cacheDir, { recursive: true });
    const exe = platform() === 'win32' ? '.exe' : '';
    const targetPath = join(cacheDir, `solc-${cleanVersion}${exe}`);
    const tempPath = `${targetPath}.tmp-${process.pid}`;

    writeFileSync(tempPath, binBuffer);
    if (platform() !== 'win32') {
        chmodSync(tempPath, 0o755);
    }
    renameSync(tempPath, targetPath);

    return targetPath;
}

function buildLibrariesSetting(libraries: ResolvedCompilerSettings['libraries']): Record<string, Record<string, string>> | undefined {
    if (libraries.length === 0) return undefined;
    const result: Record<string, Record<string, string>> = {};
    for (const lib of libraries) {
        if (!result[lib.file]) result[lib.file] = {};
        result[lib.file]![lib.name] = lib.address;
    }
    return result;
}

export interface CompileContractParams {
    cwd: string;
    sourcePath: string;
    contractName: string;
    settings: ResolvedCompilerSettings;
}

export async function compileContract(params: CompileContractParams): Promise<CompiledContractOutput> {
    const { cwd, sourcePath, contractName, settings } = params;
    const initialRemappings = settings.remappings.map((r) => r.mapping);
    const { sources, remappings: remappingStrings } = collectSoliditySources(cwd, sourcePath, initialRemappings);

    const solcBinaryPath = await ensureSolcBinary(settings.solcVersion.value);

    const metadataSetting: Record<string, unknown> = {
        bytecodeHash: settings.bytecodeHash.value,
    };
    // Only include appendCBOR when explicitly false (true is solc's default, and Foundry omits it)
    if (!settings.cborMetadata.value) {
        metadataSetting.appendCBOR = false;
    }

    const solcSettings: Record<string, unknown> = {
        optimizer: {
            enabled: settings.optimizerEnabled.value,
            runs: settings.optimizerRuns.value,
        },
        metadata: metadataSetting,
        outputSelection: {
            '*': {
                '': ['ast'],
                '*': [
                    'abi',
                    'metadata',
                    'evm.bytecode.object',
                    'evm.bytecode.linkReferences',
                    'evm.deployedBytecode.object',
                    'evm.deployedBytecode.immutableReferences',
                    'evm.deployedBytecode.linkReferences',
                ],
            },
        },
    };

    if (remappingStrings.length > 0) {
        solcSettings.remappings = remappingStrings;
    }
    if (settings.viaIr.value) {
        solcSettings.viaIR = true;
    }
    if (settings.evmVersion.value) {
        solcSettings.evmVersion = settings.evmVersion.value;
    }
    const libsSetting = buildLibrariesSetting(settings.libraries);
    if (libsSetting) {
        solcSettings.libraries = libsSetting;
    }

    // Note: `appendCBOR` was added in solc 0.8.21; omit it for older versions unless explicitly false
    const [majorStr, minorStr, patchStr] = settings.solcVersion.value.split('.');
    const major = Number(majorStr ?? 0);
    const minor = Number(minorStr ?? 0);
    const patch = Number(patchStr ?? 0);
    const supportsAppendCbor = major > 0 || minor > 8 || (minor === 8 && patch >= 21);
    if (!supportsAppendCbor) {
        const meta = solcSettings.metadata as Record<string, unknown>;
        delete meta.appendCBOR;
    }
    // `bytecodeHash` was added in solc 0.6.0
    const supportsBytecodeHash = major > 0 || minor >= 6;
    if (!supportsBytecodeHash) {
        delete solcSettings.metadata;
    }

    const standardJsonInput = {
        language: 'Solidity',
        sources,
        settings: solcSettings,
    };

    const result = await execCapture(solcBinaryPath, ['--standard-json'], JSON.stringify(standardJsonInput));

    if (!result.stdout.trim()) {
        throw new Error(`solc exited with code ${result.code} and produced no JSON output.\nstderr: ${result.stderr}`);
    }

    interface SolcStandardOutput {
        errors?: Array<{
            severity: string;
            formattedMessage?: string;
            message?: string;
        }>;
        sources?: Record<string, { ast?: unknown }>;
        contracts?: Record<
            string,
            Record<
                string,
                {
                    abi?: Abi;
                    metadata?: string;
                    evm?: {
                        bytecode?: {
                            object?: string;
                            linkReferences?: LinkReferences;
                        };
                        deployedBytecode?: {
                            object?: string;
                            immutableReferences?: ImmutableReferences;
                            linkReferences?: LinkReferences;
                        };
                    };
                }
            >
        >;
    }

    const parsed = JSON.parse(result.stdout) as SolcStandardOutput;
    const fatalErrors = (parsed.errors ?? []).filter((e) => e.severity === 'error');
    if (fatalErrors.length > 0) {
        const messages = fatalErrors.map((e) => e.formattedMessage ?? e.message ?? 'Unknown compiler error').join('\n');
        throw new Error(`Solc compilation failed:\n${messages}`);
    }

    const fileContracts = parsed.contracts?.[sourcePath];
    const contractOutput = fileContracts?.[contractName];
    if (!contractOutput) {
        const available = fileContracts ? Object.keys(fileContracts).join(', ') : '(none)';
        throw new Error(`Compiled output did not contain ${sourcePath}:${contractName}. Available in file: ${available}`);
    }

    const rawCreation = contractOutput.evm?.bytecode?.object ?? '';
    const rawDeployed = contractOutput.evm?.deployedBytecode?.object ?? '';
    if (!rawCreation && !rawDeployed) {
        throw new Error(`Contract ${sourcePath}:${contractName} produced empty bytecode (is it abstract or an interface?).`);
    }

    const asts: Record<string, unknown> = {};
    for (const [file, data] of Object.entries(parsed.sources ?? {})) {
        if (data.ast) asts[file] = data.ast;
    }

    const allContracts: Record<string, Record<string, CompiledLibraryArtifact>> = {};
    for (const [file, contractsInFile] of Object.entries(parsed.contracts ?? {})) {
        const fileMap: Record<string, CompiledLibraryArtifact> = {};
        for (const [name, cOut] of Object.entries(contractsInFile)) {
            const depObj = cOut.evm?.deployedBytecode?.object;
            if (depObj) {
                fileMap[name] = {
                    deployedBytecode: normalizeHex(depObj) as Hex,
                    immutableReferences: cOut.evm?.deployedBytecode?.immutableReferences ?? {},
                    deployedLinkReferences: cOut.evm?.deployedBytecode?.linkReferences ?? {},
                };
            }
        }
        if (Object.keys(fileMap).length > 0) {
            allContracts[file] = fileMap;
        }
    }

    return {
        sourcePath,
        contractName,
        abi: contractOutput.abi ?? [],
        creationBytecode: normalizeHex(rawCreation) as Hex,
        deployedBytecode: normalizeHex(rawDeployed) as Hex,
        immutableReferences: contractOutput.evm?.deployedBytecode?.immutableReferences ?? {},
        creationLinkReferences: contractOutput.evm?.bytecode?.linkReferences ?? {},
        deployedLinkReferences: contractOutput.evm?.deployedBytecode?.linkReferences ?? {},
        allContracts,
        effectiveRemappings: remappingStrings,
        metadataRaw: contractOutput.metadata,
        asts,
        solcBinaryPath,
    };
}
