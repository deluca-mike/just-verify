import { styleText } from 'node:util';
import type { BytecodeCheckResult, DecodedCborMetadata, TrackedSetting, VerificationResult, VerificationVerdict, VerifiedLinkedLibrary } from './types.ts';

function formatSource<T>(setting: TrackedSetting<T>): string {
    return setting.detail ? `${setting.source} (${setting.detail})` : setting.source;
}

function formatUtcTimestamp(ts?: bigint): string {
    if (ts === undefined) return 'unknown';
    return new Date(Number(ts) * 1000).toISOString().replace('.000Z', 'Z');
}

function verdictLabel(verdict: VerificationVerdict): string {
    switch (verdict) {
        case 'FULL_MATCH':
            return 'FULL MATCH';
        case 'PARTIAL_MATCH':
            return 'PARTIAL MATCH (Executable Bytecode Verified)';
        case 'RUNTIME_ONLY_FULL_MATCH':
            return 'RUNTIME-ONLY FULL MATCH';
        case 'RUNTIME_ONLY_PARTIAL_MATCH':
            return 'RUNTIME-ONLY PARTIAL MATCH';
        case 'MISMATCH':
            return 'MISMATCH';
    }
}

function verdictIcon(verdict: VerificationVerdict, passed: boolean): string {
    if (!passed || verdict === 'MISMATCH') return '❌';
    if (verdict === 'FULL_MATCH' || verdict === 'PARTIAL_MATCH') return '✅';
    return '⚠️';
}

function formatCborSummary(cbor?: DecodedCborMetadata): string {
    if (!cbor) return 'none';
    const parts: string[] = [];
    if (cbor.solc) parts.push(`solc=${cbor.solc}`);
    if (cbor.ipfs) parts.push(`ipfs=${cbor.ipfs}`);
    else if (cbor.bzzr1) parts.push(`bzzr1=${cbor.bzzr1}`);
    else if (cbor.bzzr0) parts.push(`bzzr0=${cbor.bzzr0}`);
    else parts.push('hash=none');
    if (cbor.experimental) parts.push('experimental=true');
    return parts.join(', ');
}

function formatCheckStatus(check: BytecodeCheckResult): string {
    switch (check.matchType) {
        case 'full':
            return 'FULL MATCH (executable opcodes + CBOR metadata)';
        case 'partial':
            return 'PARTIAL MATCH (100% executable opcodes match; non-executing CBOR metadata differs)';
        case 'unavailable':
            return 'NOT VERIFIED (unavailable)';
        case 'mismatch':
            return 'MISMATCH';
    }
}

function formatGitLine(git: VerificationResult['git']): string {
    if (!git.isGitRepo) return 'not a git repository';
    const branch = git.branch ? ` (${git.branch})` : '';
    const state = git.dirty ? `DIRTY — ${git.dirtyFilesCount} uncommitted change(s)${git.targetFileDirty ? ', target file modified!' : ''}` : 'clean';
    return `${git.commit ?? git.shortCommit ?? 'unknown'}${branch} [${state}]`;
}

function compilerRows(result: VerificationResult): Array<[string, string, string]> {
    const c = result.compiler;
    const rows: Array<[string, string, string]> = [
        ['solc version', c.solcVersion.value, formatSource(c.solcVersion)],
        ['optimizer', String(c.optimizerEnabled.value), formatSource(c.optimizerEnabled)],
        ['optimizer runs', String(c.optimizerRuns.value), formatSource(c.optimizerRuns)],
        ['via-ir', String(c.viaIr.value), formatSource(c.viaIr)],
        ['evm version', c.evmVersion.value ?? 'solc default', formatSource(c.evmVersion)],
        ['cbor metadata', String(c.cborMetadata.value), formatSource(c.cborMetadata)],
        ['bytecode hash', c.bytecodeHash.value, formatSource(c.bytecodeHash)],
    ];
    if (c.foundryTomlUsed) {
        rows.push(['foundry.toml', `loaded (profile.${c.foundryProfile ?? 'default'})`, 'foundry.toml']);
    }
    if (c.remappings.length > 0) {
        const sources = c.remappingsFileUsed ? `flag (--remappings-file ${c.remappingsFileUsed})` : Array.from(new Set(c.remappings.map((r) => r.source))).join(', ');
        rows.push(['remappings', `${c.remappings.length} active`, sources]);
    }
    if (c.libraries.length > 0) {
        const libSources = Array.from(new Set(c.libraries.map((l) => l.source ?? 'flag'))).join(', ');
        rows.push(['linked libraries', `${c.libraries.length} active`, libSources]);
    }
    return rows;
}

