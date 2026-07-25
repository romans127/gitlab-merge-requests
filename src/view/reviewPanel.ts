import * as vscode from 'vscode';
import type { GitLabService } from '../gitlab/service';
import type { ActiveMrContext } from '../gitlab/types';

export interface ReviewPanelCallbacks {
	reload: () => Promise<void>;
}

export class ReviewPanelProvider implements vscode.WebviewViewProvider {
	static readonly viewType = 'gitlab:review';
	private view: vscode.WebviewView | undefined;

	constructor(
		private readonly service: GitLabService,
		private readonly callbacks: ReviewPanelCallbacks,
	) {}

	resolveWebviewView(webviewView: vscode.WebviewView): void {
		this.view = webviewView;
		webviewView.webview.options = { enableScripts: true };
		webviewView.webview.onDidReceiveMessage((msg) => this.handleMessage(msg));
		this.render();
	}

	render(): void {
		if (!this.view) {
			return;
		}
		const ctx = this.service.activeMr ?? this.service.viewportMr;
		this.view.title = ctx ? `Review Merge Request !${ctx.mr.iid}` : 'Review Merge Request';
		this.view.description = ctx ? `${ctx.mr.source_branch} → ${ctx.mr.target_branch}` : undefined;
		this.view.webview.html = ctx ? this.renderHtml(ctx) : this.renderEmpty();
	}

	private async handleMessage(msg: Record<string, unknown>): Promise<void> {
		const ctx = this.service.activeMr ?? this.service.viewportMr;
		if (!ctx) {
			return;
		}
		try {
			switch (msg.type) {
				case 'comment': {
					const body = String(msg.body ?? '').trim();
					if (!body) {
						return;
					}
					await this.service.initialize();
					await this.service.addComment(ctx.projectId, ctx.mr.iid, body);
					await this.callbacks.reload();
					return;
				}
				case 'merge':
					await this.merge(ctx, msg.method as 'merge' | 'squash' | 'rebase_merge');
					return;
				case 'checkout':
					await vscode.commands.executeCommand('gitlabMergeRequests.checkout');
					return;
				default:
					return;
			}
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			void vscode.window.showErrorMessage(`GitLab: ${message}`);
		}
	}

	private async merge(ctx: ActiveMrContext, method: 'merge' | 'squash' | 'rebase_merge'): Promise<void> {
		const confirm = await vscode.window.showWarningMessage(
			`Merge !${ctx.mr.iid} "${ctx.mr.title}"?`,
			{ modal: true },
			'Merge',
		);
		if (confirm !== 'Merge') {
			return;
		}
		await this.service.initialize();
		await this.service.merge(ctx.projectId, ctx.mr.iid, method);
		void vscode.window.showInformationMessage(`Merged !${ctx.mr.iid}`);
		await this.callbacks.reload();
	}

	private renderEmpty(): string {
		return `${shell()}<body><p class="hint">Select a merge request to review.</p></body>`;
	}

	private renderHtml(ctx: ActiveMrContext): string {
		const mr = ctx.mr;
		const canMerge = mr.state === 'opened' && !mr.has_conflicts;
		const conflictClass = mr.has_conflicts ? 'bad' : 'ok';
		const conflictText = mr.has_conflicts
			? 'This branch has conflicts that must be resolved.'
			: 'This branch has no conflicts with the target branch.';

		return `${shell()}
<body>
  <div class="comment-wrap">
    <textarea id="body" placeholder="Leave a comment" rows="4"></textarea>
    <button class="comment-btn" onclick="submitComment()">Comment</button>
  </div>
  <p class="status ${conflictClass}">${escapeHtml(conflictText)}</p>
  <div class="merge-split">
    <button class="merge-main" ${canMerge ? '' : 'disabled'} onclick="mergeNow()"><span id="methodLabel">Create Merge Commit</span></button>
    <select id="method" class="merge-caret" onchange="updateMethodLabel()" aria-label="Merge method">
      <option value="merge">Create Merge Commit</option>
      <option value="squash">Squash and Merge</option>
      <option value="rebase_merge">Rebase and Merge</option>
    </select>
  </div>
  <button class="checkout-btn" onclick="post('checkout')">Checkout '${escapeHtml(mr.target_branch)}'</button>
<script>
  const vscode = acquireVsCodeApi();
  function post(type, extra) { vscode.postMessage(Object.assign({ type }, extra || {})); }
  function updateMethodLabel() {
    const sel = document.getElementById('method');
    document.getElementById('methodLabel').textContent = sel.options[sel.selectedIndex].text;
  }
  function submitComment() {
    const el = document.getElementById('body');
    const body = el.value.trim();
    if (!body) return;
    post('comment', { body });
    el.value = '';
  }
  function mergeNow() { post('merge', { method: document.getElementById('method').value }); }
</script>
</body>`;
	}
}

function shell(): string {
	return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline';" />
<style>
body {
  font-family: var(--vscode-font-family);
  font-size: var(--vscode-font-size);
  color: var(--vscode-foreground);
  margin: 0;
  padding: 12px 14px 16px;
}
.hint { color: var(--vscode-descriptionForeground); font-size: 0.9rem; margin: 0; }
.comment-wrap { margin-bottom: 12px; }
textarea {
  width: 100%; min-height: 72px; resize: vertical; font: inherit; display: block;
  background: var(--vscode-input-background); color: var(--vscode-input-foreground);
  border: 1px solid var(--vscode-input-border, rgba(128,128,128,0.35));
  border-radius: 4px; padding: 8px 10px; box-sizing: border-box;
}
textarea:focus { outline: 1px solid var(--vscode-focusBorder); }
.comment-btn {
  display: block; width: 100%; margin-top: 8px;
  font: inherit; border: none; border-radius: 3px; padding: 6px 12px; cursor: pointer;
  background: var(--vscode-button-background); color: var(--vscode-button-foreground);
}
.comment-btn:hover { background: var(--vscode-button-hoverBackground); }
.status {
  font-size: 0.85rem; margin: 0 0 12px; line-height: 1.4;
  color: var(--vscode-descriptionForeground);
}
.status.ok { color: var(--vscode-descriptionForeground); }
.status.bad { color: #db3b21; }
.merge-split {
  display: flex; margin-bottom: 8px; border-radius: 3px; overflow: hidden;
}
.merge-main {
  flex: 1; font: inherit; border: none; padding: 6px 12px; cursor: pointer; text-align: center;
  background: var(--vscode-button-background); color: var(--vscode-button-foreground);
}
.merge-caret {
  width: 28px; font: inherit; border: none; padding: 0 4px; cursor: pointer; appearance: none;
  background: var(--vscode-button-background); color: var(--vscode-button-foreground);
  border-left: 1px solid rgba(255,255,255,0.15);
  background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='10' height='6'%3E%3Cpath fill='%23fff' d='M0 0l5 6 5-6z'/%3E%3C/svg%3E");
  background-repeat: no-repeat; background-position: center;
}
.merge-main:hover, .merge-caret:hover { filter: brightness(1.08); }
.merge-main:disabled { opacity: 0.45; cursor: not-allowed; filter: none; }
.merge-main:disabled + .merge-caret { opacity: 0.45; pointer-events: none; }
.checkout-btn {
  display: block; width: 100%;
  font: inherit; border: none; border-radius: 3px; padding: 6px 12px; cursor: pointer;
  background: var(--vscode-button-background); color: var(--vscode-button-foreground);
}
.checkout-btn:hover { background: var(--vscode-button-hoverBackground); }
</style></head>`;
}

function escapeHtml(value: string): string {
	return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}
