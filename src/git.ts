import { execFileSync } from 'node:child_process';
import type { GitProvenance } from './types.ts';

function runGit(cwd: string, args: string[]): string | undefined {
    try {
        return execFileSync('git', args, {
            cwd,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore'],
        }).trim();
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
    const porcelain = runGit(cwd, ['status', '--porcelain']) ?? '';

    const dirtyLines = porcelain
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0);

    let targetFileDirty = false;
    if (targetSourcePath) {
        const normalizedTarget = targetSourcePath.replace(/^\.\//, '');
        targetFileDirty = dirtyLines.some((line) => {
            const filePart = line.slice(3).trim();
            return filePart === normalizedTarget || filePart.endsWith(`/${normalizedTarget}`);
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