function formatFactorySuffix(deployment: VerificationResult['deployment']): string {
    if (!deployment.factoryName) return '';
    return ` (${deployment.factoryName}${deployment.factoryBytecodeVerified ? ' — bytecode verified' : ''})`;
}

function shouldShowCborComparison(result: VerificationResult): boolean {
    return result.unlinkedLibraries.length === 0 && (!result.runtime.metadataMatches || (result.creation.verified && !result.creation.metadataMatches));
}

function getMismatchSections(result: VerificationResult): Array<{ kind: 'Creation' | 'Runtime'; check: BytecodeCheckResult }> {
    const sections: Array<{ kind: 'Creation' | 'Runtime'; check: BytecodeCheckResult }> = [];
    if (result.creation.mismatch) sections.push({ kind: 'Creation', check: result.creation });
    if (result.runtime.mismatch) sections.push({ kind: 'Runtime', check: result.runtime });
    return sections;
}

function describeLinkedLibraryStatus(matchType: VerifiedLinkedLibrary['matchType']): {
    markdown: string;
    terminalText: string;
    terminalColor: 'green' | 'yellow' | 'red';
} {
    switch (matchType) {
        case 'full':
            return { markdown: '✅ FULL MATCH', terminalText: 'FULL MATCH', terminalColor: 'green' };
        case 'partial':
            return { markdown: '✅ PARTIAL MATCH (opcodes verified)', terminalText: 'PARTIAL MATCH', terminalColor: 'green' };
        case 'unavailable':
            return { markdown: '⚠️ NOT VERIFIED', terminalText: 'NOT VERIFIED', terminalColor: 'yellow' };
        case 'mismatch':
            return { markdown: '❌ MISMATCH', terminalText: 'MISMATCH', terminalColor: 'red' };
    }
}

/**
 * Formats a verification report as clean GitHub-flavored Markdown suitable for pasting
 * directly into GitHub PR approval comments. Never includes the RPC URL.
 */
