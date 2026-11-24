import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parse as parseToml } from 'smol-toml';
import { getAddress, isAddress } from 'viem';
import type { BytecodeHashMode, DecodedCborMetadata, LibraryLink, RemappingEntry, ResolvedCompilerSettings, VerifyOptions } from './types.ts';

export interface FoundryProfileConfig {
    src?: string;
    libs?: string[];
    remappings?: string[];
    auto_detect_remappings?: boolean;
    solc?: string;
    solc_version?: string;
    optimizer?: boolean;
    optimizer_runs?: number;
    via_ir?: boolean;
    evm_version?: string;
    bytecode_hash?: string;
    cbor_metadata?: boolean;
}

export interface LoadedFoundryConfig {
    found: boolean;
    profileName: string;
    profile: FoundryProfileConfig;
}

function asString(v: unknown): string | undefined {
    return typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined;
}

function asBoolean(v: unknown): boolean | undefined {
    return typeof v === 'boolean' ? v : undefined;
}

function asNumber(v: unknown): number | undefined {
    return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

function asStringArray(v: unknown): string[] | undefined {
    if (!Array.isArray(v)) return undefined;
    const items = v.filter((x): x is string => typeof x === 'string' && x.trim().length > 0);
    return items.length > 0 ? items : [];
}

function extractProfile(raw: unknown): FoundryProfileConfig {
    if (!raw || typeof raw !== 'object') return {};
    const rec = raw as Record<string, unknown>;
    return {
        src: asString(rec.src),
        libs: asStringArray(rec.libs),
        remappings: asStringArray(rec.remappings),
        auto_detect_remappings: asBoolean(rec.auto_detect_remappings),
        solc: asString(rec.solc),
        solc_version: asString(rec.solc_version),
        optimizer: asBoolean(rec.optimizer),
        optimizer_runs: asNumber(rec.optimizer_runs),
        via_ir: asBoolean(rec.via_ir),
        evm_version: asString(rec.evm_version),
        bytecode_hash: asString(rec.bytecode_hash),
        cbor_metadata: asBoolean(rec.cbor_metadata),
    };
}

export function loadFoundryConfig(cwd: string, requestedProfile?: string): LoadedFoundryConfig {
    const profileName = requestedProfile ?? process.env.FOUNDRY_PROFILE ?? 'default';
    const tomlPath = join(cwd, 'foundry.toml');
    if (!existsSync(tomlPath)) {
        return { found: false, profileName, profile: {} };
    }

    const content = readFileSync(tomlPath, 'utf8');
    const parsed = parseToml(content) as Record<string, unknown>;
    const profiles = (parsed.profile ?? {}) as Record<string, unknown>;

    const defaultProfile = extractProfile(profiles.default);
    const selectedProfile = profileName !== 'default' ? extractProfile(profiles[profileName]) : {};

    // Merge default profile with selected profile (only overwriting defined keys)
    const merged: FoundryProfileConfig = { ...defaultProfile };
    for (const [key, val] of Object.entries(selectedProfile)) {
        if (val !== undefined) {
            (merged as Record<string, unknown>)[key] = val;
        }
    }

    return {
        found: true,
        profileName,
        profile: merged,
    };
}

function parseRemappingLines(content: string): string[] {
    return content
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0 && !line.startsWith('#') && line.includes('='));
}

export function loadRemappingsTxt(cwd: string): { found: boolean; remappings: string[] } {
    const remappingsPath = join(cwd, 'remappings.txt');
    if (!existsSync(remappingsPath)) {
        return { found: false, remappings: [] };
    }
    const content = readFileSync(remappingsPath, 'utf8');
    return { found: true, remappings: parseRemappingLines(content) };
}

function isDirectory(p: string): boolean {
    try {
        return statSync(p).isDirectory();
    } catch {
        return false;
    }
}

function hasDirectSolFiles(dir: string): boolean {
    try {
        const entries = readdirSync(dir);
        for (const entry of entries) {
            if (entry.endsWith('.sol')) return true;
        }
    } catch {
        // ignore
    }
    return false;
}

