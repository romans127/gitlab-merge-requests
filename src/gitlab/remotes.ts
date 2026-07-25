import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import type { ParsedRemote } from './types';

const GITLAB_HOST_HINTS = ['gitlab.com', 'gitlab.'];
let sshHostMap: Map<string, string> | undefined;

function stripGitSuffix(value: string): string {
	return value.replace(/\.git$/, '').replace(/^\/+/, '');
}

/** Resolve SSH config Host → HostName (e.g. gitlab.com-vitable → gitlab.com). */
function resolveSshHostName(alias: string): string {
	if (!sshHostMap) {
		sshHostMap = new Map();
		try {
			const configPath = path.join(os.homedir(), '.ssh', 'config');
			const raw = fs.readFileSync(configPath, 'utf8');
			let currentHosts: string[] = [];
			for (const line of raw.split('\n')) {
				const hostMatch = line.match(/^\s*Host\s+(.+)$/i);
				if (hostMatch) {
					currentHosts = hostMatch[1].trim().split(/\s+/).filter((h) => h && !h.includes('*'));
					continue;
				}
				const hostNameMatch = line.match(/^\s*HostName\s+(\S+)/i);
				if (hostNameMatch && currentHosts.length) {
					for (const h of currentHosts) {
						sshHostMap.set(h.toLowerCase(), hostNameMatch[1]);
					}
				}
			}
		} catch {
			// no ssh config
		}
	}
	return sshHostMap.get(alias.toLowerCase()) ?? alias;
}

export function parseRemoteUrl(url: string): { host: string; pathWithNamespace: string } | undefined {
	const trimmed = url.trim();
	if (!trimmed) {
		return undefined;
	}

	const sshMatch = trimmed.match(/^git@([^:]+):(.+)$/);
	if (sshMatch) {
		return {
			host: resolveSshHostName(sshMatch[1]),
			pathWithNamespace: stripGitSuffix(sshMatch[2]),
		};
	}

	const sshUrlMatch = trimmed.match(/^ssh:\/\/(?:git@)?([^/:]+)(?::\d+)?\/(.+)$/);
	if (sshUrlMatch) {
		return {
			host: resolveSshHostName(sshUrlMatch[1]),
			pathWithNamespace: stripGitSuffix(sshUrlMatch[2]),
		};
	}

	try {
		const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed) ? trimmed : `https://${trimmed}`;
		const parsed = new URL(withScheme);
		const projectPath = stripGitSuffix(parsed.pathname);
		if (!projectPath) {
			return undefined;
		}
		return {
			host: parsed.host,
			pathWithNamespace: projectPath,
		};
	} catch {
		return undefined;
	}
}

export function isLikelyGitLabHost(host: string, configuredInstanceUrl?: string): boolean {
	const resolved = resolveSshHostName(host).toLowerCase();
	if (GITLAB_HOST_HINTS.some((h) => resolved === h || resolved.includes(h))) {
		return true;
	}
	if (configuredInstanceUrl) {
		try {
			const configuredHost = new URL(configuredInstanceUrl).host.toLowerCase();
			return resolved === configuredHost || host.toLowerCase() === configuredHost;
		} catch {
			return false;
		}
	}
	return false;
}

async function getGitApi(): Promise<GitExtensionApi | undefined> {
	const ext = vscode.extensions.getExtension<GitExtension>('vscode.git');
	if (!ext) {
		return undefined;
	}
	if (!ext.isActive) {
		await ext.activate();
	}
	return ext.exports.getAPI(1);
}

export async function detectGitLabRemotes(configuredRemotes: string[], instanceUrl: string): Promise<ParsedRemote[]> {
	const api = await getGitApi();
	if (!api || api.repositories.length === 0) {
		return [];
	}

	const results: ParsedRemote[] = [];
	const seen = new Set<string>();

	for (const repo of api.repositories) {
		for (const remote of repo.state.remotes) {
			if (configuredRemotes.length && !configuredRemotes.includes(remote.name)) {
				continue;
			}
			const url = remote.fetchUrl || remote.pushUrl;
			if (!url) {
				continue;
			}
			const parsed = parseRemoteUrl(url);
			if (!parsed || !isLikelyGitLabHost(parsed.host, instanceUrl)) {
				continue;
			}
			const key = `${parsed.host}/${parsed.pathWithNamespace}`;
			if (seen.has(key)) {
				continue;
			}
			seen.add(key);
			results.push({
				remoteName: remote.name,
				host: parsed.host,
				pathWithNamespace: parsed.pathWithNamespace,
				url,
			});
		}
	}

	return results;
}

export async function getCurrentBranch(): Promise<string | undefined> {
	const api = await getGitApi();
	const repo = api?.repositories[0];
	return repo?.state.HEAD?.name;
}

export async function getRepoRoot(): Promise<string | undefined> {
	const api = await getGitApi();
	return api?.repositories[0]?.rootUri.fsPath;
}

export async function checkoutBranch(branch: string, remoteName = 'origin'): Promise<void> {
	const api = await getGitApi();
	const repo = api?.repositories[0];
	if (!repo) {
		throw new Error('No git repository found in the workspace');
	}

	try {
		await repo.fetch(remoteName, branch);
	} catch {
		// Fetch may fail if branch already local; continue to checkout
	}

	try {
		await repo.checkout(branch);
	} catch {
		// Create local branch from remote-tracking ref
		await repo.checkout(`${remoteName}/${branch}`);
		// Rename detached/remote checkout to local branch name when possible
		try {
			await repo.checkout(branch);
		} catch {
			void vscode.window.showWarningMessage(
				`Checked out ${remoteName}/${branch}. Create a local branch named "${branch}" if needed.`,
			);
		}
	}
}

interface GitExtension {
	getAPI(version: 1): GitExtensionApi;
}

interface GitExtensionApi {
	repositories: Repository[];
}

interface Repository {
	rootUri: vscode.Uri;
	state: {
		HEAD?: { name?: string };
		remotes: Array<{ name: string; fetchUrl?: string; pushUrl?: string }>;
	};
	fetch(remote?: string, ref?: string): Promise<void>;
	checkout(treeish: string): Promise<void>;
}
