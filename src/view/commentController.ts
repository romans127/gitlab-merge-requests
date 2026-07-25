import * as vscode from 'vscode';
import type { GitLabService } from '../gitlab/service';
import type { ActiveMrContext, GitLabDiscussion, GitLabNote, GitLabUser } from '../gitlab/types';
import { formatReviewThreadAgentPrompt, openAgentWithPrompt } from '../lm/sendToAgent';
import { applyResolvedMarkdown, resolveMarkdownBodies } from './markdownImages';
import { fromMrFileUri, MR_SCHEME, toMrFileUri } from './mrUri';

interface ThreadMeta {
	discussionId: string;
	projectId: number;
	iid: number;
	filePath: string;
	side: 'base' | 'head';
}

const COMMENT_SCHEME = 'comment';
const HAS_SUGGESTION_CONTEXT = 'gitlabMergeRequests:activeCommentHasSuggestion';

export class MrCommentController implements vscode.Disposable {
	private readonly controller: vscode.CommentController;
	private readonly threads = new Map<string, vscode.CommentThread>();
	private readonly meta = new WeakMap<vscode.CommentThread, ThreadMeta>();
	private disposables: vscode.Disposable[] = [];
	private commentContentListener: vscode.Disposable | undefined;
	private resolvedMarkdown = new Map<string, string>();
	private markdownInstanceUrl = '';

	constructor(private readonly service: GitLabService) {
		this.controller = vscode.comments.createCommentController('gitlab-mr', 'GitLab Merge Request');
		this.controller.options = {
			prompt: 'Add a comment',
			placeHolder: 'Reply...',
		};
		this.controller.commentingRangeProvider = {
			provideCommentingRanges: (document) => {
				if (!this.service.activeMr && !this.service.viewportMr) {
					return [];
				}
				if (document.uri.scheme === MR_SCHEME || document.uri.scheme === 'file') {
					return [new vscode.Range(0, 0, Math.max(document.lineCount - 1, 0), 0)];
				}
				return [];
			},
		};

		this.disposables.push(
			vscode.commands.registerCommand('gitlabMergeRequests.createComment', async (reply: vscode.CommentReply) => {
				await this.handleReply(reply);
			}),
			vscode.commands.registerCommand('gitlabMergeRequests.replyComment', async (reply: vscode.CommentReply) => {
				await this.handleReply(reply);
			}),
			vscode.commands.registerCommand(
				'gitlabMergeRequests.makeSuggestion',
				async (reply?: vscode.CommentReply) => {
					await this.makeSuggestion(reply);
				},
			),
			vscode.commands.registerCommand('gitlabMergeRequests.resolveThread', async (thread: vscode.CommentThread) => {
				await this.resolveThread(thread, true);
			}),
			vscode.commands.registerCommand('gitlabMergeRequests.unresolveThread', async (thread: vscode.CommentThread) => {
				await this.resolveThread(thread, false);
			}),
			vscode.commands.registerCommand(
				'gitlabMergeRequests.verifyWithAgent',
				async (threadOrComment?: vscode.CommentThread | vscode.Comment) => {
					await this.verifyWithAgent(threadOrComment);
				},
			),
			vscode.window.onDidChangeActiveTextEditor((editor) => {
				this.trackCommentEditorSuggestionState(editor);
			}),
		);

		void vscode.commands.executeCommand('setContext', HAS_SUGGESTION_CONTEXT, false);
	}

	async loadDiscussions(ctx: ActiveMrContext): Promise<void> {
		this.clearThreads();
		const discussions = ctx.discussions ?? [];
		const bodies = discussions.flatMap((d) => d.notes.filter((n) => !n.system && n.body).map((n) => n.body));
		try {
			const client = this.service.requireClient();
			this.markdownInstanceUrl = client.instanceUrl;
			this.resolvedMarkdown = await resolveMarkdownBodies(bodies, client, ctx.projectId);
		} catch {
			this.resolvedMarkdown = new Map();
			this.markdownInstanceUrl = '';
		}
		for (const discussion of discussions) {
			this.renderDiscussion(ctx, discussion);
		}
	}

