import * as vscode from 'vscode';
import type { ActiveMrContext, GitLabDiscussion } from '../gitlab/types';
import { buildCommentDiffSnippet } from '../view/diffSnippet';

const VERIFY_PREAMBLE =
	'Verify each finding against current code. Fix only still-valid issues, skip the rest with a brief reason, keep changes minimal, and validate.';

/**
 * Open Agent/Chat with a prefilled prompt (GitHub PR `pr.applySuggestionWithCopilot` parity).
 * Falls back to clipboard if chat commands are unavailable.
 */
export async function openAgentWithPrompt(prompt: string): Promise<void> {
	const trimmed = prompt.trim();
	if (!trimmed) {
		return;
	}

	const chatAttempts: Array<() => Promise<void>> = [
		async () => {
			await vscode.commands.executeCommand('workbench.action.chat.newChat', {
				inputValue: trimmed,
				isPartialQuery: true,
				agentMode: true,
			});
			await vscode.commands.executeCommand('workbench.action.chat.open');
		},
		async () => {
			await vscode.commands.executeCommand('workbench.action.chat.open', {
				query: trimmed,
				isPartialQuery: true,
			});
		},
		async () => {
			await vscode.commands.executeCommand('composer.newAgentChat');
			await vscode.env.clipboard.writeText(trimmed);
			void vscode.window.showInformationMessage(
				'Opened Agent — review context copied to clipboard (paste to send).',
			);
		},
	];

	for (const attempt of chatAttempts) {
		try {
			await attempt();
			return;
		} catch {
			// try next strategy
		}
	}

	await vscode.env.clipboard.writeText(trimmed);
	void vscode.window.showInformationMessage(
		'Review context copied — paste into Agent chat (Cmd+L / Agent).',
	);
}

/** CodeRabbit-style verify prompt for one review thread (comments + diff). */
export function formatReviewThreadAgentPrompt(
	ctx: ActiveMrContext,
	discussion: GitLabDiscussion,
): string {
	const userNotes = discussion.notes.filter((n) => !n.system);
	const anchor = userNotes.find((n) => n.position) ?? userNotes[0];
	const pos = anchor?.position;
	const filePath = pos?.new_path || pos?.old_path;
	const line = pos?.new_line || pos?.old_line;
	const lineRange = pos?.line_range;
	const startLine = lineRange?.start?.new_line ?? lineRange?.start?.old_line ?? line;
	const endLine = lineRange?.end?.new_line ?? lineRange?.end?.old_line ?? line;

	const comments = userNotes
		.map((n) => {
			const who = n.author.name || n.author.username;
			return `### @${n.author.username} (${who})\n${n.body.trim()}`;
		})
		.join('\n\n');

	const snippet = pos ? buildCommentDiffSnippet(ctx.changes, pos) : undefined;
	const diffBlock = snippet
		? [
				'```diff',
				`--- a/${snippet.filePath}`,
				`+++ b/${snippet.filePath}`,
				...snippet.lines.map((l) => {
					const sign = l.kind === 'add' ? '+' : l.kind === 'del' ? '-' : ' ';
					return `${sign}${l.text}`;
				}),
				'```',
			].join('\n')
		: '(diff snippet unavailable — open the file in the MR Changes view)';

	const location =
		filePath && startLine && endLine && startLine !== endLine
			? `${filePath}:${startLine}-${endLine}`
			: filePath && line
				? `${filePath}:${line}`
				: filePath || '(unknown path)';

	return [
		VERIFY_PREAMBLE,
		'',
		`## Merge request !${ctx.mr.iid}: ${ctx.mr.title}`,
		`Project: ${ctx.projectPath}`,
		`Branch: ${ctx.mr.source_branch} → ${ctx.mr.target_branch}`,
		`URL: ${ctx.mr.web_url}`,
		'',
		'## Inline review comments',
		location,
		'',
		comments || '(no comment body)',
		'',
		'## Diff context',
		diffBlock,
	].join('\n');
}

/** Prompt for all open (unresolved) diff review threads — CodeRabbit "Prompt for all" parity. */
export function formatAllReviewThreadsAgentPrompt(ctx: ActiveMrContext): string {
	const threads = (ctx.discussions ?? []).filter((d) => {
		const userNotes = d.notes.filter((n) => !n.system);
		if (!userNotes.length) {
			return false;
		}
		const isDiff = userNotes.some((n) => Boolean(n.position) || n.type === 'DiffNote');
		const resolvable = userNotes.find((n) => n.resolvable);
		const open = resolvable ? !resolvable.resolved : true;
		return isDiff && open;
	});

	if (!threads.length) {
		return [
			VERIFY_PREAMBLE,
			'',
			`## Merge request !${ctx.mr.iid}: ${ctx.mr.title}`,
			'No open review threads on the diff.',
		].join('\n');
	}

	const sections = threads.map((d, i) => {
		const body = formatReviewThreadAgentPrompt(ctx, d);
		// Drop the shared preamble/header from subsequent sections — keep finding blocks.
		const finding = body.split('\n## Inline review comments\n').slice(1).join('\n## Inline review comments\n');
		return `### Finding ${i + 1}\n## Inline review comments\n${finding}`;
	});

	return [
		VERIFY_PREAMBLE,
		'',
		`## Merge request !${ctx.mr.iid}: ${ctx.mr.title}`,
		`Project: ${ctx.projectPath}`,
		`URL: ${ctx.mr.web_url}`,
		`Open review threads: ${threads.length}`,
		'',
		'## Findings',
		...sections,
	].join('\n');
}
