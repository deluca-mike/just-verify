import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { getGitProvenance } from '../src/git.ts';

const tempDirs: string[] = [];

function createTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'just-verify-git-'));
    tempDirs.push(dir);
    return dir;
}

function git(cwd: string, args: string[]): void {
    execFileSync('git', args, { cwd, stdio: 'ignore' });
}

function initRepo(dir: string): void {
    git(dir, ['init']);
    git(dir, ['config', 'user.email', 'test@example.com']);
    git(dir, ['config', 'user.name', 'Test User']);
    mkdirSync(join(dir, 'src'), { recursive: true });
    writeFileSync(join(dir, 'src', 'Vault.sol'), 'contract Vault {}\n');
    writeFileSync(join(dir, 'README.md'), '# Test\n');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'initial']);
}

afterEach(() => {
    while (tempDirs.length > 0) {
        rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
});

describe('getGitProvenance', () => {
    it('reports non-git directories cleanly', () => {
        const dir = createTempDir();
        expect(getGitProvenance(dir, 'src/Vault.sol')).toEqual({ isGitRepo: false });
    });

    it('reports clean repository state', () => {
        const dir = createTempDir();
        initRepo(dir);

        const prov = getGitProvenance(dir, 'src/Vault.sol');
        expect(prov.isGitRepo).toBe(true);
        expect(prov.commit).toMatch(/^[0-9a-f]{40}$/);
        expect(prov.shortCommit).toBeTruthy();
        expect(prov.dirty).toBe(false);
        expect(prov.dirtyFilesCount).toBe(0);
        expect(prov.targetFileDirty).toBe(false);
    });

    it('detects unstaged modifications to the target contract file', () => {
        const dir = createTempDir();
        initRepo(dir);

        // Unstaged modification produces " M src/Vault.sol" (leading space in porcelain output)
        writeFileSync(join(dir, 'src', 'Vault.sol'), 'contract Vault { uint256 x; }\n');

        const prov = getGitProvenance(dir, 'src/Vault.sol');
        expect(prov.dirty).toBe(true);
        expect(prov.dirtyFilesCount).toBe(1);
        expect(prov.targetFileDirty).toBe(true);
    });

    it('detects staged modifications and untracked target files', () => {
        const dir = createTempDir();
        initRepo(dir);

        writeFileSync(join(dir, 'src', 'Vault.sol'), 'contract Vault { uint256 y; }\n');
        git(dir, ['add', 'src/Vault.sol']);

        const stagedProv = getGitProvenance(dir, 'src/Vault.sol');
        expect(stagedProv.dirty).toBe(true);
        expect(stagedProv.targetFileDirty).toBe(true);

        writeFileSync(join(dir, 'src', 'NewVault.sol'), 'contract NewVault {}\n');
        const untrackedProv = getGitProvenance(dir, 'src/NewVault.sol');
        expect(untrackedProv.dirty).toBe(true);
        expect(untrackedProv.targetFileDirty).toBe(true);
    });

    it('keeps targetFileDirty false when only unrelated files are modified', () => {
        const dir = createTempDir();
        initRepo(dir);

        writeFileSync(join(dir, 'README.md'), '# Modified\n');

        const prov = getGitProvenance(dir, 'src/Vault.sol');
        expect(prov.dirty).toBe(true);
        expect(prov.dirtyFilesCount).toBe(1);
        expect(prov.targetFileDirty).toBe(false);
    });
});
