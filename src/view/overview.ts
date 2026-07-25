import { marked } from 'marked';
import * as vscode from 'vscode';
import type { GitLabService } from '../gitlab/service';
import type { ActiveMrContext, GitLabChange, GitLabCommit, GitLabDiscussion, GitLabJob, GitLabNote } from '../gitlab/types';
import { generateMrDescription } from '../lm/generateDescription';
import {
	formatAllReviewThreadsAgentPrompt,
	formatReviewThreadAgentPrompt,
	openAgentWithPrompt,
} from '../lm/sendToAgent';
import { fetchLineChangeCompare, parseLineChangeCompareRef } from './compareLineChange';
import { buildCommentDiffSnippet, type DiffSnippet } from './diffSnippet';
import { codicon, iconButton } from './icons';
import { applyResolvedMarkdown, resolveMarkdownBodies } from './markdownImages';

type TimelineEntry =
	| { kind: 'discussion'; at: number; discussion: GitLabDiscussion }
	| { kind: 'commit'; at: number; commit: GitLabCommit }
	| { kind: 'system'; at: number; note: GitLabNote };

export interface OverviewCallbacks {
	reload: () => Promise<void>;
}

export class OverviewPanel {
	private panel: vscode.WebviewPanel | undefined;
	private current: ActiveMrContext | undefined;
	private generateCts: vscode.CancellationTokenSource | undefined;
	/** Original markdown body → upload-resolved markdown (data URIs / absolute upload URLs). */
	private resolvedMarkdown = new Map<string, string>();
	private markdownInstanceUrl = '';
	/** System note id → rendered "Compare changes" mini-diff HTML. */
	private lineChangeCompareHtml = new Map<number, string>();

	constructor(
		private readonly extensionContext: vscode.ExtensionContext,
		private readonly service: GitLabService,
		private readonly callbacks: OverviewCallbacks,
	) {
		marked.setOptions({ gfm: true, breaks: true });
	}

	get context(): ActiveMrContext | undefined {
		return this.current;
	}

	async show(context: ActiveMrContext, reveal = true): Promise<void> {
		if (
			this.current?.projectId !== context.projectId ||
			this.current?.mr.iid !== context.mr.iid
		) {
			this.lineChangeCompareHtml.clear();
		}
		this.current = context;
		this.service.viewportMr = context;

		if (!this.panel) {
			this.panel = vscode.window.createWebviewPanel(
				'gitlabMergeRequestOverview',
				`Merge Request !${context.mr.iid}`,
				vscode.ViewColumn.One,
				{
					enableScripts: true,
					retainContextWhenHidden: true,
					localResourceRoots: [vscode.Uri.joinPath(this.extensionContext.extensionUri, 'dist')],
				},
			);
			this.panel.iconPath = new vscode.ThemeIcon('git-pull-request');
			this.panel.onDidDispose(() => {
				this.panel = undefined;
			});
			this.panel.webview.onDidReceiveMessage((msg) => this.handleMessage(msg));
		} else {
			this.panel.title = `Merge Request !${context.mr.iid}`;
			if (reveal) {
				this.panel.reveal(this.panel.viewColumn ?? vscode.ViewColumn.One, false);
			}
		}

		await this.refreshResolvedMarkdown(context);
		this.panel.webview.html = this.renderHtml(context);
	}

	private async refreshResolvedMarkdown(context: ActiveMrContext): Promise<void> {
		const bodies: string[] = [context.mr.description ?? ''];
		for (const discussion of context.discussions ?? []) {
			for (const note of discussion.notes) {
				if (!note.system && note.body) {
					bodies.push(note.body);
				}
			}
		}
		try {
			const client = this.service.requireClient();
			this.markdownInstanceUrl = client.instanceUrl;
			this.resolvedMarkdown = await resolveMarkdownBodies(bodies, client, context.projectId);
		} catch {
			this.resolvedMarkdown = new Map();
			this.markdownInstanceUrl = originFromUrl(context.mr.web_url);
		}
	}

	reveal(): void {
		this.panel?.reveal(this.panel.viewColumn ?? vscode.ViewColumn.One, false);
	}

	get isOpen(): boolean {
		return this.panel !== undefined;
	}

	private async handleMessage(msg: Record<string, unknown>): Promise<void> {
		const ctx = this.current;
		if (!ctx) {
			return;
		}
		const type = msg.type as string;

		try {
			switch (type) {
				case 'refresh':
					await this.callbacks.reload();
					return;
				case 'checkout':
					await vscode.commands.executeCommand('gitlabMergeRequests.checkout');
					return;
				case 'reviewFiles':
					await vscode.commands.executeCommand('gitlabMergeRequests.openFirstChange');
					return;
				case 'approve':
					await vscode.commands.executeCommand('gitlabMergeRequests.approve');
					return;
				case 'unapprove':
					await vscode.commands.executeCommand('gitlabMergeRequests.unapprove');
					return;
				case 'openWeb':
					await vscode.env.openExternal(vscode.Uri.parse(ctx.mr.web_url));
					return;
				case 'openExternal': {
					const url = String(msg.url ?? '');
					if (url) {
						await vscode.env.openExternal(vscode.Uri.parse(url));
					}
					return;
				}
				case 'copyLink':
					await vscode.env.clipboard.writeText(ctx.mr.web_url);
					void vscode.window.showInformationMessage('Merge request link copied');
					return;
				case 'copyContext':
					await vscode.commands.executeCommand('gitlabMergeRequests.copyMrContext');
					return;
				case 'sendThreadToAgent': {
					const discussionId = String(msg.discussionId ?? '');
					const discussion = (ctx.discussions ?? []).find((d) => d.id === discussionId);
					if (!discussion) {
						void vscode.window.showWarningMessage('Review thread not found');
						return;
					}
					await openAgentWithPrompt(formatReviewThreadAgentPrompt(ctx, discussion));
					return;
				}
				case 'sendAllReviewsToAgent':
					await openAgentWithPrompt(formatAllReviewThreadsAgentPrompt(ctx));
					return;
				case 'openFile':
					await vscode.commands.executeCommand(
						'gitlabMergeRequests.openFileByPath',
						msg.path as string,
						typeof msg.line === 'number' ? msg.line : undefined,
					);
					return;
				case 'openCommit':
					await vscode.commands.executeCommand(
						'gitlabMergeRequests.openCommitBySha',
						String(msg.sha ?? ''),
					);
					return;
				case 'merge':
					await this.mergeWithMethod(ctx, msg.method as 'merge' | 'squash' | 'rebase_merge');
					return;
				case 'comment':
					await this.postComment(ctx, String(msg.body ?? ''));
					return;
				case 'setState':
					await this.setState(ctx, msg.state as 'close' | 'reopen');
					return;
				case 'editTitle':
					await this.editTitle(ctx);
					return;
				case 'saveDescription': {
					const body = String(msg.body ?? '');
					await this.service.initialize();
					await this.service.updateMergeRequest(ctx.projectId, ctx.mr.iid, { description: body });
					await this.callbacks.reload();
					return;
				}
				case 'copyDescription':
					await vscode.env.clipboard.writeText(ctx.mr.description ?? '');
					void vscode.window.showInformationMessage('Description copied');
					return;
				case 'generateDescription':
					await this.runGenerateDescription(ctx);
					return;
				case 'cancelGenerateDescription':
					this.generateCts?.cancel();
					this.generateCts = undefined;
					void this.panel?.webview.postMessage({ type: 'generateDescriptionDone' });
					return;
				case 'editReviewers':
					await this.editUsers(ctx, 'reviewer');
					return;
				case 'editAssignees':
					await this.editUsers(ctx, 'assignee');
					return;
				case 'editLabels':
					await this.editLabels(ctx);
					return;
				case 'editMilestone':
					await this.editMilestone(ctx);
					return;
				case 'resolveThread':
					await this.service.initialize();
					await this.service.resolveDiscussion(
						ctx.projectId,
						ctx.mr.iid,
						String(msg.discussionId),
						Boolean(msg.resolved),
					);
					await this.callbacks.reload();
					return;
				case 'replyThread':
					await this.service.initialize();
					await this.service.addDiscussionNote(
						ctx.projectId,
						ctx.mr.iid,
						String(msg.discussionId),
						String(msg.body ?? ''),
					);
					await this.callbacks.reload();
					return;
				case 'compareLineChange':
					await this.handleCompareLineChange(ctx, String(msg.discussionId ?? ''), Number(msg.noteId));
					return;
				default:
					return;
			}
		} catch (err) {
			void vscode.window.showErrorMessage(`GitLab: ${errorMessage(err)}`);
		}
	}

