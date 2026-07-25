import * as vscode from 'vscode';
import type { GitLabService } from '../gitlab/service';
import { fromMrFileUri, MR_SCHEME } from './mrUri';

export class MrContentProvider implements vscode.TextDocumentContentProvider {
	private readonly _onDidChange = new vscode.EventEmitter<vscode.Uri>();
	readonly onDidChange = this._onDidChange.event;

	constructor(private readonly service: GitLabService) {}

	async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
		const params = fromMrFileUri(uri);
		if (!params) {
			return '';
		}

		// Added files have no base content; deleted files have no head content.
		const ctx = this.service.activeMr ?? this.service.viewportMr;
		const change = ctx?.changes?.find(
			(c) => (c.new_path || c.old_path) === params.filePath || c.old_path === params.filePath || c.new_path === params.filePath,
		);
		if (params.side === 'base' && change?.new_file) {
			return '';
		}
		if (params.side === 'head' && change?.deleted_file) {
			return '';
		}

		// Root commits / missing parent — empty base side.
		if (!params.sha || /^0+$/.test(params.sha)) {
			return '';
		}

		try {
			await this.service.initialize();
			const client = this.service.requireClient();
			return await client.getFileRaw(params.projectId, params.filePath, params.sha);
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			// 404 for new/deleted sides is expected in some cases
			if (message.includes('(404)')) {
				return '';
			}
			return `// Failed to load ${params.filePath} @ ${params.sha}\n// ${message}\n`;
		}
	}

	static register(context: vscode.ExtensionContext, service: GitLabService): MrContentProvider {
		const provider = new MrContentProvider(service);
		context.subscriptions.push(vscode.workspace.registerTextDocumentContentProvider(MR_SCHEME, provider));
		return provider;
	}
}
