import { execFileSync } from 'node:child_process';
import type { GitProvenance } from './types.ts';

function runGit(cwd: string, args: string[], trimOutput = true): string | undefined {
    try {
        const output = execFileSync('git', args, {
            cwd,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore'],
        });
        return trimOutput ? output.trim() : output.replace(/[\r\n]+$/, '');
    } catch {
        return undefined;
    }
}

export function getGitProvenance(cwd: string, targetSourcePath?: string): GitProvenance {
    const isInside = runGit(cwd, ['rev-parse', '--is-inside-work-tree']);
    if (isInside !== 'true') {
        return { isGitRepo: false };
    }

    const commit = runGit(cwd, ['rev-parse', 'HEAD']);
    const shortCommit = runGit(cwd, ['rev-parse', '--short', 'HEAD']);
    const branch = runGit(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']);
    const porcelain = runGit(cwd, ['status', '--porcelain'], false) ?? '';

    const dirtyLines = porcelain.split(/\r?\n/).filter((line) => line.length > 0);

    let targetFileDirty = false;
    if (targetSourcePath) {
        const normalizedTarget = targetSourcePath.replace(/^\.\//, '');
        targetFileDirty = dirtyLines.some((line) => {
            const rawPath = line.slice(3).trim();
            const candidates = rawPath.includes(' -> ') ? rawPath.split(' -> ').map((p) => p.trim()) : [rawPath];
            return candidates.some((filePart) => {
                const unquoted = filePart.startsWith('"') && filePart.endsWith('"') ? filePart.slice(1, -1) : filePart;
                return unquoted === normalizedTarget || unquoted.endsWith(`/${normalizedTarget}`);
            });
        });
    }

    return {
        isGitRepo: true,
        commit,
        shortCommit,
        branch,
        dirty: dirtyLines.length > 0,
        dirtyFilesCount: dirtyLines.length,
        targetFileDirty,
    };
}