	private async handleCompareLineChange(
		ctx: ActiveMrContext,
		discussionId: string,
		noteId: number,
	): Promise<void> {
		if (!discussionId || !Number.isFinite(noteId)) {
			return;
		}

		const cached = this.lineChangeCompareHtml.get(noteId);
		if (cached) {
			void this.panel?.webview.postMessage({
				type: 'compareLineChangeResult',
				noteId,
				html: cached,
			});
			return;
		}

		const discussion = (ctx.discussions ?? []).find((d) => d.id === discussionId);
		const systemNote = discussion?.notes.find((n) => n.id === noteId && n.system);
		if (!discussion || !systemNote) {
			void this.panel?.webview.postMessage({
				type: 'compareLineChangeResult',
				noteId,
				error: 'Line-change note not found',
			});
			return;
		}

		const anchor = discussion.notes.find((n) => !n.system && n.position) ?? discussion.notes.find((n) => !n.system);
		const position = anchor?.position ?? systemNote.position;

		try {
			await this.service.initialize();
			const client = this.service.requireClient();
			const snippet = await fetchLineChangeCompare(client, ctx.projectId, ctx.mr.iid, systemNote, position);
			const html = snippet
				? renderLineChangeCompareDiff(snippet)
				: '<div class="line-change-compare-empty">No line changes to compare.</div>';
			this.lineChangeCompareHtml.set(noteId, html);
			void this.panel?.webview.postMessage({ type: 'compareLineChangeResult', noteId, html });
		} catch (err) {
			void this.panel?.webview.postMessage({
				type: 'compareLineChangeResult',
				noteId,
				error: errorMessage(err),
			});
		}
	}