function hasSolFiles(dir: string): boolean {
    try {
        const entries = readdirSync(dir);
        for (const entry of entries) {
            if (entry.endsWith('.sol')) return true;
            const full = join(dir, entry);
            if (isDirectory(full) && hasSolFiles(full)) return true;
        }
    } catch {
        // ignore
    }
    return false;
}

/**
 * Auto-detects remappings from Foundry `lib/` directories and `node_modules/`,
 * matching Foundry's (`foundry-compilers`) conventions:
 * - Lifts each dependency's `remappings.txt` entries globally (rewriting relative RHS paths)
 * - Recursively scans nested `lib/<dep>/lib/` directories (top-level names take precedence)
 * - Maps `<dep>/` to `src/` if present, else `contracts/` (when not already handled by `remappings.txt`), else `<dep>/`
 */
export function autoDetectRemappings(cwd: string, libDirs: string[]): string[] {
    const detected: string[] = [];
    const seenPrefixes = new Set<string>();

    const pushUnique = (mapping: string) => {
        const eqIdx = mapping.indexOf('=');
        if (eqIdx === -1) return;
        const prefix = mapping.slice(0, eqIdx).trim();
        if (!prefix || seenPrefixes.has(prefix)) return;
        seenPrefixes.add(prefix);
        detected.push(mapping.trim());
    };

    const scanLibDir = (relLibDir: string, depth: number) => {
        if (depth > 3) return;
        const absLibDir = join(cwd, relLibDir);
        if (!isDirectory(absLibDir)) return;

        let entries: string[];
        try {
            entries = readdirSync(absLibDir).sort();
        } catch {
            return;
        }

        const nestedLibDirs: string[] = [];

        for (const entry of entries) {
            if (entry.startsWith('.')) continue;
            const depAbs = join(absLibDir, entry);
            if (!isDirectory(depAbs)) continue;

            // Handle scoped packages in node_modules (e.g. @openzeppelin/contracts)
            if (entry.startsWith('@')) {
                let scopedEntries: string[];
                try {
                    scopedEntries = readdirSync(depAbs).sort();
                } catch {
                    continue;
                }
                for (const pkg of scopedEntries) {
                    const pkgAbs = join(depAbs, pkg);
                    if (!isDirectory(pkgAbs)) continue;
                    const relTarget = `${relLibDir}/${entry}/${pkg}/`;
                    pushUnique(`${entry}/${pkg}/=${relTarget}`);
                }
                continue;
            }

            const depRel = `${relLibDir}/${entry}`;

            // 1. Lift dependency's own remappings.txt globally (matches Foundry behavior)
            const depRemappingsPath = join(depAbs, 'remappings.txt');
            let hasDepRemappings = false;
            if (existsSync(depRemappingsPath)) {
                const subLines = parseRemappingLines(readFileSync(depRemappingsPath, 'utf8'));
                hasDepRemappings = subLines.length > 0;
                for (const sub of subLines) {
                    const eqIdx = sub.indexOf('=');
                    if (eqIdx === -1) continue;
                    const lhs = sub.slice(0, eqIdx).trim();
                    const rhs = sub.slice(eqIdx + 1).trim();
                    const normalizedRhs = rhs.endsWith('/') ? rhs : `${rhs}/`;
                    const fullRhs = normalizedRhs.startsWith(`${relLibDir}/`) ? normalizedRhs : `${depRel}/${normalizedRhs.replace(/^\.\//, '')}`;
                    pushUnique(`${lhs}=${fullRhs}`);
                }
            }

            // 2. Map `<entry>/` itself:
            // Only map to `src/` when `src/` directly contains `.sol` files (matching Foundry — e.g.
            // `aave-v3-origin/src` only contains `core/` and `periphery/`, so it maps to `lib/aave-v3-origin/`).
            // Similarly, if `remappings.txt` already defines subpaths, map `<entry>/` to root unless `src/` has direct `.sol` files and no `src/`-scoped remapping.
            if (isDirectory(join(depAbs, 'src')) && hasDirectSolFiles(join(depAbs, 'src'))) {
                pushUnique(`${entry}/=${depRel}/src/`);
            } else if (!hasDepRemappings && isDirectory(join(depAbs, 'contracts')) && hasSolFiles(join(depAbs, 'contracts'))) {
                pushUnique(`${entry}/=${depRel}/contracts/`);
            } else {
                pushUnique(`${entry}/=${depRel}/`);
            }

            // 3. Queue nested lib/ subdirectories (scanned after top-level so top-level deps win)
            if (isDirectory(join(depAbs, 'lib'))) {
                nestedLibDirs.push(`${depRel}/lib`);
            }
        }

        for (const nested of nestedLibDirs) {
            scanLibDir(nested, depth + 1);
        }
    };

    for (const libDir of libDirs) {
        scanLibDir(libDir, 0);
    }

    return detected.sort();
}