	private renderDiscussion(ctx: ActiveMrContext, discussion: GitLabDiscussion): void {
		const positionNote = discussion.notes.find((n) => n.position?.new_path || n.position?.old_path);
		if (!positionNote?.position) {
			return;
		}

		const diffs = ctx.mr.diff_refs;
		if (!diffs) {
			return;
		}

		const pos = positionNote.position;
		const hasNew = typeof pos.new_line === 'number' && pos.new_line > 0;
		const side: 'base' | 'head' = hasNew ? 'head' : 'base';
		const filePath = (hasNew ? pos.new_path : pos.old_path) || pos.new_path || pos.old_path;
		const lineNumber = (hasNew ? pos.new_line : pos.old_line) || 1;
		const sha = side === 'head' ? diffs.head_sha : diffs.base_sha || diffs.start_sha;

		const uri = toMrFileUri({
			projectId: ctx.projectId,
			iid: ctx.mr.iid,
			side,
			filePath,
			sha,
		});
		const line = Math.max(lineNumber - 1, 0);
		const range = new vscode.Range(line, 0, line, 0);

		const comments = discussion.notes.filter((n) => !n.system).map((note) => this.toComment(note, ctx.projectId));
		if (!comments.length) {
			return;
		}

		const thread = this.controller.createCommentThread(uri, range, comments);
		thread.collapsibleState = vscode.CommentThreadCollapsibleState.Expanded;
		thread.canReply = true;
		const resolved = Boolean(discussion.notes.find((n) => n.resolvable)?.resolved);
		this.applyThreadState(thread, resolved);
		this.meta.set(thread, {
			discussionId: discussion.id,
			projectId: ctx.projectId,
			iid: ctx.mr.iid,
			filePath,
			side,
		});
		this.threads.set(discussion.id, thread);
	}

	private toComment(note: GitLabNote, projectId: number): vscode.Comment {
		const prepared = applyResolvedMarkdown(
			note.body,
			this.resolvedMarkdown,
			this.markdownInstanceUrl,
			projectId,
		);
		const body = new vscode.MarkdownString(prepared);
		body.supportHtml = false;
		body.isTrusted = { enabledCommands: [] };
		body.supportThemeIcons = true;
		if (this.markdownInstanceUrl) {
			body.baseUri = vscode.Uri.parse(this.markdownInstanceUrl);
		}

		return {
			body,
			mode: vscode.CommentMode.Preview,
			author: this.toAuthor(note.author),
			timestamp: new Date(note.created_at),
		};
	}

	private toAuthor(user: GitLabUser | { name?: string; username?: string; avatar_url?: string }): vscode.CommentAuthorInformation {
		const name = user.name || user.username || 'Unknown';
		const iconPath = avatarUri(user.avatar_url);
		return iconPath ? { name, iconPath } : { name };
	}

	private applyThreadState(thread: vscode.CommentThread, resolved: boolean): void {
		thread.state = resolved ? vscode.CommentThreadState.Resolved : vscode.CommentThreadState.Unresolved;
		// Keep label empty for unresolved so VS Code doesn't show a redundant badge.
		// CommentThread.label is plain text (no codicons) — use a checkmark for scanability.
		thread.label = resolved ? '✓ Resolved' : undefined;
		thread.contextValue = resolved ? 'canUnresolve' : 'canResolve';
	}

	private async handleReply(reply: vscode.CommentReply): Promise<void> {
		const info = this.meta.get(reply.thread);
		const body = reply.text.trim();
		if (!body) {
			return;
		}

		try {
			await this.service.initialize();
			const author = this.toAuthor({
				name: this.service.username,
				username: this.service.username,
				avatar_url: this.service.currentUserAvatar,
			});

			if (info) {
				await this.service.addDiscussionNote(info.projectId, info.iid, info.discussionId, body);
				const md = new vscode.MarkdownString(body);
				md.supportThemeIcons = true;
				reply.thread.comments = [
					...reply.thread.comments,
					{
						body: md,
						mode: vscode.CommentMode.Preview,
						author,
						timestamp: new Date(),
					},
				];
				return;
			}

			const ctx = this.service.activeMr ?? this.service.viewportMr;
			if (!ctx?.mr.diff_refs) {
				throw new Error('No active merge request with diff refs');
			}

			const params = fromMrFileUri(reply.thread.uri);
			const filePath = params?.filePath ?? vscode.workspace.asRelativePath(reply.thread.uri);
			const line = (reply.thread.range?.start.line ?? 0) + 1;
			const side = params?.side ?? 'head';
			const diffs = ctx.mr.diff_refs;

			const discussion = await this.service.createDiscussion(ctx.projectId, ctx.mr.iid, body, {
				base_sha: diffs.base_sha,
				start_sha: diffs.start_sha,
				head_sha: diffs.head_sha,
				old_path: filePath,
				new_path: filePath,
				position_type: 'text',
				...(side === 'head' ? { new_line: line } : { old_line: line }),
			});

			this.meta.set(reply.thread, {
				discussionId: discussion.id,
				projectId: ctx.projectId,
				iid: ctx.mr.iid,
				filePath,
				side,
			});
			const md = new vscode.MarkdownString(body);
			md.supportThemeIcons = true;
			reply.thread.comments = [
				{
					body: md,
					mode: vscode.CommentMode.Preview,
					author,
					timestamp: new Date(),
				},
			];
			this.applyThreadState(reply.thread, false);
			this.threads.set(discussion.id, reply.thread);
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			void vscode.window.showErrorMessage(`Failed to post comment: ${message}`);
		}
	}

