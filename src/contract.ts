import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, extname, posix, relative, resolve, sep } from 'node:path';

export interface ResolvedContractTarget {
    /** POSIX relative path from cwd (e.g. "src/Counter.sol") */
    sourcePath: string;
    /** Absolute filesystem path */
    absolutePath: string;
    /** Contract name inside the file */
    contractName: string;
}

function toPosixPath(p: string): string {
    return p.split(sep).join('/');
}

/**
 * Strips single-line and multi-line Solidity comments while preserving string literals,
 * so regexes for contract declarations, pragmas, and imports don't match commented code.
 */
export function stripSolidityComments(source: string): string {
    let out = '';
    let i = 0;
    let inSingleQuote = false;
    let inDoubleQuote = false;

    while (i < source.length) {
        const ch = source[i]!;
        const next = source[i + 1];

        if (inSingleQuote) {
            out += ch;
            if (ch === '\\' && next !== undefined) {
                out += next;
                i += 2;
                continue;
            }
            if (ch === "'") inSingleQuote = false;
            i++;
            continue;
        }

        if (inDoubleQuote) {
            out += ch;
            if (ch === '\\' && next !== undefined) {
                out += next;
                i += 2;
                continue;
            }
            if (ch === '"') inDoubleQuote = false;
            i++;
            continue;
        }

        if (ch === '/' && next === '/') {
            i += 2;
            while (i < source.length && source[i] !== '\n') i++;
            continue;
        }

        if (ch === '/' && next === '*') {
            i += 2;
            while (i < source.length - 1 && !(source[i] === '*' && source[i + 1] === '/')) {
                if (source[i] === '\n') out += '\n';
                i++;
            }
            i += 2;
            continue;
        }

        if (ch === "'") {
            inSingleQuote = true;
            out += ch;
            i++;
            continue;
        }

        if (ch === '"') {
            inDoubleQuote = true;
            out += ch;
            i++;
            continue;
        }

        out += ch;
        i++;
    }

    return out;
}

export interface ContractDecl {
    kind: 'contract' | 'abstract contract' | 'library' | 'interface';
    name: string;
}

export function extractContractDeclarations(source: string): ContractDecl[] {
    const clean = stripSolidityComments(source);
    const regex = /\b(abstract\s+contract|contract|library|interface)\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/g;
    const results: ContractDecl[] = [];
    let match: RegExpExecArray | null;
    while ((match = regex.exec(clean)) !== null) {
        const kindRaw = match[1]!.replace(/\s+/g, ' ') as ContractDecl['kind'];
        results.push({ kind: kindRaw, name: match[2]! });
    }
    return results;
}

export function extractPragmaSolcVersion(source: string): string | undefined {
    const clean = stripSolidityComments(source);
    const pragmaRegex = /pragma\s+solidity\s+([^;]+);/g;
    const match = pragmaRegex.exec(clean);
    if (!match) return undefined;
    const expr = match[1]!.trim();

    // Prefer exact version like "=0.8.28" or "0.8.28"
    const exact = expr.match(/^=?\s*(\d+\.\d+\.\d+)$/);
    if (exact) return exact[1]!;

    // Otherwise extract the first semver mentioned (e.g. "^0.8.20" -> "0.8.20")
    const firstVer = expr.match(/(\d+\.\d+\.\d+)/);
    return firstVer ? firstVer[1]! : undefined;
}

function walkSolFiles(dir: string, acc: string[] = []): string[] {
    let entries: string[];
    try {
        entries = readdirSync(dir);
    } catch {
        return acc;
    }

    for (const entry of entries) {
        if (entry.startsWith('.') || entry === 'node_modules' || entry === 'out' || entry === 'cache') {
            continue;
        }
        const full = resolve(dir, entry);
        let stat;
        try {
            stat = statSync(full);
        } catch {
            continue;
        }
        if (stat.isDirectory()) {
            walkSolFiles(full, acc);
        } else if (stat.isFile() && entry.endsWith('.sol')) {
            acc.push(full);
        }
    }
    return acc;
}

/**
 * Resolves a user contract specifier:
 * - "relative/path/to/File.sol:ContractName"
 * - "relative/path/to/File.sol" (infers contract matching filename or sole deployable contract)
 * - "ContractName" (searches ./src, ./contracts, and foundry.toml's src dir)
 */
