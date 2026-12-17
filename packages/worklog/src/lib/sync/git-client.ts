import { Command } from '@tauri-apps/plugin-shell';
import {
    gitInitArgs,
    gitPushArgs,
    parseRemoteInfo,
    type RemoteInfo,
} from './git-commands';

export type { RemoteInfo } from './git-commands';

/**
 * Thin wrapper around the system `git` CLI, executed via tauri-plugin-shell.
 * All operations run in the specified working directory.
 *
 * NOTE: The first argument to Command.create() must match the "name" field
 * in the shell scope configuration (src-tauri/capabilities/default.json).
 * We use "git" which maps to the "git" binary via the scope's "cmd" field.
 */
export class GitClient {
    private workDir: string;
    // Auth token is passed via env-based config on network commands only —
    // it must not be persisted in .git/config inside the remote URL.
    private token = '';

    constructor(workDir: string) {
        this.workDir = workDir;
    }

    /**
     * Executes a git command and returns stdout.
     * Throws on non-zero exit code.
     */
    private async exec(...args: string[]): Promise<string> {
        const cmd = Command.create('git', args, { cwd: this.workDir });
        const output = await cmd.execute();

        if (output.code !== 0) {
            const errorMsg = output.stderr || output.stdout || `git ${args.join(' ')} failed with code ${output.code}`;
            throw new Error(errorMsg);
        }

        return output.stdout.trim();
    }

    /**
     * Executes a git command that talks to the network, with the auth token
     * supplied through env config (git >= 2.31) instead of the remote URL.
     */
    private async execAuthed(...args: string[]): Promise<string> {
        if (!this.token) {
            return this.exec(...args);
        }
        const cmd = Command.create('git', args, {
            cwd: this.workDir,
            env: {
                GIT_CONFIG_COUNT: '1',
                GIT_CONFIG_KEY_0: 'http.extraHeader',
                GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${btoa('x-access-token:' + this.token)}`,
            },
        });
        const output = await cmd.execute();

        if (output.code !== 0) {
            const errorMsg = output.stderr || output.stdout || `git ${args.join(' ')} failed with code ${output.code}`;
            throw new Error(errorMsg);
        }

        return output.stdout.trim();
    }

    /**
     * Set the access token used for network commands.
     */
    setAuthToken(token: string): void {
        this.token = token.trim();
    }

    /**
     * Check if git is available on the system.
     * Uses a temporary directory-independent check.
     */
    async isGitAvailable(): Promise<boolean> {
        try {
            // Run git --version without depending on workDir existing
            const cmd = Command.create('git', ['--version']);
            const output = await cmd.execute();
            return output.code === 0;
        } catch {
            return false;
        }
    }

    /**
     * Check if the working directory is already a git repository.
     */
    async isRepo(): Promise<boolean> {
        try {
            await this.exec('rev-parse', '--is-inside-work-tree');
            return true;
        } catch {
            return false;
        }
    }

    /**
     * Initialize a new git repository.
     */
    async init(branch: string): Promise<void> {
        await this.exec(...gitInitArgs(branch));
    }

    /**
     * Set or update the remote URL (kept free of credentials).
     */
    async setRemote(url: string): Promise<void> {
        const remotes = (await this.exec('remote')).split(/\s+/);
        if (remotes.includes('origin')) {
            await this.exec('remote', 'set-url', 'origin', url);
        } else {
            await this.exec('remote', 'add', 'origin', url);
        }
    }

    /**
     * Configure git user for commits in this repo.
     */
    async setUser(name: string, email: string): Promise<void> {
        await this.exec('config', 'user.name', name || 'Worklog');
        await this.exec('config', 'user.email', email || 'worklog@local');
    }

    /**
     * Stage all changes.
     */
    async addAll(): Promise<void> {
        await this.exec('add', '-A');
    }

    /**
     * Create a commit with the given message.
     * Returns false if there's nothing to commit.
     */
    async commit(message: string): Promise<boolean> {
        try {
            await this.exec('commit', '-m', message);
            return true;
        } catch (error) {
            // "nothing to commit" is not a real error
            if (String(error).includes('nothing to commit')) {
                return false;
            }
            throw error;
        }
    }

    /**
     * Push to the remote.
     */
    async push(branch: string): Promise<void> {
        await this.execAuthed(...gitPushArgs(branch));
    }

    /**
     * Pull from the remote (fast-forward preferred).
     */
    async pull(branch: string): Promise<void> {
        try {
            await this.execAuthed('pull', 'origin', branch, '--ff-only');
        } catch (error) {
            // If fast-forward fails, try a regular pull
            if (String(error).includes('fatal: Not possible to fast-forward')) {
                await this.execAuthed('pull', 'origin', branch, '--no-rebase');
            } else {
                throw error;
            }
        }
    }

    /**
     * Fetch from remote without merging.
     */
    async fetch(): Promise<void> {
        await this.execAuthed('fetch', 'origin');
    }

    /** Fetch one remote branch so its history can be compared safely. */
    async fetchBranch(branch: string): Promise<void> {
        await this.execAuthed(
            'fetch',
            '--no-tags',
            'origin',
            `refs/heads/${branch}:refs/remotes/origin/${branch}`,
        );
    }

    /**
     * Checks whether the fetched remote branch is already included in HEAD.
     * A false result means pushing could discard or diverge from remote data.
     */
    async isRemoteBranchIntegrated(branch: string): Promise<boolean> {
        await this.fetchBranch(branch);
        const args = [
            'merge-base',
            '--is-ancestor',
            `refs/remotes/origin/${branch}`,
            'HEAD',
        ];
        const cmd = Command.create('git', args, { cwd: this.workDir });
        const output = await cmd.execute();

        if (output.code === 0) return true;
        if (output.code === 1) return false;

        const errorMsg =
            output.stderr ||
            output.stdout ||
            `git ${args.join(' ')} failed with code ${output.code}`;
        throw new Error(errorMsg);
    }

    async inspectRemote(): Promise<RemoteInfo> {
        const output = await this.execAuthed('ls-remote', '--symref', 'origin');
        return parseRemoteInfo(output);
    }

    async hasCommits(): Promise<boolean> {
        try {
            await this.exec('rev-parse', '--verify', 'HEAD');
            return true;
        } catch {
            return false;
        }
    }

    /**
     * Returns the checked-out local branch, or null for an unborn/detached HEAD.
     */
    async currentBranch(): Promise<string | null> {
        const branch = await this.exec('branch', '--show-current');
        return branch || null;
    }

    async assertValidBranch(branch: string): Promise<void> {
        await this.exec('check-ref-format', '--branch', branch);
    }

    /**
     * Get the current git status (short form).
     */
    async status(): Promise<string> {
        return this.exec('status', '--short');
    }

    /**
     * Check if there are uncommitted changes.
     */
    async hasChanges(): Promise<boolean> {
        const status = await this.status();
        return status.length > 0;
    }

    /**
     * Force push (overwrite remote).
     */
    async forcePush(branch: string): Promise<void> {
        await this.execAuthed(...gitPushArgs(branch, true));
    }

    /**
     * Hard reset to remote branch (overwrite local).
     */
    async hardReset(branch: string): Promise<void> {
        await this.exec('reset', '--hard', `origin/${branch}`);
    }
}