	private async resolveThread(thread: vscode.CommentThread, resolved: boolean): Promise<void> {
		const info = this.meta.get(thread);
		if (!info) {
			return;
		}
		try {
			await this.service.initialize();
			await this.service.resolveDiscussion(info.projectId, info.iid, info.discussionId, resolved);
			this.applyThreadState(thread, resolved);
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			void vscode.window.showErrorMessage(`Failed to update discussion: ${message}`);
		}
	}

	/**
	 * GitHub PR parity for `pr.applySuggestionWithCopilot` ($(sparkle)):
	 * open Agent with reviewer comments + diff and verify-findings instructions.
	 */
	private async verifyWithAgent(threadOrComment?: vscode.CommentThread | vscode.Comment): Promise<void> {
		const thread = this.resolveThreadArg(threadOrComment);
		const info = thread ? this.meta.get(thread) : undefined;
		const ctx = this.service.activeMr ?? this.service.viewportMr;
		if (!thread || !info || !ctx) {
			void vscode.window.showWarningMessage('No review thread available for Agent.');
			return;
		}

		const discussion =
			(ctx.discussions ?? []).find((d) => d.id === info.discussionId) ??
			this.syntheticDiscussionFromThread(thread, info.discussionId);

		thread.collapsibleState = vscode.CommentThreadCollapsibleState.Collapsed;
		await openAgentWithPrompt(formatReviewThreadAgentPrompt(ctx, discussion));
	}

	private resolveThreadArg(
		threadOrComment?: vscode.CommentThread | vscode.Comment,
	): vscode.CommentThread | undefined {
		if (!threadOrComment) {
			return undefined;
		}
		if ('comments' in threadOrComment && Array.isArray(threadOrComment.comments)) {
			return threadOrComment as vscode.CommentThread;
		}
		const comment = threadOrComment as vscode.Comment & { parent?: vscode.CommentThread };
		return comment.parent;
	}

	private syntheticDiscussionFromThread(
		thread: vscode.CommentThread,
		discussionId: string,
	): GitLabDiscussion {
		const range = thread.range;
		const startLine = range ? range.start.line + 1 : undefined;
		const endLine = range ? range.end.line + 1 : undefined;
		const notes: GitLabNote[] = thread.comments.map((c, index) => {
			const body = c.body instanceof vscode.MarkdownString ? c.body.value : String(c.body);
			const authorName = c.author.name || 'reviewer';
			return {
				id: index,
				type: 'DiffNote',
				body,
				created_at: c.timestamp instanceof Date ? c.timestamp.toISOString() : new Date().toISOString(),
				updated_at: c.timestamp instanceof Date ? c.timestamp.toISOString() : new Date().toISOString(),
				system: false,
				resolvable: index === 0,
				resolved: thread.state === vscode.CommentThreadState.Resolved,
				author: {
					id: 0,
					username: authorName,
					name: authorName,
				},
				position:
					index === 0
						? {
								base_sha: '',
								start_sha: '',
								head_sha: '',
								old_path: this.meta.get(thread)?.filePath || '',
								new_path: this.meta.get(thread)?.filePath || '',
								position_type: 'text',
								new_line: endLine ?? startLine,
								line_range:
									startLine && endLine
										? {
												start: { new_line: startLine },
												end: { new_line: endLine },
											}
										: null,
							}
						: undefined,
			};
		});
		return { id: discussionId, individual_note: false, notes };
	}