export function formatMarkdownReport(result: VerificationResult): string {
    const lines: string[] = [];
    const icon = verdictIcon(result.verdict, result.passed);
    const label = verdictLabel(result.verdict);
    const strictSuffix = result.strict ? ' (strict mode)' : '';
    const statusTag = result.passed ? 'VERIFIED' : 'FAILED';

    lines.push(`### ${icon} Bytecode Verification: ${label} — ${statusTag}${strictSuffix}`);
    lines.push('');

    // Target & Deployment summary table
    const chainDisplay = result.chainName ? `${result.chainName} (chainId \`${result.chainId}\`)` : `chainId \`${result.chainId}\``;

    lines.push('| Field | Value |');
    lines.push('| --- | --- |');
    lines.push(`| **Address** | \`${result.address}\` |`);
    lines.push(`| **Chain** | ${chainDisplay} |`);
    lines.push(`| **Contract** | \`${result.contract.sourcePath}:${result.contract.contractName}\` |`);
    if (result.deployment.blockNumber !== undefined) {
        const ts = formatUtcTimestamp(result.deployment.blockTimestamp);
        lines.push(`| **Deploy Block** | \`${result.deployment.blockNumber}\` (${ts}) |`);
    }
    if (result.deployment.txHash) {
        lines.push(`| **Deploy Tx** | \`${result.deployment.txHash}\` (${result.deployment.method}) |`);
    }
    if (result.deployment.deployer) {
        lines.push(`| **Deployer** | \`${result.deployment.deployer}\` |`);
    }
    if (result.deployment.factory) {
        lines.push(`| **Deploy Factory** | \`${result.deployment.factory}\`${formatFactorySuffix(result.deployment)} |`);
    }
    if (result.deployment.salt) {
        lines.push(`| **CREATE2 Salt** | \`${result.deployment.salt}\` |`);
    }
    lines.push(`| **Creation Bytecode** | ${formatCheckStatus(result.creation)} |`);
    lines.push(`| **Runtime Bytecode** | ${formatCheckStatus(result.runtime)} |`);
    lines.push(`| **Local Git** | \`${formatGitLine(result.git)}\` |`);
    lines.push(`| **Verified At** | ${result.verifiedAtIso} |`);
    lines.push('');

    // Explicit Verified vs Not Verified breakdown
    lines.push('#### Verification Coverage');
    if (result.verifiedItems.length > 0) {
        for (const item of result.verifiedItems) {
            lines.push(`- [x] ${item}`);
        }
    } else {
        lines.push('- _No bytecode checks passed._');
    }
    if (result.unverifiedItems.length > 0) {
        for (const item of result.unverifiedItems) {
            lines.push(`- [ ] **Not verified:** ${item}`);
        }
    }
    lines.push('');

    // Warnings
    if (result.warnings.length > 0) {
        lines.push('#### Warnings');
        for (const w of result.warnings) {
            lines.push(`- ⚠️ ${w}`);
        }
        lines.push('');
    }

    // Compiler settings & provenance
    lines.push('#### Compiler Settings & Provenance');
    lines.push('| Setting | Value | Source |');
    lines.push('| --- | --- | --- |');
    for (const [setting, val, src] of compilerRows(result)) {
        lines.push(`| ${setting} | \`${val}\` | ${src} |`);
    }
    lines.push('');

    // CBOR metadata comparison when partial or mismatch
    if (shouldShowCborComparison(result)) {
        lines.push('#### CBOR Metadata Comparison');
        if (result.verdict === 'PARTIAL_MATCH') {
            lines.push(
                '> 100% of executable creation and runtime opcodes match on-chain. Only non-executing CBOR metadata hash(es) differ (e.g. from unused remappings, file paths, or comments).'
            );
        }
        lines.push(`- **Local CBOR:** \`${formatCborSummary(result.runtime.localCbor)}\``);
        lines.push(`- **On-chain CBOR:** \`${formatCborSummary(result.runtime.onChainCbor)}\``);
        lines.push('');
    }

    // Constructor Arguments
    if (result.constructorArgs.available) {
        lines.push('#### Constructor Arguments');
        if (result.constructorArgs.decoded && result.constructorArgs.decoded.length > 0) {
            lines.push('| Parameter | Type | Value |');
            lines.push('| --- | --- | --- |');
            for (const arg of result.constructorArgs.decoded) {
                lines.push(`| \`${arg.name}\` | \`${arg.type}\` | \`${arg.formatted}\` |`);
            }
        } else if (!result.constructorArgs.decodeWarning) {
            lines.push('_None (0-argument constructor)._');
        }
        if (result.constructorArgs.decodeWarning) {
            lines.push(`> ⚠️ ${result.constructorArgs.decodeWarning}`);
            if (result.constructorArgs.rawHex && result.constructorArgs.rawHex !== '0x') {
                lines.push(`> Raw trailing hex: \`${result.constructorArgs.rawHex}\``);
            }
        }
        if (result.constructorArgs.assertion) {
            const a = result.constructorArgs.assertion;
            lines.push(`- **\`--constructor-args\` assertion:** ${a.matched ? '✅ Matched' : '❌ MISMATCH'}`);
        }
        lines.push('');
    }

    // Linked Libraries
    if (result.linkedLibraries.length > 0) {
        lines.push('#### Linked Libraries');
        lines.push('| Library | Address | Source | Runtime Bytecode |');
        lines.push('| --- | --- | --- | --- |');
        for (const lib of result.linkedLibraries) {
            const { markdown } = describeLinkedLibraryStatus(lib.matchType);
            const warn = lib.consistentAcrossReferences ? '' : ' ⚠️ (inconsistent offsets)';
            lines.push(`| \`${lib.file}:${lib.name}\` | \`${lib.address}\` | ${lib.source} | ${markdown}${warn} |`);
        }
        lines.push('');
    }

    // Immutables
    if (result.immutables.length > 0) {
        lines.push('#### Immutable Variables');
        lines.push('| Variable | Type | On-Chain Value |');
        lines.push('| --- | --- | --- |');
        for (const imm of result.immutables) {
            const warn = imm.consistentAcrossReferences ? '' : ' ⚠️ (inconsistent offsets)';
            lines.push(`| \`${imm.name}\` | \`${imm.type}\` | \`${imm.formatted}\`${warn} |`);
        }
        lines.push('');
    }

    // Mismatch diagnostics
    for (const { kind, check } of getMismatchSections(result)) {
        const diag = check.mismatch!;
        lines.push(`#### ${kind} Bytecode Mismatch Diagnostics`);
        lines.push(`- Executable length: local \`${diag.localByteLength}\` bytes vs on-chain \`${diag.onChainByteLength}\` bytes`);
        if (diag.firstDiffByteOffset !== null) {
            lines.push(`- First differing byte offset: \`${diag.firstDiffByteOffset}\``);
            if (diag.localHexWindow) {
                lines.push(`- Local window: \`${diag.localHexWindow}\``);
            }
            if (diag.onChainHexWindow) {
                lines.push(`- On-chain window: \`${diag.onChainHexWindow}\``);
            }
        }
        for (const hint of diag.hints) {
            lines.push(`- Hint: ${hint}`);
        }
        lines.push('');
    }

    return lines.join('\n').trimEnd() + '\n';
}

