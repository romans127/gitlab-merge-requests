import * as vscode from 'vscode';
import type { ActiveMrContext } from '../gitlab/types';

/**
 * Generate an MR description from commits + file diffs using the Cursor/VS Code
 * language model API — analogous to GitHub PR's TitleAndDescriptionProvider sparkle button.
 */
export async function generateMrDescription(
	ctx: ActiveMrContext,
	token: vscode.CancellationToken,
): Promise<string | undefined> {
	const lm = (vscode as typeof vscode & { lm?: typeof vscode.lm }).lm;
	if (!lm?.selectChatModels) {
		void vscode.window.showWarningMessage(
			'No language model API available. Update Cursor or enable a chat model to generate descriptions.',
		);
		return undefined;
	}

	const models = await lm.selectChatModels({});
	const model = models[0];
	if (!model) {
		void vscode.window.showWarningMessage(
			'No chat model is available. Open Cursor Chat once, then try Generate description again.',
		);
		return undefined;
	}

	const commitMessages = (ctx.commits ?? []).map((c) => `- ${c.title}`).join('\n') || '(none)';
	const fileList =
		(ctx.changes ?? [])
			.map((c) => {
				const flag = c.new_file ? 'A' : c.deleted_file ? 'D' : c.renamed_file ? 'R' : 'M';
				return `- [${flag}] ${c.new_path || c.old_path}`;
			})
			.join('\n') || '(none)';

	const patches = (ctx.changes ?? [])
		.slice(0, 15)
		.map((c) => {
			const path = c.new_path || c.old_path;
			const diff = (c.diff || '').slice(0, 2500);
			return `### ${path}\n\`\`\`diff\n${diff}\n\`\`\``;
		})
		.join('\n\n');

	const prompt = [
		'Write a GitLab merge request description in GitHub-flavored Markdown.',
		'Use sections like Summary, Changes, and Test plan when useful.',
		'Be concrete and concise. Do not wrap the whole answer in a code fence.',
		'Do not invent features that are not evidenced by the commits/diff.',
		'',
		`Title: ${ctx.mr.title}`,
		`Branch: ${ctx.mr.source_branch} → ${ctx.mr.target_branch}`,
		`Project: ${ctx.projectPath}`,
		'',
		'## Commits',
		commitMessages,
		'',
		'## Changed files',
		fileList,
		'',
		'## Diff excerpts',
		patches || '(no patches available)',
		'',
		'Current description (may be empty — improve or rewrite):',
		ctx.mr.description?.trim() || '(empty)',
	].join('\n');

	try {
		const response = await model.sendRequest(
			[vscode.LanguageModelChatMessage.User(prompt)],
			{},
			token,
		);
		let text = '';
		for await (const part of response.text) {
			if (token.isCancellationRequested) {
				return undefined;
			}
			text += part;
		}
		return text.trim() || undefined;
	} catch (err) {
		if (token.isCancellationRequested) {
			return undefined;
		}
		const message = err instanceof Error ? err.message : String(err);
		void vscode.window.showErrorMessage(`Generate description failed: ${message}`);
		return undefined;
	}
}
