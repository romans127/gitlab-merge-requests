import * as vscode from 'vscode';
import type { GitLabUser } from './types';

const TOKEN_SECRET_KEY = 'gitlabMergeRequests.token';
const INSTANCE_KEY = 'gitlabMergeRequests.instanceUrl';
const USER_KEY = 'gitlabMergeRequests.user';

export class CredentialStore {
	private user: GitLabUser | undefined;

	constructor(private readonly context: vscode.ExtensionContext) {}

	get instanceUrl(): string {
		const stored = this.context.globalState.get<string>(INSTANCE_KEY);
		const configured = vscode.workspace.getConfiguration('gitlabMergeRequests').get<string>('instanceUrl');
		return (stored || configured || 'https://gitlab.com').replace(/\/$/, '');
	}

	get currentUser(): GitLabUser | undefined {
		return this.user ?? this.context.globalState.get<GitLabUser>(USER_KEY);
	}

	async getToken(): Promise<string | undefined> {
		return this.context.secrets.get(TOKEN_SECRET_KEY);
	}

	async isAuthenticated(): Promise<boolean> {
		const token = await this.getToken();
		return Boolean(token);
	}

	async signIn(): Promise<boolean> {
		const instanceUrl = await vscode.window.showInputBox({
			prompt: 'GitLab instance URL',
			value: this.instanceUrl,
			placeHolder: 'https://gitlab.com',
			ignoreFocusOut: true,
		});
		if (!instanceUrl) {
			return false;
		}

		const token = await vscode.window.showInputBox({
			prompt: 'Personal Access Token (api scope)',
			password: true,
			ignoreFocusOut: true,
			placeHolder: 'glpat-...',
		});
		if (!token) {
			return false;
		}

		const normalized = instanceUrl.replace(/\/$/, '');
		const user = await this.validateToken(normalized, token);
		if (!user) {
			void vscode.window.showErrorMessage('GitLab sign-in failed. Check the instance URL and token scopes (api).');
			return false;
		}

		await this.context.secrets.store(TOKEN_SECRET_KEY, token);
		await this.context.globalState.update(INSTANCE_KEY, normalized);
		await this.context.globalState.update(USER_KEY, user);
		this.user = user;
		await vscode.commands.executeCommand('setContext', 'gitlabMergeRequests:authenticated', true);
		void vscode.window.showInformationMessage(`Signed in to GitLab as @${user.username}`);
		return true;
	}

	async signOut(): Promise<void> {
		await this.context.secrets.delete(TOKEN_SECRET_KEY);
		await this.context.globalState.update(USER_KEY, undefined);
		this.user = undefined;
		await vscode.commands.executeCommand('setContext', 'gitlabMergeRequests:authenticated', false);
		void vscode.window.showInformationMessage('Signed out of GitLab Merge Requests');
	}

	async ensureSession(): Promise<{ instanceUrl: string; token: string; user: GitLabUser } | undefined> {
		const token = await this.getToken();
		if (!token) {
			const ok = await this.signIn();
			if (!ok) {
				return undefined;
			}
		}

		const finalToken = await this.getToken();
		if (!finalToken) {
			return undefined;
		}

		let user = this.currentUser;
		if (!user) {
			user = await this.validateToken(this.instanceUrl, finalToken);
			if (!user) {
				await this.signOut();
				return undefined;
			}
			await this.context.globalState.update(USER_KEY, user);
			this.user = user;
		}

		await vscode.commands.executeCommand('setContext', 'gitlabMergeRequests:authenticated', true);
		return { instanceUrl: this.instanceUrl, token: finalToken, user };
	}

	private async validateToken(instanceUrl: string, token: string): Promise<GitLabUser | undefined> {
		try {
			const res = await fetch(`${instanceUrl}/api/v4/user`, {
				headers: {
					'PRIVATE-TOKEN': token,
					Accept: 'application/json',
				},
			});
			if (!res.ok) {
				return undefined;
			}
			return (await res.json()) as GitLabUser;
		} catch {
			return undefined;
		}
	}
}