	/**
	 * Insert a GitLab ```suggestion``` block into the active comment editor,
	 * matching the GitHub PR extension's "Make Code Suggestion" UX.
	 * GitLab applies these from the MR UI with suggestion:-above+below offsets.
	 */
	private async makeSuggestion(reply?: vscode.CommentReply): Promise<void> {
		const thread = reply?.thread ?? this.findThreadForVisibleCommentEditor();
		if (!thread?.range) {
			void vscode.window.showErrorMessage('No review discussion selected for a code suggestion.');
			return;
		}

		const commentEditor = findCommentEditor();
		if (!commentEditor) {
			void vscode.window.showErrorMessage('No available comment editor to make a suggestion in.');
			return;
		}

		if (commentEditor.document.getText().includes('```suggestion')) {
			void vscode.window.showInformationMessage('This comment already contains a code suggestion.');
			return;
		}

		const fileEditor = vscode.window.visibleTextEditors.find(
			(editor) => editor.document.uri.toString() === thread.uri.toString(),
		);
		const startLine = thread.range.start.line;
		const endLine = thread.range.end.line;
		const contents = fileEditor
			? fileEditor.document.getText(
					new vscode.Range(
						startLine,
						0,
						endLine,
						fileEditor.document.lineAt(endLine).text.length,
					),
				)
			: '';

		// GitLab multi-line: lines above / below the commented anchor line.
		const above = 0;
		const below = Math.max(endLine - startLine, 0);
		const fence = contents.includes('```') ? '````' : '```';
		const block = `\n${fence}suggestion:-${above}+${below}\n${contents}\n${fence}`;

		const position = commentEditor.document.lineAt(commentEditor.selection.end.line).range.end;
		const ok = await commentEditor.edit((editBuilder) => {
			editBuilder.insert(position, block);
		});
		if (ok) {
			void vscode.commands.executeCommand('setContext', HAS_SUGGESTION_CONTEXT, true);
		}
	}

	private findThreadForVisibleCommentEditor(): vscode.CommentThread | undefined {
		// Prefer an expanded thread on the currently visible MR file.
		for (const editor of vscode.window.visibleTextEditors) {
			if (editor.document.uri.scheme !== MR_SCHEME && editor.document.uri.scheme !== 'file') {
				continue;
			}
			const uriKey = editor.document.uri.toString();
			for (const thread of this.threads.values()) {
				if (thread.uri.toString() === uriKey) {
					return thread;
				}
			}
		}
		return this.threads.values().next().value;
	}

	private trackCommentEditorSuggestionState(editor: vscode.TextEditor | undefined): void {
		this.commentContentListener?.dispose();
		this.commentContentListener = undefined;

		if (editor?.document.uri.scheme !== COMMENT_SCHEME) {
			void vscode.commands.executeCommand('setContext', HAS_SUGGESTION_CONTEXT, false);
			return;
		}

		const update = (): void => {
			const has = editor.document.getText().includes('```suggestion');
			void vscode.commands.executeCommand('setContext', HAS_SUGGESTION_CONTEXT, has);
		};

		this.commentContentListener = vscode.workspace.onDidChangeTextDocument((e) => {
			if (e.document.uri.toString() !== editor.document.uri.toString()) {
				return;
			}
			update();
		});
		update();
	}

	private clearThreads(): void {
		for (const thread of this.threads.values()) {
			thread.dispose();
		}
		this.threads.clear();
	}

	dispose(): void {
		this.clearThreads();
		this.commentContentListener?.dispose();
		this.controller.dispose();
		for (const d of this.disposables) {
			d.dispose();
		}
	}
}

function findCommentEditor(): vscode.TextEditor | undefined {
	if (vscode.window.activeTextEditor?.document.uri.scheme === COMMENT_SCHEME) {
		return vscode.window.activeTextEditor;
	}
	return vscode.window.visibleTextEditors.find(
		(visible) =>
			visible.document.uri.scheme === COMMENT_SCHEME && visible.document.uri.query === '',
	);
}

function avatarUri(url?: string): vscode.Uri | undefined {
	if (!url) {
		return undefined;
	}
	try {
		const parsed = vscode.Uri.parse(url);
		if (parsed.scheme === 'http' || parsed.scheme === 'https') {
			return parsed;
		}
	} catch {
		// ignore
	}
	return undefined;
}