export function parseLibraryFlag(spec: string): LibraryLink {
    // Expected format: path/to/File.sol:LibName:0xAddress
    const lastColon = spec.lastIndexOf(':');
    if (lastColon === -1) {
        throw new Error(`Invalid --libraries value "${spec}". Expected format: <path/to/File.sol>:<LibraryName>:<0xAddress>`);
    }
    const addrRaw = spec.slice(lastColon + 1).trim();
    const rest = spec.slice(0, lastColon);
    const prevColon = rest.lastIndexOf(':');
    if (prevColon === -1) {
        throw new Error(`Invalid --libraries value "${spec}". Expected format: <path/to/File.sol>:<LibraryName>:<0xAddress>`);
    }
    const file = rest.slice(0, prevColon).trim();
    const name = rest.slice(prevColon + 1).trim();

    if (!file || !name || !isAddress(addrRaw)) {
        throw new Error(`Invalid --libraries value "${spec}". Expected format: <path/to/File.sol>:<LibraryName>:<0xAddress>`);
    }

    return {
        file,
        name,
        address: getAddress(addrRaw),
        source: 'flag',
    };
}

function normalizeBytecodeHash(raw?: string): BytecodeHashMode | undefined {
    if (!raw) return undefined;
    const lower = raw.toLowerCase();
    if (lower === 'ipfs' || lower === 'bzzr1' || lower === 'none') {
        return lower;
    }
    return undefined;
}

export interface ResolveCompilerSettingsParams {
    cwd: string;
    options: VerifyOptions;
    onChainCbor?: DecodedCborMetadata;
    hasOnChainCode: boolean;
    pragmaSolcVersion?: string;
    foundryConfig?: LoadedFoundryConfig;
}

/**
 * Resolves all compiler settings and tracks the exact source of every setting.
 * Priority favors explicit CLI flags, then on-chain CBOR metadata (for CBOR-observable settings),
 * then local foundry.toml (only as fallback), then pragma/defaults.
 */
