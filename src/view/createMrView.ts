import * as vscode from 'vscode';
import type { GitLabService } from '../gitlab/service';
import { getCurrentBranch } from '../gitlab/remotes';

export class CreateMrViewProvider implements vscode.WebviewViewProvider {
	public static readonly viewType = 'gitlab:createMergeRequest';

	constructor(private readonly service: GitLabService) {}

	resolveWebviewView(webviewView: vscode.WebviewView): void {
		webviewView.webview.options = { enableScripts: true };
		void this.render(webviewView);

		webviewView.webview.onDidReceiveMessage(async (msg) => {
			if (msg.type === 'create') {
				try {
					await this.service.initialize();
					const mr = await this.service.createMergeRequest({
						title: msg.title,
						description: msg.description,
						source_branch: msg.sourceBranch || undefined,
						target_branch: msg.targetBranch || undefined,
						draft: Boolean(msg.draft),
					});
					void vscode.window.showInformationMessage(`Created MR !${mr.iid}: ${mr.title}`);
					await vscode.env.openExternal(vscode.Uri.parse(mr.web_url));
					await vscode.commands.executeCommand('gitlabMergeRequests.refresh');
				} catch (err) {
					const message = err instanceof Error ? err.message : String(err);
					void vscode.window.showErrorMessage(`Failed to create MR: ${message}`);
				}
			}
			if (msg.type === 'refresh') {
				await this.render(webviewView);
			}
		});
	}

	private async render(webviewView: vscode.WebviewView): Promise<void> {
		const branch = (await getCurrentBranch()) || '';
		let defaultTarget = 'main';
		try {
			if (await this.service.initialize()) {
				const remote = await this.service.getPrimaryRemote();
				if (remote) {
					const project = await this.service.getProjectForRemote(remote);
					defaultTarget = project.default_branch || 'main';
				}
			}
		} catch {
			// keep defaults
		}

		webviewView.webview.html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <style>
    body { font-family: var(--vscode-font-family); color: var(--vscode-foreground); padding: 12px; }
    label { display: block; margin: 10px 0 4px; font-size: 12px; opacity: 0.85; }
    input, textarea { width: 100%; box-sizing: border-box; background: var(--vscode-input-background); color: var(--vscode-input-foreground); border: 1px solid var(--vscode-input-border); padding: 6px 8px; }
    textarea { min-height: 120px; resize: vertical; }
    .row { display: flex; gap: 8px; align-items: center; margin-top: 12px; }
    button { background: var(--vscode-button-background); color: var(--vscode-button-foreground); border: none; padding: 6px 12px; cursor: pointer; }
    .accent { height: 3px; background: #FC6D26; margin: -12px -12px 12px; }
  </style>
</head>
<body>
  <div class="accent"></div>
  <h3 style="margin:0 0 8px;">Create Merge Request</h3>
  <label>Title</label>
  <input id="title" placeholder="Title" />
  <label>Description</label>
  <textarea id="description" placeholder="Description (markdown)"></textarea>
  <label>Source branch</label>
  <input id="source" value="${escapeAttr(branch)}" />
  <label>Target branch</label>
  <input id="target" value="${escapeAttr(defaultTarget)}" />
  <div class="row">
    <label style="margin:0;"><input type="checkbox" id="draft" /> Draft</label>
  </div>
  <div class="row">
    <button id="create">Create</button>
  </div>
  <script>
    const vscode = acquireVsCodeApi();
    document.getElementById('create').addEventListener('click', () => {
      vscode.postMessage({
        type: 'create',
        title: document.getElementById('title').value,
        description: document.getElementById('description').value,
        sourceBranch: document.getElementById('source').value,
        targetBranch: document.getElementById('target').value,
        draft: document.getElementById('draft').checked,
      });
    });
  </script>
</body>
</html>`;
	}
}

function escapeAttr(value: string): string {
	return value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;');
}
