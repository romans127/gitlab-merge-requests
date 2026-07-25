import * as vscode from 'vscode';
import type { GitLabService } from '../gitlab/service';

type LmToolResult = vscode.LanguageModelToolResult;

function textResult(value: string): LmToolResult {
	return new vscode.LanguageModelToolResult([new vscode.LanguageModelTextPart(value)]);
}

export function registerLanguageModelTools(context: vscode.ExtensionContext, service: GitLabService): void {
	const tools: Array<vscode.Disposable | undefined> = [];

	if (typeof vscode.lm?.registerTool !== 'function') {
		return;
	}

	tools.push(
		vscode.lm.registerTool('gitlab-merge-request_currentActiveMergeRequest', {
			async invoke() {
				await service.initialize();
				const ctx = service.activeMr;
				if (!ctx) {
					return textResult('No active merge request. Open or checkout an MR first.');
				}
				return textResult(service.formatMrContext(ctx));
			},
		}),
		vscode.lm.registerTool('gitlab-merge-request_mergeRequestInViewport', {
			async invoke() {
				await service.initialize();
				const ctx = service.viewportMr ?? service.activeMr;
				if (!ctx) {
					return textResult('No merge request in viewport. Open an MR overview first.');
				}
				return textResult(service.formatMrContext(ctx));
			},
		}),
		vscode.lm.registerTool('gitlab-merge-request_pipelineStatus', {
			async invoke(options) {
				await service.initialize();
				const input = (options.input ?? {}) as { iid?: number };
				let ctx = service.activeMr;
				if (input.iid && ctx && ctx.mr.iid !== input.iid) {
					const remote = await service.getPrimaryRemote();
					if (!remote) {
						return textResult('No GitLab remote detected.');
					}
					const project = await service.getProjectForRemote(remote);
					ctx = await service.loadMrContext(project, input.iid, false);
				}
				if (!ctx) {
					return textResult('No active merge request for pipeline status.');
				}
				const client = service.requireClient();
				const pipelines = await client.listPipelines(ctx.projectId, ctx.mr.source_branch);
				const pipeline = pipelines[0] ?? ctx.pipeline;
				if (!pipeline) {
					return textResult(`No pipeline found for MR !${ctx.mr.iid}`);
				}
				const jobs = await client.getPipelineJobs(ctx.projectId, pipeline.id).catch(() => []);
				const jobLines = jobs.map((j) => `- ${j.stage}/${j.name}: ${j.status}`).join('\n');
				return textResult(
					[
						`Pipeline #${pipeline.id} for MR !${ctx.mr.iid}`,
						`Status: ${pipeline.status}`,
						`SHA: ${pipeline.sha}`,
						`URL: ${pipeline.web_url}`,
						'',
						'Jobs:',
						jobLines || '(none)',
					].join('\n'),
				);
			},
		}),
		vscode.lm.registerTool('gitlab-merge-request_resolveReviewThread', {
			async invoke(options) {
				await service.initialize();
				const input = options.input as { discussionId: string; iid?: number };
				const ctx = service.activeMr;
				if (!ctx) {
					return textResult('No active merge request.');
				}
				const iid = input.iid ?? ctx.mr.iid;
				await service.resolveDiscussion(ctx.projectId, iid, input.discussionId, true);
				return textResult(`Resolved discussion ${input.discussionId} on MR !${iid}`);
			},
		}),
		vscode.lm.registerTool('gitlab-merge-request_create_merge_request', {
			async invoke(options) {
				await service.initialize();
				const input = options.input as {
					title: string;
					description?: string;
					sourceBranch?: string;
					targetBranch?: string;
					draft?: boolean;
				};
				const mr = await service.createMergeRequest({
					title: input.title,
					description: input.description,
					source_branch: input.sourceBranch,
					target_branch: input.targetBranch,
					draft: input.draft,
				});
				return textResult(`Created MR !${mr.iid}: ${mr.title}\n${mr.web_url}`);
			},
		}),
	);

	for (const tool of tools) {
		if (tool) {
			context.subscriptions.push(tool);
		}
	}
}

/** Optional chat context provider when the proposed API exists in Cursor. */
export function registerChatContextProvider(context: vscode.ExtensionContext, service: GitLabService): void {
	const chat = (vscode as unknown as { chat?: { registerChatContextProvider?: Function } }).chat;
	if (typeof chat?.registerChatContextProvider !== 'function') {
		return;
	}

	try {
		const disposable = chat.registerChatContextProvider('gitlabmr', {
			async provideChatContext() {
				await service.initialize();
				const ctx = service.activeMr ?? service.viewportMr;
				if (!ctx) {
					return [];
				}
				return [
					{
						label: `MR !${ctx.mr.iid}: ${ctx.mr.title}`,
						modelDescription: service.formatMrContext(ctx),
					},
				];
			},
		});
		context.subscriptions.push(disposable);
	} catch {
		// Proposed API may reject unlisted publishers; LM tools still work.
	}
}