export function resolveContractTarget(cwd: string, spec: string, foundrySrcDir?: string): ResolvedContractTarget {
    const trimmed = spec.trim();

    // Case 1: path:ContractName
    const colonIdx = trimmed.lastIndexOf(':');
    if (colonIdx !== -1 && trimmed.slice(0, colonIdx).endsWith('.sol')) {
        const filePart = trimmed.slice(0, colonIdx);
        const contractName = trimmed.slice(colonIdx + 1).trim();
        if (!contractName) {
            throw new Error(`Missing contract name after ":" in "${spec}".`);
        }
        const absPath = resolve(cwd, filePart);
        if (!existsSync(absPath)) {
            throw new Error(`Contract source file not found: ${filePart} (resolved to ${absPath})`);
        }
        const content = readFileSync(absPath, 'utf8');
        const decls = extractContractDeclarations(content);
        if (!decls.some((d) => d.name === contractName)) {
            const available = decls.map((d) => d.name).join(', ') || '(none)';
            throw new Error(`Contract "${contractName}" not found in ${filePart}. Declared contracts: ${available}`);
        }
        return {
            sourcePath: toPosixPath(relative(cwd, absPath)),
            absolutePath: absPath,
            contractName,
        };
    }

    // Case 2: direct .sol file path
    if (trimmed.endsWith('.sol') || trimmed.includes('/') || trimmed.includes('\\')) {
        const absPath = resolve(cwd, trimmed);
        if (!existsSync(absPath)) {
            throw new Error(`Contract source file not found: ${trimmed} (resolved to ${absPath})`);
        }
        const content = readFileSync(absPath, 'utf8');
        const decls = extractContractDeclarations(content);
        const deployable = decls.filter((d) => d.kind === 'contract' || d.kind === 'library');
        const stem = basename(absPath, extname(absPath));
        const stemMatch = deployable.find((d) => d.name === stem);
        if (stemMatch) {
            return {
                sourcePath: toPosixPath(relative(cwd, absPath)),
                absolutePath: absPath,
                contractName: stemMatch.name,
            };
        }
        if (deployable.length === 1) {
            return {
                sourcePath: toPosixPath(relative(cwd, absPath)),
                absolutePath: absPath,
                contractName: deployable[0]!.name,
            };
        }
        const list = decls.map((d) => `${toPosixPath(relative(cwd, absPath))}:${d.name}`).join('\n  ');
        throw new Error(`Multiple or no deployable contracts in ${trimmed}. Please specify path:ContractName:\n  ${list || '(none found)'}`);
    }

    // Case 3: bare ContractName -> search foundry src dir, ./src, ./contracts
    const searchDirs = Array.from(
        new Set(
            [foundrySrcDir, 'src', 'contracts']
                .filter((d): d is string => Boolean(d))
                .map((d) => resolve(cwd, d))
                .filter((d) => existsSync(d))
        )
    );

    if (searchDirs.length === 0) {
        throw new Error(`Could not find ./src or ./contracts directory to search for "${trimmed}". Pass a relative path like path/to/File.sol:${trimmed}.`);
    }

    const matches: ResolvedContractTarget[] = [];
    const seenFiles = new Set<string>();

    for (const dir of searchDirs) {
        for (const fileAbs of walkSolFiles(dir)) {
            if (seenFiles.has(fileAbs)) continue;
            seenFiles.add(fileAbs);
            const content = readFileSync(fileAbs, 'utf8');
            const decls = extractContractDeclarations(content);
            if (decls.some((d) => d.name === trimmed && d.kind !== 'interface')) {
                matches.push({
                    sourcePath: toPosixPath(relative(cwd, fileAbs)),
                    absolutePath: fileAbs,
                    contractName: trimmed,
                });
            }
        }
    }

    if (matches.length === 0) {
        const dirsDisplay = searchDirs.map((d) => toPosixPath(relative(cwd, d)) || '.').join(', ');
        throw new Error(`Contract "${trimmed}" was not found in [${dirsDisplay}]. Try passing relative/path/to/File.sol:${trimmed}.`);
    }

    if (matches.length > 1) {
        const candidates = matches.map((m) => `  ${m.sourcePath}:${m.contractName}`).join('\n');
        throw new Error(`Multiple contracts named "${trimmed}" found. Specify one explicitly:\n${candidates}`);
    }

    return matches[0]!;
}

export function extractImportPaths(source: string): string[] {
    const clean = stripSolidityComments(source);
    const imports: string[] = [];
    // Matches:
    //   import "path";
    //   import "path" as Alias;
    //   import * as Alias from "path";
    //   import { A, B as C } from "path";
    const regex = /\bimport\s+(?:(?:\*\s+as\s+[A-Za-z_$][A-Za-z0-9_$]*|\{[^}]*\})\s+from\s+)?["']([^"']+)["']/g;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(clean)) !== null) {
        imports.push(match[1]!);
    }
    return imports;
}

interface ParsedRemapping {
    context: string;
    prefix: string;
    target: string;
}

function parseRemapping(raw: string): ParsedRemapping | undefined {
    const eqIdx = raw.indexOf('=');
    if (eqIdx === -1) return undefined;
    const lhs = raw.slice(0, eqIdx);
    const target = raw.slice(eqIdx + 1);
    const colonIdx = lhs.indexOf(':');
    if (colonIdx !== -1) {
        return {
            context: lhs.slice(0, colonIdx),
            prefix: lhs.slice(colonIdx + 1),
            target,
        };
    }
    return { context: '', prefix: lhs, target };
}