	private async mergeWithMethod(ctx: ActiveMrContext, method: 'merge' | 'squash' | 'rebase_merge'): Promise<void> {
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

	private async postComment(ctx: ActiveMrContext, body: string): Promise<void> {
		if (!body.trim()) {
			return;
		}
		await this.service.initialize();
		await this.service.addComment(ctx.projectId, ctx.mr.iid, body);
		await this.callbacks.reload();
	}

	private async setState(ctx: ActiveMrContext, state: 'close' | 'reopen'): Promise<void> {
		await this.service.initialize();
		await this.service.updateMergeRequest(ctx.projectId, ctx.mr.iid, { state_event: state });
		await this.callbacks.reload();
	}

	private async editTitle(ctx: ActiveMrContext): Promise<void> {
		const title = await vscode.window.showInputBox({
			prompt: 'Merge request title',
			value: ctx.mr.title,
			ignoreFocusOut: true,
		});
		if (title === undefined || title === ctx.mr.title) {
			return;
		}
		await this.service.initialize();
		await this.service.updateMergeRequest(ctx.projectId, ctx.mr.iid, { title });
		await this.callbacks.reload();
	}

	private async editUsers(ctx: ActiveMrContext, role: 'reviewer' | 'assignee'): Promise<void> {
		await this.service.initialize();
		const members = await this.service.listMembers(ctx.projectId);
		if (!members.length) {
			void vscode.window.showWarningMessage('No project members available');
			return;
		}
		const currentIds = new Set(
			(role === 'reviewer' ? ctx.mr.reviewers : ctx.mr.assignees).map((u) => u.id),
		);
		const picks = await vscode.window.showQuickPick(
			members.map((m) => ({
				label: m.name || m.username,
				description: `@${m.username}`,
				picked: currentIds.has(m.id),
				id: m.id,
			})),
			{
				canPickMany: true,
				placeHolder: role === 'reviewer' ? 'Select reviewers' : 'Select assignees',
			},
		);
		if (!picks) {
			return;
		}
		const ids = picks.map((p) => p.id);
		await this.service.updateMergeRequest(
			ctx.projectId,
			ctx.mr.iid,
			role === 'reviewer' ? { reviewer_ids: ids } : { assignee_ids: ids },
		);
		await this.callbacks.reload();
	}

	private async editLabels(ctx: ActiveMrContext): Promise<void> {
		await this.service.initialize();
		const labels = await this.service.listLabels(ctx.projectId);
		if (!labels.length) {
			void vscode.window.showWarningMessage('No project labels available');
			return;
		}
		const current = new Set(ctx.mr.labels);
		const picks = await vscode.window.showQuickPick(
			labels.map((l) => ({ label: l.name, description: l.description ?? undefined, picked: current.has(l.name) })),
			{ canPickMany: true, placeHolder: 'Select labels' },
		);
		if (!picks) {
			return;
		}
		await this.service.updateMergeRequest(ctx.projectId, ctx.mr.iid, {
			labels: picks.map((p) => p.label).join(','),
		});
		await this.callbacks.reload();
	}

	private async runGenerateDescription(ctx: ActiveMrContext): Promise<void> {
		this.generateCts?.cancel();
		this.generateCts = new vscode.CancellationTokenSource();
		const token = this.generateCts.token;
		try {
			const description = await generateMrDescription(ctx, token);
			if (token.isCancellationRequested) {
				return;
			}
			if (description) {
				void this.panel?.webview.postMessage({ type: 'descriptionGenerated', body: description });
			} else {
				void this.panel?.webview.postMessage({ type: 'generateDescriptionDone' });
			}
		} finally {
			this.generateCts = undefined;
		}
	}

	private async editMilestone(ctx: ActiveMrContext): Promise<void> {
		await this.service.initialize();
		const milestones = await this.service.listMilestones(ctx.projectId);
		const picked = await vscode.window.showQuickPick(
			[
				{ label: 'No milestone', id: null as number | null },
				...milestones.map((m) => ({ label: m.title, id: m.id as number | null })),
			],
			{ placeHolder: 'Select milestone' },
		);
		if (!picked) {
			return;
		}
		await this.service.updateMergeRequest(ctx.projectId, ctx.mr.iid, { milestone_id: picked.id });
		await this.callbacks.reload();
	}

	private renderHtml(ctx: ActiveMrContext): string {
		const mr = ctx.mr;
		const stateBadge = badgeFor(mr);
		const gitlabOrigin = originFromUrl(mr.web_url) || this.markdownInstanceUrl;
		const md = (value: string) => {
			const prepared = applyResolvedMarkdown(value, this.resolvedMarkdown, gitlabOrigin, ctx.projectId);
			return marked.parse(prepared, { async: false }) as string;
		};

		const timeline = buildTimeline(ctx);

		const jobs = ctx.jobs ?? [];
		const succeeded = jobs.filter((j) => j.status === 'success').length;
		const failed = jobs.filter((j) => j.status === 'failed' && !j.allow_failure).length;
		const checksSummary = jobs.length
			? failed > 0
				? `${failed} failing check${failed === 1 ? '' : 's'}`
				: `${succeeded} successful check${succeeded === 1 ? '' : 's'}`
			: ctx.pipeline
				? `Pipeline ${ctx.pipeline.status}`
				: 'No pipeline';
		const checksIcon = failed > 0 ? '&#10007;' : jobs.length ? '&#10003;' : '&#8226;';

		const conflictText = mr.has_conflicts
			? 'This branch has conflicts that must be resolved.'
			: 'This branch has no conflicts with the target branch.';

		const canMerge = mr.state === 'opened' && !mr.has_conflicts;
		const approvedBy = ctx.approvals?.approved_by ?? [];
		const userApproved = approvedBy.some((a) => a.user.username === this.service.username);
		const rawDescription = mr.description ?? '';

		const ext = this.extensionContext;
		const sparkleIcon = codicon(ext, 'sparkle');
		const stopIcon = codicon(ext, 'stop-circle');
		const checkIcon = codicon(ext, 'check');
		const syncIcon = codicon(ext, 'sync');
		const commitIcon = codicon(ext, 'git-commit');
		const sparkleAgentIcon = sparkleIcon;

		const icons = { checkIcon, syncIcon, commitIcon, sparkleIcon: sparkleAgentIcon };
		const headSha = mr.diff_refs?.head_sha || mr.sha;
		const webview = this.panel!.webview;
		const mermaidBootUri = webview.asWebviewUri(
			vscode.Uri.joinPath(this.extensionContext.extensionUri, 'dist', 'mermaidBoot.js'),
		);
		const cspSource = webview.cspSource;

		// Chronological feed (GitLab Overview + GH PR overview): commits, system
		// activity, and discussion threads interleaved by time. Line-addressed
		// "changed this line" notes stay on their review thread (Outdated), not
		// as a spam of top-level timeline rows.
		const openReviewCount = (ctx.discussions ?? []).filter((d) => {
			const notes = d.notes.filter((n) => !n.system);
			const isDiff = notes.some((n) => Boolean(n.position) || n.type === 'DiffNote');
			const resolvable = notes.find((n) => n.resolvable);
			return isDiff && resolvable && !resolvable.resolved;
		}).length;

		const promptAllHtml =
			openReviewCount > 0
				? `<div class="prompt-all-agent">
      <button type="button" class="icon-btn" onclick="post('sendAllReviewsToAgent')" title="Prompt all open review comments with Agent" aria-label="Prompt all open review comments with Agent">${sparkleAgentIcon}</button>
      <span class="label">Prompt for all open review comments with Agent (${openReviewCount})</span>
      <button type="button" class="secondary" onclick="post('sendAllReviewsToAgent')">Send to Agent</button>
    </div>`
				: '';

		const timelineHtmlWithIcons =
			promptAllHtml +
			timeline
				.map((entry) =>
					renderTimelineEntry(entry, md, icons, gitlabOrigin, ctx.changes, headSha),
				)
				.join('');

		return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline' ${cspSource}; script-src 'unsafe-inline' ${cspSource}; img-src https: http: data: ${cspSource}; font-src ${cspSource} data:;" />
<style>
:root {
  --accent: #FC6D26;
  --fg: var(--vscode-editor-foreground);
  --muted: var(--vscode-descriptionForeground);
  --border: var(--vscode-panel-border, rgba(128,128,128,0.35));
  --codeBg: var(--vscode-textCodeBlock-background);
  --link: var(--vscode-textLink-foreground);
  --btnBg: var(--vscode-button-background);
  --btnFg: var(--vscode-button-foreground);
  --btnHover: var(--vscode-button-hoverBackground);
  --secBg: var(--vscode-button-secondaryBackground);
  --secFg: var(--vscode-button-secondaryForeground);
  --inputBg: var(--vscode-input-background);
  --inputFg: var(--vscode-input-foreground);
  --inputBorder: var(--vscode-input-border, var(--border));
}
* { box-sizing: border-box; }
body {
  font-family: var(--vscode-font-family);
  font-size: var(--vscode-font-size);
  color: var(--fg);
  background: var(--vscode-editor-background);
  margin: 0;
  padding: 0 0 60px;
}
.rail { height: 3px; background: var(--accent); }
.layout {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 260px;
  gap: 28px;
  max-width: 1180px;
  margin: 0 auto;
  padding: 20px 24px;
}
@media (max-width: 900px) { .layout { grid-template-columns: 1fr; } }

h1 { font-size: 1.7rem; font-weight: 600; margin: 0 0 10px; line-height: 1.25; }
h1 .num { color: var(--muted); font-weight: 400; }
.title-row { display: flex; align-items: flex-start; gap: 8px; }

/* Sticky header — collapses title/state when scrolling (GH PR overview parity) */
.sticky-header {
  position: fixed;
  top: 0;
  left: 0;
  right: 0;
  z-index: 200;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 8px 24px;
  background: var(--vscode-editor-background);
  border-bottom: 1px solid var(--border);
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.12);
  transform: translateY(-100%);
  opacity: 0;
  transition: transform 0.2s ease, opacity 0.2s ease;
  pointer-events: none;
}
.sticky-header.visible {
  transform: translateY(0);
  opacity: 1;
  pointer-events: auto;
}
.sticky-header-left {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  flex: 1;
}
.sticky-header .badge {
  flex-shrink: 0;
  padding: 2px 10px;
  font-size: 12px;
  line-height: 18px;
}
.sticky-header-title {
  font-weight: 600;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  min-width: 0;
}
.sticky-header-number {
  flex-shrink: 0;
  color: var(--link);
  white-space: nowrap;
  text-decoration: none;
  cursor: pointer;
}
.sticky-header-number:hover { color: var(--vscode-textLink-activeForeground, var(--link)); }
.sticky-header .icon-btn { flex-shrink: 0; color: var(--fg); }

.icon-btn {
  background: transparent; border: none; color: var(--muted);
  cursor: pointer; padding: 4px; border-radius: 4px;
  display: inline-flex; align-items: center; justify-content: center;
  line-height: 0;
}
.icon-btn:hover { background: var(--vscode-toolbar-hoverBackground, var(--secBg)); color: var(--fg); }
.icon-btn svg { width: 16px; height: 16px; display: block; }
.icon-btn:disabled { opacity: 0.5; cursor: not-allowed; }

.subhead { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; margin-bottom: 14px; color: var(--muted); }
.badge {
  display: inline-flex; align-items: center; gap: 6px;
  padding: 3px 12px; border-radius: 999px; font-size: 0.82rem; font-weight: 600; color: #fff;
}
.badge.open { background: #1aaa55; }
.badge.draft { background: #6e7781; }
.badge.merged { background: #6f42c1; }
.badge.closed { background: #db3b21; }
.avatar { width: 20px; height: 20px; border-radius: 50%; vertical-align: middle; }
code.branch { background: var(--codeBg); padding: 1px 6px; border-radius: 3px; font-family: var(--vscode-editor-font-family); }

.toolbar { display: flex; gap: 8px; flex-wrap: wrap; margin-bottom: 18px; }
button {
  font: inherit; border: none; border-radius: 3px; padding: 5px 12px; cursor: pointer;
  background: var(--btnBg); color: var(--btnFg);
}
button:hover { background: var(--btnHover); }
button.secondary { background: var(--secBg); color: var(--secFg); }
button:disabled { opacity: 0.5; cursor: not-allowed; }
select {
  font: inherit; background: var(--inputBg); color: var(--inputFg);
  border: 1px solid var(--inputBorder); border-radius: 3px; padding: 4px 6px;
}

.card { border: 1px solid var(--border); border-radius: 6px; margin-bottom: 16px; overflow: hidden; }
.card > header {
  background: var(--codeBg); padding: 8px 14px; font-size: 0.88rem; color: var(--muted);
  display: flex; align-items: center; gap: 8px; border-bottom: 1px solid var(--border);
}
.card .body { padding: 14px; }
.card .footer { padding: 8px 14px; border-top: 1px solid var(--border); display: flex; gap: 10px; }
.card .header-actions { display: flex; gap: 2px; opacity: 0; transition: opacity 0.15s; }
.card:hover .header-actions { opacity: 1; }
.hidden { display: none !important; }
.textarea-wrapper {
  position: relative;
  display: flex;
  flex-direction: column;
  border: 1px solid var(--inputBorder);
  border-radius: 4px;
  background: var(--inputBg);
}
.textarea-wrapper textarea {
  width: 100%; min-height: 180px; resize: vertical; font: inherit; line-height: 1.5;
  background: transparent; color: var(--inputFg);
  border: none; border-radius: 4px; padding: 8px 40px 8px 10px; outline: none;
}
.textarea-wrapper .title-action {
  position: absolute; top: 6px; right: 5px;
  border: none; background: none; padding: 4px; border-radius: 4px;
  color: var(--muted); cursor: pointer;
  display: flex; align-items: center; justify-content: center;
}
.textarea-wrapper .title-action:hover {
  background: var(--vscode-toolbar-hoverBackground, var(--secBg));
  color: var(--fg);
}
.textarea-wrapper .title-action svg { width: 16px; height: 16px; display: block; padding: 2px; }
.textarea-wrapper .title-action.hidden { display: none; }
.edit-actions { display: flex; gap: 8px; margin-top: 10px; justify-content: flex-end; }

.md { line-height: 1.6; overflow-wrap: anywhere; }
.md > *:first-child { margin-top: 0; }
.md > *:last-child { margin-bottom: 0; }
.md h1 { font-size: 1.3rem; } .md h2 { font-size: 1.15rem; } .md h3 { font-size: 1rem; }
.md h1, .md h2 { border-bottom: 1px solid var(--border); padding-bottom: 4px; }
.md code { background: var(--codeBg); padding: 0.12em 0.4em; border-radius: 3px; font-family: var(--vscode-editor-font-family); font-size: 0.9em; }
.md pre { background: var(--codeBg); padding: 12px; border-radius: 5px; overflow: auto; }
.md pre code { background: transparent; padding: 0; }
.md .mermaid {
  /* pretty-mermaid tokyo-night / tokyo-night-light (boot script sets bg) */
  background: #1a1b26;
  border: 1px solid var(--border);
  border-radius: 6px;
  padding: 14px 16px;
  margin: 0.8em 0;
  overflow: auto;
  text-align: center;
}
body.vscode-light .md .mermaid,
body[data-vscode-theme-kind="vscode-light"] .md .mermaid { background: #d5d6db; }
.md .mermaid svg { max-width: 100%; height: auto; }
.md blockquote { margin: 0.7em 0; padding-left: 12px; border-left: 3px solid var(--accent); color: var(--muted); }
.md table { border-collapse: collapse; margin: 0.7em 0; }
.md th, .md td { border: 1px solid var(--border); padding: 5px 9px; text-align: left; }
.md th { background: var(--codeBg); }
.md a { color: var(--link); }
.md ul, .md ol { padding-left: 1.5em; }
.md img { max-width: 100%; }
.md input[type=checkbox] { margin-right: 6px; }

.timeline-item { display: flex; gap: 10px; align-items: flex-start; padding: 8px 2px; color: var(--muted); font-size: 0.9rem; }
.timeline-item .dot { color: var(--accent); display: inline-flex; align-items: center; margin-top: 2px; }
.timeline-item .dot svg { width: 14px; height: 14px; }
.timeline-item .grow { flex: 1; min-width: 0; overflow-wrap: anywhere; }
.timeline-item .grow a,
.timeline-item a.commit-link,
.timeline-item a.sha {
  color: var(--link);
  text-decoration: none;
  cursor: pointer;
  background: none;
  border: none;
  padding: 0;
  font: inherit;
}
.timeline-item .grow a:hover,
.timeline-item a.commit-link:hover,
.timeline-item a.sha:hover { text-decoration: underline; }
.timeline-item a.sha {
  font-family: var(--vscode-editor-font-family);
  white-space: nowrap;
}
.timeline-item .grow ul,
.timeline-item .grow ol {
  margin: 4px 0 0;
  padding-left: 1.4em;
}
.timeline-item .grow li { margin: 2px 0; }
.timeline-item .grow p { margin: 0; display: inline; }
.timeline-item .grow code {
  font-family: var(--vscode-editor-font-family);
  background: var(--codeBg);
  padding: 0 4px;
  border-radius: 3px;
  font-size: 0.9em;
}
.when { white-space: nowrap; }

.thread-loc {
  background: transparent !important;
  border: none;
  color: var(--link);
  cursor: pointer;
  padding: 0;
  font: inherit;
  text-decoration: none;
  border-radius: 0;
}
.thread-loc:hover,
.thread-loc:focus,
.thread-loc:active {
  background: transparent !important;
  color: var(--link);
  text-decoration: underline;
  outline: none;
}
a, .md a {
  color: var(--link);
  text-decoration: none;
}
a:hover, .md a:hover {
  background: transparent;
  text-decoration: underline;
}
.thread.review-thread { overflow: hidden; }
.thread.review-thread > .body { padding-top: 0; }
.thread.review-thread .comment-diff {
  margin: 0 0 0; border: none; border-bottom: 1px solid var(--border); border-radius: 0;
}
.thread.resolved { opacity: 0.92; }
.thread-summary {
  display: flex; align-items: center; gap: 8px; flex-wrap: wrap;
  padding: 10px 12px; font-size: 0.9rem; color: var(--muted);
  border-bottom: 1px solid var(--border);
}
.thread-summary .file-path { color: var(--fg); font-weight: 500; overflow-wrap: anywhere; }
.thread-summary .spacer { flex: 1; }
.outdated-label, .unresolved-label {
  display: inline-block; padding: 1px 8px; border-radius: 999px;
  font-size: 0.72rem; font-weight: 600; letter-spacing: 0.02em;
}
.outdated-label {
  background: var(--vscode-inputValidation-warningBackground, rgba(217,130,43,0.2));
  color: var(--vscode-inputValidation-warningForeground, #d9822b);
  border: 1px solid var(--vscode-inputValidation-warningBorder, rgba(217,130,43,0.45));
}
.unresolved-label {
  background: var(--vscode-inputValidation-infoBackground, rgba(26,170,85,0.15));
  color: var(--vscode-charts-green, #1aaa55);
  border: 1px solid rgba(26,170,85,0.35);
}
.thread-body.collapsed { display: none; }
.thread-line-change-block {
  margin: 10px 0 0;
  border-top: 1px solid var(--border);
  background: var(--vscode-editor-inactiveSelectionBackground, transparent);
}
.thread-line-change {
  display: flex; align-items: center; flex-wrap: wrap; gap: 6px;
  padding: 8px 10px; font-size: 0.85rem; color: var(--muted);
}
.thread-line-change .grow { flex: 1; min-width: 12rem; }
.thread-line-change .line-change-end {
  display: inline-flex; align-items: center; gap: 10px; margin-left: auto;
}
.thread-line-change a { color: var(--link); text-decoration: none; }
.thread-line-change a:hover { text-decoration: underline; }
.thread-line-change .compare-changes-btn {
  appearance: none; background: none; border: none; padding: 0; margin: 0;
  color: var(--link); font: inherit; cursor: pointer; text-decoration: none;
  display: inline-flex; align-items: center; gap: 4px;
}
.thread-line-change .compare-changes-btn:hover { text-decoration: underline; }
.thread-line-change .compare-changes-btn .chevron {
  display: inline-block; font-size: 0.75em; line-height: 1;
  transition: transform 0.12s ease;
}
.thread-line-change .compare-changes-btn[aria-expanded="true"] .chevron {
  transform: rotate(180deg);
}
.line-change-compare {
  margin: 0 10px 10px;
  border: 1px solid var(--border);
  border-radius: 4px;
  overflow: auto;
  background: var(--vscode-editor-background);
  color: var(--vscode-editor-foreground);
  font-family: var(--vscode-editor-font-family), Menlo, Monaco, Consolas, 'Courier New', monospace;
  font-size: 12px;
  line-height: 20px;
}
.line-change-compare.collapsed { display: none; }
.line-change-compare .line {
  display: flex;
  white-space: pre;
  min-height: 20px;
}
.line-change-compare .line.add {
  background-color: var(--vscode-diffEditor-insertedTextBackground, rgba(155, 185, 85, 0.2));
}
.line-change-compare .line.del {
  background-color: var(--vscode-diffEditor-removedTextBackground, rgba(255, 0, 0, 0.2));
}
.line-change-compare .line.context { background-color: transparent; }
.line-change-compare .ln {
  width: 1%; min-width: 50px; padding: 0 10px; text-align: right;
  color: var(--vscode-editorLineNumber-foreground, var(--muted));
  user-select: none; box-sizing: border-box;
}
.line-change-compare .sign {
  user-select: none; padding-right: 5px; color: var(--vscode-editor-foreground); opacity: 0.7;
}
.line-change-compare .content {
  flex: 1; padding-right: 8px; overflow-wrap: anywhere; white-space: pre-wrap;
  color: var(--vscode-editor-foreground);
}
.line-change-compare-empty, .line-change-compare-error {
  padding: 8px 10px; font-family: var(--vscode-font-family); font-size: 0.85rem; color: var(--muted);
}
.line-change-compare-error { color: var(--vscode-errorForeground, #db3b21); }
.thread-author {
  display: flex; align-items: center; flex-wrap: wrap; gap: 8px;
  margin: 12px 0 8px; font-size: 0.9rem; color: var(--muted);
}
.thread-author strong { color: var(--fg); }
/* First comment is .thread-author + .md; replies are .thread-note — space both. */
.thread-note {
  margin-top: 16px;
  padding-top: 14px;
  border-top: 1px solid var(--border);
}
.thread-note + .thread-note {
  margin-top: 16px;
}
.thread-note-meta {
  display: flex; align-items: center; gap: 8px;
  font-size: 0.88rem; color: var(--muted); margin-bottom: 6px;
}
.thread-reply {
  margin-top: 14px;
  padding-top: 12px;
  border-top: 1px solid var(--border);
}
.thread-reply textarea {
  width: 100%; min-height: 72px; resize: vertical; font: inherit;
  background: var(--inputBg); color: var(--inputFg);
  border: 1px solid var(--inputBorder); border-radius: 4px; padding: 8px 10px;
}
.thread-reply .actions {
  display: flex; justify-content: space-between; align-items: center;
  gap: 8px; margin-top: 8px; flex-wrap: wrap;
}
.thread-reply .actions-right { display: flex; align-items: center; gap: 8px; margin-left: auto; }
.thread-reply .icon-btn.agent-btn { color: var(--muted); }
.thread-reply .icon-btn.agent-btn:hover { color: var(--fg); }
.prompt-all-agent {
  display: flex; align-items: center; gap: 8px;
  margin: 12px 0 4px; padding: 8px 10px;
  border: 1px solid var(--border); border-radius: 6px;
  background: var(--vscode-editor-inactiveSelectionBackground, transparent);
  font-size: 0.9rem; color: var(--muted);
}
.prompt-all-agent .label { flex: 1; }
.prompt-all-agent .icon-btn { color: var(--muted); }
.prompt-all-agent .icon-btn:hover { color: var(--fg); }

/* Match GitHub PR extension overview diffs (vscode theme tokens). */
.comment-diff {
  border: 1px solid var(--border);
  border-radius: 4px;
  margin: 0 0 12px;
  overflow: auto;
  background: var(--vscode-editor-background);
  color: var(--vscode-editor-foreground);
  font-family: var(--vscode-editor-font-family), Menlo, Monaco, Consolas, 'Courier New', monospace;
  font-size: 12px;
  line-height: 20px;
}
.comment-diff .file {
  padding: 6px 10px;
  background: var(--codeBg);
  border-bottom: 1px solid var(--border);
  color: var(--link);
  cursor: pointer;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  font-family: var(--vscode-font-family);
  font-size: var(--vscode-font-size);
  line-height: 1.4;
}
.comment-diff .file:hover,
.comment-diff .file:focus {
  background: var(--codeBg) !important;
  text-decoration: underline;
}
.comment-diff .line {
  display: flex;
  white-space: pre;
  min-height: 20px;
}
.comment-diff .line.add {
  background-color: var(--vscode-diffEditor-insertedTextBackground, rgba(155, 185, 85, 0.2));
}
.comment-diff .line.del {
  background-color: var(--vscode-diffEditor-removedTextBackground, rgba(255, 0, 0, 0.2));
}
.comment-diff .line.context {
  background-color: transparent;
}
.comment-diff .ln {
  width: 1%;
  min-width: 50px;
  padding: 0 10px;
  text-align: right;
  color: var(--vscode-editorLineNumber-foreground, var(--muted));
  user-select: none;
  box-sizing: border-box;
}
.comment-diff .sign {
  user-select: none;
  padding-right: 5px;
  color: var(--vscode-editor-foreground);
  opacity: 0.7;
}
.comment-diff .content {
  flex: 1;
  padding-right: 8px;
  overflow-wrap: anywhere;
  white-space: pre-wrap;
  color: var(--vscode-editor-foreground);
}

.status-box, .merge-box { border: 1px solid var(--border); border-radius: 6px; padding: 12px 14px; margin-bottom: 14px; }
.status-row { display: flex; align-items: center; gap: 10px; }
.status-row .grow { flex: 1; }
.jobs { margin-top: 10px; border-top: 1px solid var(--border); padding-top: 10px; display: none; }
.jobs.show { display: block; }
.job { display: flex; gap: 10px; padding: 3px 0; font-size: 0.88rem; }
.job .name { flex: 1; }
.ok { color: #1aaa55; display: inline-flex; align-items: center; gap: 4px; }
.ok svg { width: 14px; height: 14px; }
.bad { color: #db3b21; } .warn { color: #d9822b; }

textarea {
  width: 100%; min-height: 90px; resize: vertical; font: inherit;
  background: var(--inputBg); color: var(--inputFg);
  border: 1px solid var(--inputBorder); border-radius: 4px; padding: 8px 10px;
}
.comment-actions { display: flex; justify-content: space-between; margin-top: 8px; gap: 8px; }

aside section { margin-bottom: 20px; }
aside h3 {
  font-size: 0.82rem; text-transform: none; margin: 0 0 6px;
  display: flex; align-items: center; justify-content: space-between;
  border-bottom: 1px solid var(--border); padding-bottom: 5px; font-weight: 600;
}
aside .value { font-size: 0.88rem; color: var(--muted); }
aside .chip {
  display: inline-block; padding: 2px 9px; border-radius: 999px;
  font-size: 0.78rem; margin: 2px 4px 2px 0; background: var(--secBg); color: var(--secFg);
}
aside .person { display: flex; align-items: center; gap: 6px; margin: 4px 0; color: var(--fg); font-size: 0.88rem; }
</style>
</head>
<body>
<div class="sticky-header" id="stickyHeader" inert>
  <div class="sticky-header-left">
    <span class="badge ${stateBadge.cls}">${stateBadge.label}</span>
    <span class="sticky-header-title">${escapeHtml(mr.title)}</span>
    <a class="sticky-header-number" href="${escapeAttr(mr.web_url)}" title="${escapeAttr(mr.web_url)}">!${mr.iid}</a>
    ${iconButton(ext, { name: 'copy', title: 'Copy link', onclick: "post('copyLink')" })}
  </div>
</div>
<div class="rail"></div>
<div class="layout">
<main>
  <div class="title-row" id="mrTitle">
    <h1>${escapeHtml(mr.title)} <span class="num">!${mr.iid}</span></h1>
    ${iconButton(ext, { name: 'edit', title: 'Edit title', onclick: "post('editTitle')" })}
    ${iconButton(ext, { name: 'copy', title: 'Copy link', onclick: "post('copyLink')" })}
  </div>

  <div class="subhead">
    <span class="badge ${stateBadge.cls}">${stateBadge.label}</span>
    ${avatarImg(mr.author.avatar_url)}
    <span><strong>${escapeHtml(mr.author.username)}</strong> wants to merge
      ${ctx.commits?.length ?? 0} commit${(ctx.commits?.length ?? 0) === 1 ? '' : 's'} into
      <code class="branch">${escapeHtml(mr.target_branch)}</code> from
      <code class="branch">${escapeHtml(mr.source_branch)}</code>
    </span>
  </div>

  <div class="toolbar">
    <button onclick="post('checkout')">Checkout</button>
    <button class="secondary" onclick="post('refresh')">Refresh</button>
    <button class="secondary" onclick="post('reviewFiles')">Review files (${ctx.changes?.length ?? 0})</button>
    <button class="secondary" onclick="post('${userApproved ? 'unapprove' : 'approve'}')">${userApproved ? 'Revoke approval' : 'Approve'}</button>
    <button class="secondary" onclick="post('openWeb')">Open on GitLab</button>
    <button class="secondary" onclick="post('copyContext')">Copy context for agent</button>
  </div>

  <div class="card" id="descCard">
    <header>
      ${avatarImg(mr.author.avatar_url)}
      <strong>${escapeHtml(mr.author.username)}</strong> commented ${relativeTime(mr.created_at)}
      <span style="flex:1"></span>
      <span class="header-actions">
        ${iconButton(ext, { name: 'quote', title: 'Quote reply', onclick: 'quoteDescription()' })}
        ${iconButton(ext, { name: 'copy', title: 'Copy description', onclick: "post('copyDescription')" })}
        ${iconButton(ext, { name: 'edit', title: 'Edit description', onclick: 'startEditDescription()' })}
      </span>
    </header>
    <div class="body md" id="descView">${md(rawDescription.trim() || '_No description provided._')}</div>
    <div class="body desc-edit hidden" id="descEdit">
      <div class="textarea-wrapper">
        <textarea id="descTextarea">${escapeHtml(rawDescription)}</textarea>
        <button type="button" id="generateDescBtn" class="title-action" title="Generate description" aria-label="Generate description" onclick="generateDescription()">${sparkleIcon}</button>
        <button type="button" id="cancelGenerateDescBtn" class="title-action hidden" title="Cancel" aria-label="Cancel generate description" onclick="cancelGenerateDescription()">${stopIcon}</button>
      </div>
      <div class="edit-actions">
        <button class="secondary" id="cancelDescBtn" onclick="cancelEditDescription()">Cancel</button>
        <button id="saveDescBtn" onclick="saveDescription()">Save</button>
      </div>
    </div>
    <div class="footer">
      <button class="secondary" onclick="post('openWeb')">Open in Web</button>
      <button class="secondary" onclick="post('copyContext')">Open in Cursor</button>
    </div>
  </div>

  ${timelineHtmlWithIcons}

  <div class="status-box">
    <div class="status-row">
      <span class="${failed > 0 ? 'bad' : 'ok'}">${checksIcon}</span>
      <span class="grow">${escapeHtml(checksSummary)}</span>
      ${jobs.length ? '<button class="secondary" onclick="toggleJobs()" id="jobsBtn">Show</button>' : ''}
    </div>
    <div class="jobs" id="jobs">
      ${jobs
			.map(
				(j) =>
					`<div class="job"><span class="${jobClass(j)}">${jobIcon(j)}</span><span class="name">${escapeHtml(j.stage)} / ${escapeHtml(j.name)}</span><span class="when">${escapeHtml(j.status)}</span></div>`,
			)
			.join('')}
    </div>
    <div class="status-row" style="margin-top:10px;">
      <span class="${mr.has_conflicts ? 'bad' : 'ok'}">${mr.has_conflicts ? '&#10007;' : '&#10003;'}</span>
      <span class="grow">${conflictText}</span>
    </div>
    ${
			approvedBy.length
				? `<div class="status-row" style="margin-top:10px;"><span class="ok">&#10003;</span><span class="grow">Approved by ${approvedBy
						.map((a) => `@${escapeHtml(a.user.username)}`)
						.join(', ')}</span></div>`
				: ''
		}
  </div>

  <div class="merge-box">
    <div class="status-row">
      <button ${canMerge ? '' : 'disabled'} onclick="mergeNow()">Merge MR</button>
      <span>using method</span>
      <select id="mergeMethod">
        <option value="merge">Create Merge Commit</option>
        <option value="squash">Squash and Merge</option>
        <option value="rebase_merge">Rebase and Merge</option>
      </select>
    </div>
  </div>

  <div class="card">
    <div class="body">
      <textarea id="commentBody" placeholder="Leave a comment"></textarea>
      <div class="comment-actions">
        <button class="secondary" onclick="post('setState', { state: '${mr.state === 'closed' ? 'reopen' : 'close'}' })">
          ${mr.state === 'closed' ? 'Reopen Merge Request' : 'Close Merge Request'}
        </button>
        <button onclick="submitComment()">Comment</button>
      </div>
    </div>
  </div>
</main>

<aside>
  <section>
    <h3>Reviewers ${iconButton(ext, { name: 'settings-gear', title: 'Edit reviewers', onclick: "post('editReviewers')" })}</h3>
    ${peopleList(mr.reviewers, 'No reviewers')}
  </section>
  <section>
    <h3>Assignees ${iconButton(ext, { name: 'settings-gear', title: 'Edit assignees', onclick: "post('editAssignees')" })}</h3>
    ${peopleList(mr.assignees, 'No one assigned')}
  </section>
  <section>
    <h3>Labels ${iconButton(ext, { name: 'settings-gear', title: 'Edit labels', onclick: "post('editLabels')" })}</h3>
    ${
			mr.labels.length
				? mr.labels.map((l) => `<span class="chip">${escapeHtml(l)}</span>`).join('')
				: '<div class="value">None yet</div>'
		}
  </section>
  <section>
    <h3>Milestone ${iconButton(ext, { name: 'settings-gear', title: 'Edit milestone', onclick: "post('editMilestone')" })}</h3>
    <div class="value">${mr.milestone ? escapeHtml(mr.milestone.title) : 'No milestone'}</div>
  </section>
  <section>
    <h3>Source</h3>
    <div class="value">${escapeHtml(ctx.projectPath)}</div>
    <div class="value" style="margin-top:6px;">${escapeHtml(mr.source_branch)} &rarr; ${escapeHtml(mr.target_branch)}</div>
  </section>
  <section>
    <h3>Changed files</h3>
    <div class="value">
      ${
			(ctx.changes ?? [])
				.slice(0, 40)
				.map(
					(c) =>
						`<div><button class="thread-loc" data-path="${escapeAttr(c.new_path || c.old_path)}">${escapeHtml(
							c.new_path || c.old_path,
						)}</button></div>`,
				)
				.join('') || 'None'
		}
    </div>
  </section>
</aside>
</div>

<script>
const vscode = acquireVsCodeApi();
const descRaw = ${JSON.stringify(rawDescription)};
function post(type, extra) { vscode.postMessage(Object.assign({ type }, extra || {})); }

(function setupStickyHeader() {
  const title = document.getElementById('mrTitle');
  const sticky = document.getElementById('stickyHeader');
  if (!title || !sticky || typeof IntersectionObserver === 'undefined') return;
  const observer = new IntersectionObserver(
    ([entry]) => {
      const stuck = !entry.isIntersecting;
      sticky.classList.toggle('visible', stuck);
      if (stuck) sticky.removeAttribute('inert');
      else sticky.setAttribute('inert', '');
    },
    { threshold: 0 },
  );
  observer.observe(title);
})();
function mergeNow() {
  post('merge', { method: document.getElementById('mergeMethod').value });
}
function submitComment() {
  const el = document.getElementById('commentBody');
  const body = el.value.trim();
  if (!body) return;
  post('comment', { body });
  el.value = '';
}
function startEditDescription() {
  document.getElementById('descView').classList.add('hidden');
  document.getElementById('descEdit').classList.remove('hidden');
  document.getElementById('descTextarea').focus();
}
function cancelEditDescription() {
  if (generating) cancelGenerateDescription();
  document.getElementById('descEdit').classList.add('hidden');
  document.getElementById('descView').classList.remove('hidden');
  document.getElementById('descTextarea').value = descRaw;
}
function saveDescription() {
  if (generating) return;
  post('saveDescription', { body: document.getElementById('descTextarea').value });
}
let generating = false;
function setGenerating(on) {
  generating = on;
  const ta = document.getElementById('descTextarea');
  const gen = document.getElementById('generateDescBtn');
  const stop = document.getElementById('cancelGenerateDescBtn');
  const save = document.getElementById('saveDescBtn');
  ta.disabled = on;
  save.disabled = on;
  if (on) {
    gen.classList.add('hidden');
    stop.classList.remove('hidden');
  } else {
    stop.classList.add('hidden');
    gen.classList.remove('hidden');
  }
}
function generateDescription() {
  if (generating) return;
  setGenerating(true);
  post('generateDescription');
}
function cancelGenerateDescription() {
  post('cancelGenerateDescription');
  setGenerating(false);
}
window.addEventListener('message', (event) => {
  const msg = event.data || {};
  if (msg.type === 'descriptionGenerated') {
    document.getElementById('descTextarea').value = msg.body || '';
    setGenerating(false);
  } else if (msg.type === 'generateDescriptionDone') {
    setGenerating(false);
  } else if (msg.type === 'compareLineChangeResult') {
    const panel = document.querySelector('[data-compare-panel="' + msg.noteId + '"]');
    const btn = document.querySelector('[data-compare-toggle="' + msg.noteId + '"]');
    if (!panel) return;
    if (msg.error) {
      panel.innerHTML = '<div class="line-change-compare-error">' + String(msg.error) + '</div>';
    } else {
      panel.innerHTML = msg.html || '<div class="line-change-compare-empty">No line changes to compare.</div>';
    }
    panel.classList.remove('collapsed');
    panel.removeAttribute('hidden');
    if (btn) btn.setAttribute('aria-expanded', 'true');
  }
});
function quoteDescription() {
  const source = document.getElementById('descEdit').classList.contains('hidden')
    ? descRaw
    : document.getElementById('descTextarea').value;
  if (!source.trim()) return;
  const quoted = source.split('\\n').map((line) => '> ' + line).join('\\n');
  const box = document.getElementById('commentBody');
  box.value = box.value.trim() ? box.value.trim() + '\\n\\n' + quoted : quoted;
  box.focus();
}
function toggleJobs() {
  const jobs = document.getElementById('jobs');
  const btn = document.getElementById('jobsBtn');
  jobs.classList.toggle('show');
  btn.textContent = jobs.classList.contains('show') ? 'Hide' : 'Show';
}
function replyToThread(discussionId) {
  const ta = document.querySelector('textarea[data-reply-for="' + discussionId + '"]');
  if (!ta) return;
  const body = ta.value.trim();
  if (!body) return;
  post('replyThread', { discussionId, body });
  ta.value = '';
  ta.disabled = true;
}
document.addEventListener('click', (e) => {
  const sendAgent = e.target.closest('[data-send-agent]');
  if (sendAgent && sendAgent.dataset.sendAgent) {
    post('sendThreadToAgent', { discussionId: sendAgent.dataset.sendAgent });
    return;
  }
  const compareToggle = e.target.closest('[data-compare-toggle]');
  if (compareToggle && compareToggle.dataset.compareToggle) {
    e.preventDefault();
    const noteId = compareToggle.dataset.compareToggle;
    const discussionId = compareToggle.dataset.discussionId || '';
    const panel = document.querySelector('[data-compare-panel="' + noteId + '"]');
    if (!panel) return;
    const expanded = compareToggle.getAttribute('aria-expanded') === 'true';
    if (expanded) {
      panel.classList.add('collapsed');
      panel.setAttribute('hidden', '');
      compareToggle.setAttribute('aria-expanded', 'false');
      return;
    }
    if (panel.innerHTML.trim()) {
      panel.classList.remove('collapsed');
      panel.removeAttribute('hidden');
      compareToggle.setAttribute('aria-expanded', 'true');
      return;
    }
    panel.innerHTML = '<div class="line-change-compare-empty">Loading…</div>';
    panel.classList.remove('collapsed');
    panel.removeAttribute('hidden');
    post('compareLineChange', { discussionId, noteId: Number(noteId) });
    return;
  }
  const toggle = e.target.closest('[data-toggle-thread]');
  if (toggle && toggle.dataset.toggleThread) {
    const id = toggle.dataset.toggleThread;
    const body = document.querySelector('[data-thread-body="' + id + '"]');
    if (body) {
      const collapsed = body.classList.toggle('collapsed');
      toggle.textContent = collapsed ? 'Show' : 'Hide';
    }
    return;
  }
  const replySubmit = e.target.closest('[data-reply-submit]');
  if (replySubmit && replySubmit.dataset.replySubmit) {
    replyToThread(replySubmit.dataset.replySubmit);
    return;
  }
  const commitLink = e.target.closest('[data-commit]');
  if (commitLink && commitLink.dataset.commit) {
    e.preventDefault();
    post('openCommit', { sha: commitLink.dataset.commit });
    return;
  }
  const anchor = e.target.closest('a[href]');
  if (anchor && anchor.getAttribute('href') && anchor.getAttribute('href') !== '#' && !anchor.classList.contains('thread-loc')) {
    e.preventDefault();
    post('openExternal', { url: anchor.href });
    return;
  }
  const loc = e.target.closest('.thread-loc');
  if (loc && loc.dataset.path) {
    const line = loc.dataset.line ? Number(loc.dataset.line) : undefined;
    post('openFile', { path: loc.dataset.path, line });
    return;
  }
  const resolve = e.target.closest('[data-resolve]');
  if (resolve) {
    post('resolveThread', {
      discussionId: resolve.dataset.resolve,
      resolved: resolve.dataset.resolved !== 'true',
    });
  }
});
</script>
<script src="${mermaidBootUri}"></script>
</body>
</html>`;
	}
}

function peopleList(users: Array<{ username: string; name: string; avatar_url?: string }>, empty: string): string {
	if (!users.length) {
		return `<div class="value">${empty}</div>`;
	}
	return users
		.map((u) => `<div class="person">${avatarImg(u.avatar_url)}<span>${escapeHtml(u.name || u.username)}</span></div>`)
		.join('');
}

function avatarImg(url?: string): string {
	if (!url) {
		return '<span class="avatar" style="display:inline-block;background:var(--secBg);"></span>';
	}
	return `<img class="avatar" src="${escapeAttr(url)}" alt="" />`;
}

function badgeFor(mr: { state: string; draft: boolean }): { cls: string; label: string } {
	if (mr.state === 'merged') {
		return { cls: 'merged', label: 'Merged' };
	}
	if (mr.state === 'closed') {
		return { cls: 'closed', label: 'Closed' };
	}
	if (mr.draft) {
		return { cls: 'draft', label: 'Draft' };
	}
	return { cls: 'open', label: 'Open' };
}

function jobClass(job: GitLabJob): string {
	if (job.status === 'success') {
		return 'ok';
	}
	if (job.status === 'failed') {
		return job.allow_failure ? 'warn' : 'bad';
	}
	return 'warn';
}

function jobIcon(job: GitLabJob): string {
	if (job.status === 'success') {
		return '&#10003;';
	}
	if (job.status === 'failed') {
		return '&#10007;';
	}
	return '&#8226;';
}

function buildTimeline(ctx: ActiveMrContext): TimelineEntry[] {
	const entries: TimelineEntry[] = [];

	// GH-style commit rows (message + short SHA). Prefer these over GitLab's
	// "added N commit" system notes so the feed stays one row per commit.
	for (const commit of ctx.commits ?? []) {
		entries.push({ kind: 'commit', at: Date.parse(commit.authored_date), commit });
	}

	for (const discussion of ctx.discussions ?? []) {
		const userNotes = discussion.notes.filter((n) => !n.system);
		for (const note of discussion.notes) {
			if (!note.system) {
				continue;
			}
			// Skip notes that duplicate commits or belong on a review thread.
			if (isRedundantCommitSystemNote(note.body) || isLineChangeSystemNote(note.body)) {
				continue;
			}
			entries.push({ kind: 'system', at: Date.parse(note.created_at), note });
		}
		if (userNotes.length) {
			entries.push({
				kind: 'discussion',
				at: Date.parse(userNotes[0].created_at),
				discussion,
			});
		}
	}

	return entries.sort((a, b) => a.at - b.at);
}

function isRedundantCommitSystemNote(body: string): boolean {
	const decoded = decodeBasicEntities(body);
	const plain = decoded.replace(/<[^>]+>/g, ' ');
	return /\badded\s+\d+\s+commits?\b/i.test(plain) || /\bpushed\s+to\b/i.test(plain);
}

/** GitLab DiffNote system note when a push modifies a reviewed line. */
function isLineChangeSystemNote(body: string): boolean {
	const decoded = decodeBasicEntities(body);
	const plain = decoded.replace(/<[^>]+>/g, ' ');
	return /\bchanged this line\b/i.test(plain);
}

type OverviewIcons = {
	checkIcon: string;
	syncIcon: string;
	commitIcon: string;
	sparkleIcon: string;
};

function renderTimelineEntry(
	entry: TimelineEntry,
	md: (value: string) => string,
	icons: OverviewIcons,
	gitlabOrigin: string,
	changes: GitLabChange[] | undefined,
	headSha: string,
): string {
	if (entry.kind === 'commit') {
		const c = entry.commit;
		const shaAttr = escapeAttr(c.id);
		return `<div class="timeline-item">
      <span class="dot">${icons.commitIcon}</span>
      <span class="grow"><a class="commit-link" href="#" data-commit="${shaAttr}" title="Open commit diff">${escapeHtml(c.title)}</a></span>
      <a class="sha" href="#" data-commit="${shaAttr}" title="${escapeAttr(c.id)}">${escapeHtml(c.short_id)}</a>
      <span class="when">${relativeTime(c.authored_date)}</span>
    </div>`;
	}

	if (entry.kind === 'system') {
		return `<div class="timeline-item">
      <span class="dot">${icons.checkIcon}</span>
      <span class="grow"><strong>${escapeHtml(entry.note.author.username)}</strong> ${formatSystemNoteBody(entry.note.body, gitlabOrigin)}</span>
      <span class="when">${relativeTime(entry.note.created_at)}</span>
    </div>`;
	}

	return renderDiscussionThread(entry.discussion, md, icons, changes, headSha, gitlabOrigin);
}

function isDiffDiscussion(discussion: GitLabDiscussion): boolean {
	return discussion.notes.some(
		(n) => !n.system && (Boolean(n.position) || n.type === 'DiffNote'),
	);
}

function isDiscussionResolved(discussion: GitLabDiscussion): boolean {
	const resolvable = discussion.notes.find((n) => n.resolvable);
	return Boolean(resolvable?.resolved);
}

function lineChangeNotes(discussion: GitLabDiscussion): GitLabNote[] {
	return discussion.notes.filter((n) => n.system && isLineChangeSystemNote(n.body));
}

/**
 * GH marks review comments Outdated when their position no longer applies to HEAD.
 * GitLab signals the same via "changed this line in version N" DiffNote system notes
 * and/or a position.head_sha that differs from the MR head.
 */
function isDiscussionOutdated(discussion: GitLabDiscussion, headSha: string): boolean {
	if (lineChangeNotes(discussion).length > 0) {
		return true;
	}
	const anchored = discussion.notes.find((n) => !n.system && n.position?.head_sha);
	const noteHead = anchored?.position?.head_sha;
	return Boolean(headSha && noteHead && noteHead !== headSha);
}

function renderDiscussionThread(
	discussion: GitLabDiscussion,
	md: (value: string) => string,
	icons: OverviewIcons,
	changes: GitLabChange[] | undefined,
	headSha: string,
	gitlabOrigin: string,
): string {
	const userNotes = discussion.notes.filter((n) => !n.system);
	if (!userNotes.length) {
		return '';
	}

	const anchor = userNotes.find((n) => n.position) ?? userNotes[0];
	const pos = anchor.position;
	const line = pos?.new_line || pos?.old_line;
	const resolvableNote = userNotes.find((n) => n.resolvable) ?? anchor;
	const resolved = Boolean(resolvableNote.resolved);
	const canResolve = Boolean(resolvableNote.resolvable);
	const discussionId = escapeAttr(discussion.id);
	const isReview = isDiffDiscussion(discussion);
	const outdated = isReview && isDiscussionOutdated(discussion, headSha);

	const filePath = pos?.new_path || pos?.old_path;
	const snippet = pos ? buildCommentDiffSnippet(changes, pos) : undefined;
	const diffHtml = snippet
		? renderCommentDiff(snippet, line)
		: filePath
			? `<div class="comment-diff"><div class="file thread-loc" data-path="${escapeAttr(filePath)}"${
					line ? ` data-line="${line}"` : ''
				} title="Open file diff">${escapeHtml(filePath)}${line ? `:${line}` : ''}</div></div>`
			: '';

	const repliesHtml = userNotes
		.slice(1)
		.map(
			(note) => `<div class="thread-note">
        <div class="thread-note-meta">${avatarImg(note.author.avatar_url)}<strong>${escapeHtml(
					note.author.username,
				)}</strong><span>commented ${relativeTime(note.created_at)}</span></div>
        <div class="md">${md(note.body)}</div>
      </div>`,
		)
		.join('');

	const lineChangeHtml = lineChangeNotes(discussion)
		.map((note) => {
			const body = formatLineChangeSystemNoteBody(note.body, gitlabOrigin);
			const canCompare = Boolean(parseLineChangeCompareRef(note.body));
			const compareBtn = canCompare
				? `<button type="button" class="compare-changes-btn" data-compare-toggle="${note.id}" data-discussion-id="${discussionId}" aria-expanded="false" title="Compare changes"><span class="chevron" aria-hidden="true">▾</span>Compare changes</button>`
				: '';
			return `<div class="thread-line-change-block" data-line-change-note="${note.id}">
        <div class="thread-line-change">
          ${avatarImg(note.author.avatar_url)}
          <strong>${escapeHtml(note.author.name || note.author.username)}</strong>
          <span class="grow">${body}</span>
          <span class="line-change-end">
            <span class="when">${relativeTime(note.created_at)}</span>
            ${compareBtn}
          </span>
        </div>
        <div class="line-change-compare collapsed" data-compare-panel="${note.id}" hidden></div>
      </div>`;
		})
		.join('');

	const resolveLabel = resolved ? 'Unresolve Conversation' : 'Resolve Conversation';
	const resolveActions = canResolve
		? `<button class="secondary" data-resolve="${discussionId}" data-resolved="${resolved}">${resolveLabel}</button>`
		: '<span></span>';

	const resolvedBy = resolvableNote.resolved_by;
	const resolvedMeta =
		resolved && resolvedBy
			? `<span class="ok">${icons.checkIcon} Resolved ${relativeTime(
					resolvableNote.resolved_at || resolvableNote.updated_at,
				)} by ${escapeHtml(resolvedBy.name || resolvedBy.username)}</span>`
			: resolved
				? `<span class="ok">${icons.checkIcon} resolved</span>`
				: '';

	// GH PR overview: review threads sit in the chronological feed; outdated
	// threads show path + Outdated; resolved threads start collapsed.
	if (isReview) {
		const initiallyCollapsed = resolved;
		const summaryBadges = [
			outdated ? '<span class="outdated-label">Outdated</span>' : '',
			!resolved ? '<span class="unresolved-label">Unresolved</span>' : '',
			resolvedMeta,
		]
			.filter(Boolean)
			.join(' ');

		return `<div class="card thread review-thread ${resolved ? 'resolved' : ''} ${
			outdated ? 'outdated' : ''
		}" data-discussion="${discussionId}">
      <div class="thread-summary">
        ${
					filePath
						? `<button class="thread-loc file-path" data-path="${escapeAttr(filePath)}"${
								line ? ` data-line="${line}"` : ''
							}>${escapeHtml(filePath)}</button>`
						: '<span class="file-path">Review thread</span>'
				}
        ${summaryBadges}
        <span class="spacer"></span>
        <button type="button" class="secondary" data-toggle-thread="${discussionId}">${
					initiallyCollapsed ? 'Show' : 'Hide'
				}</button>
      </div>
      <div class="body thread-body ${initiallyCollapsed ? 'collapsed' : ''}" data-thread-body="${discussionId}">
        ${diffHtml}
        <div class="thread-author">
          ${avatarImg(anchor.author.avatar_url)}
          <strong>${escapeHtml(anchor.author.name || anchor.author.username)}</strong>
          <span>@${escapeHtml(anchor.author.username)}</span>
          <span>· ${relativeTime(anchor.created_at)}</span>
        </div>
        <div class="md">${md(anchor.body)}</div>
        ${repliesHtml}
        ${lineChangeHtml}
        <div class="thread-reply">
          <textarea data-reply-for="${discussionId}" placeholder="Reply..."></textarea>
          <div class="actions">
            ${resolveActions}
            <div class="actions-right">
              <button type="button" class="icon-btn agent-btn" data-send-agent="${discussionId}" title="Verify with Agent" aria-label="Verify with Agent">${icons.sparkleIcon}</button>
              <button type="button" data-reply-submit="${discussionId}">Reply</button>
            </div>
          </div>
        </div>
      </div>
    </div>`;
	}

	return `<div class="card thread ${resolved ? 'resolved' : ''}" data-discussion="${discussionId}">
    <header>
      ${avatarImg(anchor.author.avatar_url)}
      <strong>${escapeHtml(anchor.author.username)}</strong> commented ${relativeTime(anchor.created_at)}
      ${resolvedMeta}
      <span style="flex:1"></span>
      <button type="button" class="icon-btn agent-btn" data-send-agent="${discussionId}" title="Verify with Agent" aria-label="Verify with Agent">${icons.sparkleIcon}</button>
    </header>
    <div class="body">
      <div class="md">${md(anchor.body)}</div>
      ${repliesHtml}
      <div class="thread-reply">
        <textarea data-reply-for="${discussionId}" placeholder="Reply..."></textarea>
        <div class="actions">
          ${resolveActions}
          <div class="actions-right">
            <button type="button" class="icon-btn agent-btn" data-send-agent="${discussionId}" title="Verify with Agent" aria-label="Verify with Agent">${icons.sparkleIcon}</button>
            <button type="button" data-reply-submit="${discussionId}">Reply</button>
          </div>
        </div>
      </div>
    </div>
  </div>`;
}

function renderCommentDiff(snippet: DiffSnippet, revealLine?: number | null): string {
	const rows = renderDiffLines(snippet);
	const lineAttr = revealLine ? ` data-line="${revealLine}"` : '';
	return `<div class="comment-diff">
    <div class="file thread-loc" data-path="${escapeAttr(snippet.filePath)}"${lineAttr} title="Open file diff">${escapeHtml(snippet.filePath)}</div>
    ${rows}
  </div>`;
}

/** Mini +/- panel under GitLab's "Compare changes" (no file header). */
function renderLineChangeCompareDiff(snippet: DiffSnippet): string {
	return renderDiffLines(snippet);
}

function renderDiffLines(snippet: DiffSnippet): string {
	return snippet.lines
		.map((line) => {
			const sign = line.kind === 'add' ? '+' : line.kind === 'del' ? '-' : ' ';
			const oldLn = line.oldLine ?? '';
			const newLn = line.newLine ?? '';
			return `<div class="line ${line.kind}"><span class="ln">${oldLn}</span><span class="ln">${newLn}</span><span class="sign">${sign}</span><span class="content">${escapeHtml(line.text)}</span></div>`;
		})
		.join('');
}

/**
 * System note body for line-change notices: keep the version link, drop GitLab's own
 * "Compare changes" / "Compare with previous version" markdown so we own the toggle.
 */
function formatLineChangeSystemNoteBody(body: string, gitlabOrigin: string): string {
	const cleaned = body.replace(/\s*\[Compare[^\]]*\]\([^)\s]+\)/gi, '');
	return formatSystemNoteBody(cleaned, gitlabOrigin);
}

/**
 * GitLab system notes mix plain text, HTML fragments (`<ul><li>…`), and markdown links.
 * Render them instead of escaping so lists/links show correctly in the overview timeline.
 */
function formatSystemNoteBody(body: string, gitlabOrigin: string): string {
	// Some GitLab payloads entity-encode markup (`&lt;ul&gt;`); decode before render.
	let html = decodeBasicEntities(body);

	// Markdown links → HTML (GitLab often appends "[Compare with previous version](/…)")
	html = html.replace(/\[([^\]]*)\]\(([^)\s]+)\)/g, (_match, text: string, href: string) => {
		const abs = absolutizeHref(href, gitlabOrigin);
		return `<a href="${escapeAttr(abs)}" title="${escapeAttr(abs)}">${escapeHtml(text)}</a>`;
	});

	// Absolute-ize any remaining relative hrefs already in HTML
	if (gitlabOrigin) {
		html = html.replace(/\bhref=(["'])(\/[^"']+)\1/gi, (_m, quote: string, path: string) => {
			return `href=${quote}${escapeAttr(gitlabOrigin + path)}${quote}`;
		});
	}

	// Linkify bare commit SHAs in leftover system notes (e.g. compare text)
	html = html.replace(
		/(^|[^"'=\w])([0-9a-f]{7,40})\b/gi,
		(_m, prefix: string, sha: string) =>
			`${prefix}<a class="commit-link" href="#" data-commit="${escapeAttr(sha)}">${escapeHtml(sha)}</a>`,
	);

	return sanitizeSystemHtml(html);
}

function decodeBasicEntities(value: string): string {
	return value
		.replace(/&amp;/gi, '&')
		.replace(/&lt;/gi, '<')
		.replace(/&gt;/gi, '>')
		.replace(/&quot;/gi, '"')
		.replace(/&#39;/gi, "'");
}

function absolutizeHref(href: string, gitlabOrigin: string): string {
	if (/^https?:\/\//i.test(href) || href.startsWith('mailto:')) {
		return href;
	}
	if (href.startsWith('/') && gitlabOrigin) {
		return `${gitlabOrigin}${href}`;
	}
	return href;
}

function originFromUrl(url: string): string {
	try {
		return new URL(url).origin;
	} catch {
		return '';
	}
}

/** Keep GitLab's own markup; strip script/handlers so webview stays safe. */
function sanitizeSystemHtml(html: string): string {
	return html
		.replace(/<\/?(script|iframe|object|embed|style|link|meta|form)[^>]*>/gi, '')
		.replace(/\son\w+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '')
		.replace(/\bjavascript:/gi, '');
}

function relativeTime(iso: string): string {
	const then = Date.parse(iso);
	if (Number.isNaN(then)) {
		return '';
	}
	const seconds = Math.round((Date.now() - then) / 1000);
	const units: Array<[number, string]> = [
		[60, 'second'],
		[3600, 'minute'],
		[86400, 'hour'],
		[2592000, 'day'],
		[31536000, 'month'],
	];
	if (seconds < 60) {
		return 'just now';
	}
	for (let i = 1; i < units.length; i++) {
		const [limit, name] = units[i];
		if (seconds < limit) {
			const value = Math.floor(seconds / units[i - 1][0]);
			return `${value} ${name}${value === 1 ? '' : 's'} ago`;
		}
	}
	const years = Math.floor(seconds / 31536000);
	return `${years} year${years === 1 ? '' : 's'} ago`;
}

function errorMessage(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

function escapeHtml(value: string): string {
	return value
		.replaceAll('&', '&amp;')
		.replaceAll('<', '&lt;')
		.replaceAll('>', '&gt;')
		.replaceAll('"', '&quot;');
}

function escapeAttr(value: string): string {
	return escapeHtml(value).replaceAll("'", '&#39;');
}