export function resolveCompilerSettings(params: ResolveCompilerSettingsParams): ResolvedCompilerSettings {
    const { cwd, options, onChainCbor, hasOnChainCode, pragmaSolcVersion } = params;
    const foundry = params.foundryConfig ?? loadFoundryConfig(cwd, options.profile);
    const fp = foundry.profile;

    // 1. Solc version: flag > on-chain CBOR > foundry.toml > pragma
    let solcVersion: ResolvedCompilerSettings['solcVersion'];
    const foundrySolc = fp.solc_version ?? fp.solc;
    if (options.solcVersion) {
        solcVersion = {
            value: options.solcVersion.replace(/^v/i, ''),
            source: 'flag',
        };
    } else if (onChainCbor?.solc) {
        solcVersion = {
            value: onChainCbor.solc.replace(/^v/i, ''),
            source: 'on-chain CBOR',
        };
    } else if (foundrySolc) {
        solcVersion = {
            value: foundrySolc.replace(/^v/i, ''),
            source: 'foundry.toml',
            detail: `profile.${foundry.profileName}`,
        };
    } else if (pragmaSolcVersion) {
        solcVersion = {
            value: pragmaSolcVersion.replace(/^v/i, ''),
            source: 'pragma',
        };
    } else {
        throw new Error('Could not determine solc version from --solc-version, on-chain CBOR metadata, foundry.toml, or pragma solidity. Please pass --solc-version <x.y.z>.');
    }

    // 2. Optimizer enabled: flag (or implied by --optimizer-runs) > foundry.toml > default (false)
    let optimizerEnabled: ResolvedCompilerSettings['optimizerEnabled'];
    if (options.optimizer !== undefined) {
        optimizerEnabled = { value: options.optimizer, source: 'flag' };
    } else if (options.optimizerRuns !== undefined) {
        optimizerEnabled = {
            value: true,
            source: 'flag',
            detail: 'implied by --optimizer-runs',
        };
    } else if (fp.optimizer !== undefined) {
        optimizerEnabled = {
            value: fp.optimizer,
            source: 'foundry.toml',
            detail: `profile.${foundry.profileName}`,
        };
    } else if (fp.optimizer_runs !== undefined) {
        optimizerEnabled = {
            value: true,
            source: 'foundry.toml',
            detail: `implied by optimizer_runs in profile.${foundry.profileName}`,
        };
    } else {
        optimizerEnabled = { value: false, source: 'default' };
    }

    // 3. Optimizer runs: flag > foundry.toml > default (200)
    let optimizerRuns: ResolvedCompilerSettings['optimizerRuns'];
    if (options.optimizerRuns !== undefined) {
        optimizerRuns = { value: options.optimizerRuns, source: 'flag' };
    } else if (fp.optimizer_runs !== undefined) {
        optimizerRuns = {
            value: fp.optimizer_runs,
            source: 'foundry.toml',
            detail: `profile.${foundry.profileName}`,
        };
    } else {
        optimizerRuns = { value: 200, source: 'default' };
    }

    // 4. viaIR: flag > foundry.toml > default (false)
    let viaIr: ResolvedCompilerSettings['viaIr'];
    if (options.viaIr !== undefined) {
        viaIr = { value: options.viaIr, source: 'flag' };
    } else if (fp.via_ir !== undefined) {
        viaIr = {
            value: fp.via_ir,
            source: 'foundry.toml',
            detail: `profile.${foundry.profileName}`,
        };
    } else {
        viaIr = { value: false, source: 'default' };
    }

    // 5. EVM version: flag > foundry.toml > default (solc default)
    let evmVersion: ResolvedCompilerSettings['evmVersion'];
    if (options.evmVersion !== undefined) {
        evmVersion = { value: options.evmVersion, source: 'flag' };
    } else if (fp.evm_version !== undefined) {
        evmVersion = {
            value: fp.evm_version,
            source: 'foundry.toml',
            detail: `profile.${foundry.profileName}`,
        };
    } else {
        evmVersion = { value: undefined, source: 'default', detail: 'solc default' };
    }

    // 6. CBOR metadata inclusion: flag > on-chain CBOR presence > foundry.toml > default (true)
    let cborMetadata: ResolvedCompilerSettings['cborMetadata'];
    if (options.cborMetadata !== undefined) {
        cborMetadata = { value: options.cborMetadata, source: 'flag' };
    } else if (hasOnChainCode) {
        cborMetadata = {
            value: onChainCbor !== undefined,
            source: 'on-chain CBOR',
            detail: onChainCbor ? 'CBOR auxdata present on-chain' : 'no CBOR auxdata on-chain',
        };
    } else if (fp.cbor_metadata !== undefined) {
        cborMetadata = {
            value: fp.cbor_metadata,
            source: 'foundry.toml',
            detail: `profile.${foundry.profileName}`,
        };
    } else {
        cborMetadata = { value: true, source: 'default' };
    }

    // 7. Bytecode hash mode: flag > on-chain CBOR > foundry.toml > default (ipfs)
    let bytecodeHash: ResolvedCompilerSettings['bytecodeHash'];
    const foundryHash = normalizeBytecodeHash(fp.bytecode_hash);
    if (options.bytecodeHash !== undefined) {
        bytecodeHash = { value: options.bytecodeHash, source: 'flag' };
    } else if (onChainCbor) {
        bytecodeHash = {
            value: onChainCbor.bytecodeHashMode,
            source: 'on-chain CBOR',
        };
    } else if (!cborMetadata.value) {
        bytecodeHash = {
            value: 'none',
            source: cborMetadata.source,
            detail: 'CBOR metadata disabled',
        };
    } else if (foundryHash) {
        bytecodeHash = {
            value: foundryHash,
            source: 'foundry.toml',
            detail: `profile.${foundry.profileName}`,
        };
    } else {
        bytecodeHash = { value: 'ipfs', source: 'default' };
    }

    // 8. Remappings:
    // If --remappings-file is passed, use explicit --remappings + that exact file (skipping foundry.toml/remappings.txt/auto-detect)
    // so users can reproduce an exact remappings snapshot without modifying local config files.
    // Otherwise: CLI --remappings > remappings.txt > foundry.toml > auto-detected lib/ & node_modules/ (unless --no-auto-remappings).
    const remappings: RemappingEntry[] = [];
    const seenPrefixes = new Set<string>();

    const addRemapping = (mapping: string, source: RemappingEntry['source']) => {
        const eqIdx = mapping.indexOf('=');
        if (eqIdx === -1) return;
        const prefix = mapping.slice(0, eqIdx).trim();
        let target = mapping.slice(eqIdx + 1).trim();
        if (!prefix || seenPrefixes.has(prefix)) return;
        // Match Foundry's remapping normalization: if prefix ends with `/`, ensure target also ends with `/`
        // (fixes e.g. `@layerzerolabs/lz-evm-protocol-v2/=lib/.../protocol` -> `.../protocol/`).
        if (prefix.endsWith('/') && target.length > 0 && !target.endsWith('/')) {
            target = `${target}/`;
        }
        seenPrefixes.add(prefix);
        remappings.push({ mapping: `${prefix}=${target}`, source });
    };

    for (const r of options.remappings ?? []) {
        addRemapping(r, 'flag');
    }

    let remappingsTxtUsed = false;
    let remappingsFileUsed: string | undefined;

    if (options.remappingsFile) {
        const filePath = resolve(cwd, options.remappingsFile);
        if (!existsSync(filePath)) {
            throw new Error(`Remappings file not found: ${options.remappingsFile} (resolved to ${filePath})`);
        }
        const lines = parseRemappingLines(readFileSync(filePath, 'utf8'));
        for (const r of lines) {
            addRemapping(r, 'flag');
        }
        remappingsFileUsed = options.remappingsFile;
    } else {
        const remappingsTxt = loadRemappingsTxt(cwd);
        remappingsTxtUsed = remappingsTxt.found;
        for (const r of remappingsTxt.remappings) {
            addRemapping(r, 'remappings.txt');
        }

        for (const r of fp.remappings ?? []) {
            addRemapping(r, 'foundry.toml');
        }

        if (!options.noAutoRemappings && fp.auto_detect_remappings !== false) {
            const libDirs = fp.libs && fp.libs.length > 0 ? fp.libs : ['lib', 'node_modules'];
            for (const r of autoDetectRemappings(cwd, libDirs)) {
                addRemapping(r, 'auto-detected');
            }
        }
    }

    // Sort remappings lexicographically to match Foundry's deterministic solc Standard JSON metadata
    remappings.sort((a, b) => a.mapping.localeCompare(b.mapping));

    const libraries = (options.libraries ?? []).map(parseLibraryFlag);

    return {
        solcVersion,
        optimizerEnabled,
        optimizerRuns,
        viaIr,
        evmVersion,
        bytecodeHash,
        cborMetadata,
        remappings,
        libraries,
        foundryProfile: foundry.found ? foundry.profileName : undefined,
        foundryTomlUsed: foundry.found,
        remappingsTxtUsed,
        remappingsFileUsed,
    };
}