function findMatchingRemapping(importPath: string, fromSourcePath: string, remappings: ParsedRemapping[]): ParsedRemapping | undefined {
    // Longest matching context, then longest matching prefix (Solidity/Foundry spec)
    let best: ParsedRemapping | undefined;
    for (const r of remappings) {
        if (r.context && !fromSourcePath.startsWith(r.context)) continue;
        if (!importPath.startsWith(r.prefix)) continue;
        if (!best || r.context.length > best.context.length || (r.context.length === best.context.length && r.prefix.length > best.prefix.length)) {
            best = r;
        }
    }
    return best;
}

/**
 * Transitively collects all Solidity source files imported by `entrySourcePath`.
 * Keys in the returned map are normalized POSIX paths relative to `cwd`, matching Foundry's Standard JSON layout.
 * Also returns the (possibly adjusted) remapping list so `solc` uses the exact same mappings if an
 * auto-detected `/src/` remapping collided with an import like `pkg/src/Foo.sol`.
 */
export function collectSoliditySources(cwd: string, entrySourcePath: string, remappingStrings: string[]): { sources: Record<string, { content: string }>; remappings: string[] } {
    const parsedRemappings = remappingStrings
        .map((raw, index) => ({ parsed: parseRemapping(raw), raw, index }))
        .filter((r): r is { parsed: ParsedRemapping; raw: string; index: number } => r.parsed !== undefined);

    const effectiveStrings = [...remappingStrings];
    const sources: Record<string, { content: string }> = {};
    const queue: string[] = [posix.normalize(entrySourcePath)];

    while (queue.length > 0) {
        const currentKey = queue.shift()!;
        if (sources[currentKey]) continue;

        const absPath = resolve(cwd, currentKey);
        if (!existsSync(absPath)) {
            throw new Error(`Imported Solidity file not found: "${currentKey}" (resolved to ${absPath}). Check remappings.txt or pass --remappings.`);
        }

        const content = readFileSync(absPath, 'utf8');
        sources[currentKey] = { content };

        const imports = extractImportPaths(content);
        for (const rawImport of imports) {
            let resolvedKey: string;
            if (rawImport.startsWith('./') || rawImport.startsWith('../')) {
                resolvedKey = posix.normalize(posix.join(posix.dirname(currentKey), rawImport));
            } else {
                const matched = findMatchingRemapping(
                    rawImport,
                    currentKey,
                    parsedRemappings.map((p) => p.parsed)
                );
                const remapped = matched ? `${matched.target}${rawImport.slice(matched.prefix.length)}` : rawImport;
                resolvedKey = posix.normalize(remapped);

                // If a remapping ending in `/src/` or `/contracts/` produced a doubled segment
                // (e.g. `lib/foo/src/src/Bar.sol`) and stripping the trailing subdir resolves to a real file,
                // adjust the remapping target to the package root so both file collection and `solc` agree.
                if (!existsSync(resolve(cwd, resolvedKey)) && matched) {
                    const suffixMatch = matched.target.match(/^(.*\/)(src|contracts)\/$/);
                    const rest = rawImport.slice(matched.prefix.length);
                    if (suffixMatch && rest.startsWith(`${suffixMatch[2]}/`)) {
                        const rootTarget = suffixMatch[1]!;
                        const rootCandidate = posix.normalize(`${rootTarget}${rest}`);
                        if (existsSync(resolve(cwd, rootCandidate))) {
                            matched.target = rootTarget;
                            const entry = parsedRemappings.find((p) => p.parsed === matched);
                            if (entry) {
                                const ctx = matched.context ? `${matched.context}:` : '';
                                effectiveStrings[entry.index] = `${ctx}${matched.prefix}=${rootTarget}`;
                            }
                            resolvedKey = rootCandidate;
                        }
                    }
                }

                // Fallback: if still not found directly, check node_modules/<rawImport>
                if (!existsSync(resolve(cwd, resolvedKey))) {
                    const nmCandidate = posix.normalize(`node_modules/${rawImport}`);
                    if (existsSync(resolve(cwd, nmCandidate))) {
                        resolvedKey = nmCandidate;
                    } else {
                        // Also check relative to importing file's directory as a last resort
                        const relCandidate = posix.normalize(posix.join(dirname(currentKey), rawImport));
                        if (existsSync(resolve(cwd, relCandidate))) {
                            resolvedKey = relCandidate;
                        }
                    }
                }
            }

            if (!sources[resolvedKey]) {
                queue.push(resolvedKey);
            }
        }
    }

    return { sources, remappings: effectiveStrings };
}