/**
 * Formats a verification report for terminal output, using ANSI colors only when `useColor` is true.
 * Never includes the RPC URL.
 */
export function formatTerminalReport(result: VerificationResult, useColor: boolean): string {
    const c = (format: Parameters<typeof styleText>[0], text: string): string => (useColor ? styleText(format, text) : text);

    const lines: string[] = [];
    const icon = verdictIcon(result.verdict, result.passed);
    const label = verdictLabel(result.verdict);
    const statusTag = result.passed ? 'VERIFIED' : 'FAILED';

    const headerText = `${icon} ${label} — ${statusTag}${result.strict ? ' (strict)' : ''}`;
    const coloredHeader =
        !result.passed || result.verdict === 'MISMATCH'
            ? c(['bold', 'red'], headerText)
            : result.verdict === 'FULL_MATCH' || result.verdict === 'PARTIAL_MATCH'
              ? c(['bold', 'green'], headerText)
              : c(['bold', 'yellow'], headerText);

    lines.push(coloredHeader);
    lines.push(c('dim', '─'.repeat(72)));

    const chainDisplay = result.chainName ? `${result.chainName} (chainId ${result.chainId})` : `chainId ${result.chainId}`;

    const kv = (key: string, val: string) => `  ${c('bold', key.padEnd(18))} ${val}`;

    lines.push(kv('Address:', result.address));
    lines.push(kv('Chain:', chainDisplay));
    lines.push(kv('Contract:', `${result.contract.sourcePath}:${result.contract.contractName}`));
    if (result.deployment.blockNumber !== undefined) {
        lines.push(kv('Deploy Block:', `${result.deployment.blockNumber} (${formatUtcTimestamp(result.deployment.blockTimestamp)})`));
    }
    if (result.deployment.txHash) {
        lines.push(kv('Deploy Tx:', `${result.deployment.txHash} (${result.deployment.method})`));
    }
    if (result.deployment.deployer) {
        lines.push(kv('Deployer:', result.deployment.deployer));
    }
    if (result.deployment.factory) {
        lines.push(kv('Deploy Factory:', `${result.deployment.factory}${formatFactorySuffix(result.deployment)}`));
    }
    if (result.deployment.salt) {
        lines.push(kv('CREATE2 Salt:', result.deployment.salt));
    }
    lines.push(kv('Creation Code:', formatCheckStatus(result.creation)));
    lines.push(kv('Runtime Code:', formatCheckStatus(result.runtime)));
    lines.push(kv('Local Git:', formatGitLine(result.git)));
    lines.push('');

    lines.push(c('bold', 'Verification Coverage'));
    for (const item of result.verifiedItems) {
        lines.push(`  ${c('green', '✓')} ${item}`);
    }
    for (const item of result.unverifiedItems) {
        lines.push(`  ${c('yellow', '✗')} ${c('yellow', 'Not verified:')} ${item}`);
    }
    lines.push('');

    if (result.warnings.length > 0) {
        lines.push(c(['bold', 'yellow'], 'Warnings'));
        for (const w of result.warnings) {
            lines.push(`  ${c('yellow', '!')} ${w}`);
        }
        lines.push('');
    }

    lines.push(c('bold', 'Compiler Settings & Provenance'));
    for (const [setting, val, src] of compilerRows(result)) {
        lines.push(`  ${setting.padEnd(18)} ${val.padEnd(24)} ${c('dim', `[${src}]`)}`);
    }
    lines.push('');

    if (shouldShowCborComparison(result)) {
        lines.push(c('bold', 'CBOR Metadata'));
        if (result.verdict === 'PARTIAL_MATCH') {
            lines.push(c('dim', '  Note: 100% of executable creation & runtime opcodes match; only non-executing CBOR metadata hash(es) differ.'));
        }
        lines.push(`  Local:    ${formatCborSummary(result.runtime.localCbor)}`);
        lines.push(`  On-chain: ${formatCborSummary(result.runtime.onChainCbor)}`);
        lines.push('');
    }

    if (result.constructorArgs.available) {
        lines.push(c('bold', 'Constructor Arguments'));
        if (result.constructorArgs.decoded && result.constructorArgs.decoded.length > 0) {
            for (const arg of result.constructorArgs.decoded) {
                lines.push(`  ${arg.name} (${c('dim', arg.type)}): ${arg.formatted}`);
            }
        } else if (!result.constructorArgs.decodeWarning) {
            lines.push('  (none)');
        }
        if (result.constructorArgs.decodeWarning) {
            lines.push(`  ${c('yellow', '!')} ${result.constructorArgs.decodeWarning}`);
            if (result.constructorArgs.rawHex && result.constructorArgs.rawHex !== '0x') {
                lines.push(`  Raw hex: ${result.constructorArgs.rawHex}`);
            }
        }
        if (result.constructorArgs.assertion) {
            const a = result.constructorArgs.assertion;
            lines.push(`  Assertion (--constructor-args): ${a.matched ? c('green', 'MATCHED') : c('red', 'MISMATCH')}`);
        }
        lines.push('');
    }

    if (result.linkedLibraries.length > 0) {
        lines.push(c('bold', 'Linked Libraries'));
        for (const lib of result.linkedLibraries) {
            const { terminalText, terminalColor } = describeLinkedLibraryStatus(lib.matchType);
            lines.push(`  ${lib.file}:${lib.name} -> ${lib.address} ${c('dim', `[${lib.source}]`)} ${c(terminalColor, terminalText)}`);
        }
        lines.push('');
    }

    if (result.immutables.length > 0) {
        lines.push(c('bold', 'Immutable Variables'));
        for (const imm of result.immutables) {
            const warn = imm.consistentAcrossReferences ? '' : c('yellow', ' [inconsistent offsets]');
            lines.push(`  ${imm.name} (${c('dim', imm.type)}): ${imm.formatted}${warn}`);
        }
        lines.push('');
    }

    for (const { kind, check } of getMismatchSections(result)) {
        const diag = check.mismatch!;
        lines.push(c(['bold', 'red'], `${kind} Bytecode Mismatch Diagnostics`));
        lines.push(`  Executable length: local ${diag.localByteLength} bytes vs on-chain ${diag.onChainByteLength} bytes`);
        if (diag.firstDiffByteOffset !== null) {
            lines.push(`  First diff offset: byte ${diag.firstDiffByteOffset}`);
            if (diag.localHexWindow) {
                lines.push(`  Local:    ${diag.localHexWindow}`);
            }
            if (diag.onChainHexWindow) {
                lines.push(`  On-chain: ${diag.onChainHexWindow}`);
            }
        }
        for (const hint of diag.hints) {
            lines.push(`  Hint: ${hint}`);
        }
        lines.push('');
    }

    return lines.join('\n').trimEnd() + '\n';
}

export function formatJsonReport(result: VerificationResult): string {
    return JSON.stringify(result, (_key, value) => (typeof value === 'bigint' ? value.toString() : value), 2) + '\n';
}
