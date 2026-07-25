import * as vscode from 'vscode';
import { CredentialStore } from './gitlab/credentials';
import { checkoutBranch } from './gitlab/remotes';
import { GitLabService } from './gitlab/service';
import type { ActiveMrContext, GitLabProject } from './gitlab/types';
import { registerChatContextProvider, registerLanguageModelTools } from './lm/tools';
import { ChangesTreeProvider, CommitFileNode, CommitNode, FileChangeNode, MrTreeNode } from './view/changesTree';
import { MrCommentController } from './view/commentController';
import { CreateMrViewProvider } from './view/createMrView';
import { MrContentProvider } from './view/mrContentProvider';
import { FindMergeRequestsProvider, MergeRequestNode } from './view/mrTreeProvider';
import { OverviewPanel } from './view/overview';
import { ReviewPanelProvider } from './view/reviewPanel';

export async function activate(context: vscode.ExtensionContext): Promise<void> {
	const credentials = new CredentialStore(context);
	const service = new GitLabService(credentials);
	const findTree = new FindMergeRequestsProvider(service);
	const changesTree = new ChangesTreeProvider(service);
	const comments = new MrCommentController(service);
	const createMrView = new CreateMrViewProvider(service);

	const reload = async (): Promise<void> => {
		const ctx = service.activeMr ?? service.viewportMr;
		if (!ctx) {
			return;
		}
		await service.initialize();
		const fresh = await service.reloadContext(ctx);
		await presentMr(fresh, { reveal: false });
	};

	const overview = new OverviewPanel(context, service, { reload });
	const reviewPanel = new ReviewPanelProvider(service, { reload });

	MrContentProvider.register(context, service);

	async function presentMr(
		ctx: ActiveMrContext,
		opts: { reveal?: boolean; openFirstDiff?: boolean } = {},
	): Promise<void> {
		await overview.show(ctx, opts.reveal ?? true);
		await comments.loadDiscussions(ctx);
		changesTree.refresh();
		findTree.refresh();
		reviewPanel.render();
		if (opts.openFirstDiff) {
			await changesTree.openFirst();
		}
	}

	async function loadAndPresent(
		project: GitLabProject,
		iid: number,
		opts: { openFirstDiff?: boolean } = {},
	): Promise<void> {
		await service.initialize();
		changesTree.resetViewed();
		const ctx = await service.loadMrContext(project, iid, true);
		await presentMr(ctx, { reveal: true, openFirstDiff: opts.openFirstDiff });
	}

	const changesView = vscode.window.createTreeView<MrTreeNode>('gitlab:compareChanges', {
		treeDataProvider: changesTree,
		showCollapseAll: true,
		manageCheckboxStateManually: true,
	});
	changesTree.view = changesView;
	changesTree.updateTitle();

	changesView.onDidChangeCheckboxState((event) => {
		for (const [node, state] of event.items) {
			if (node instanceof FileChangeNode) {
				changesTree.setViewed(node.filePath, state === vscode.TreeItemCheckboxState.Checked);
			}
		}
	});

	const authenticated = await credentials.isAuthenticated();
	await vscode.commands.executeCommand('setContext', 'gitlabMergeRequests:authenticated', authenticated);
	await vscode.commands.executeCommand(
		'setContext',
		'gitlabMergeRequests:fileListLayout',
		changesTree.layout,
	);
	if (authenticated) {
		await service.initialize();
		findTree.refresh();
		changesTree.refresh();
	}

	context.subscriptions.push(
		comments,
		changesView,
		vscode.window.registerTreeDataProvider('gitlab:findMergeRequests', findTree),
		vscode.window.registerWebviewViewProvider(ReviewPanelProvider.viewType, reviewPanel),
		vscode.window.registerWebviewViewProvider(CreateMrViewProvider.viewType, createMrView),

		vscode.commands.registerCommand('gitlabMergeRequests.signIn', async () => {
			if (await credentials.signIn()) {
				await service.initialize();
				findTree.refresh();
				changesTree.refresh();
			}
		}),
		vscode.commands.registerCommand('gitlabMergeRequests.signOut', async () => {
			await credentials.signOut();
			service.activeMr = undefined;
			service.viewportMr = undefined;
			await vscode.commands.executeCommand('setContext', 'gitlabMergeRequests:hasActiveMr', false);
			findTree.refresh();
			changesTree.refresh();
			reviewPanel.render();
		}),
		vscode.commands.registerCommand('gitlabMergeRequests.refresh', async () => {
			findTree.refresh();
			if (service.activeMr ?? service.viewportMr) {
				await reload();
			} else {
				changesTree.refresh();
				reviewPanel.render();
			}
		}),
		vscode.commands.registerCommand('gitlabMergeRequests.openMr', async (node?: MergeRequestNode) => {
			const item = node?.item ?? (await pickMergeRequest(service));
			if (!item) {
				return;
			}
			await withProgress('Loading merge request…', () => loadAndPresent(item.project, item.mr.iid));
		}),
		vscode.commands.registerCommand('gitlabMergeRequests.openDescription', async () => {
			const ctx = service.activeMr ?? service.viewportMr;
			if (!ctx) {
				await vscode.commands.executeCommand('gitlabMergeRequests.openMr');
				return;
			}
			if (overview.isOpen) {
				overview.reveal();
			} else {
				await overview.show(ctx, true);
			}
		}),
		vscode.commands.registerCommand('gitlabMergeRequests.openFileDiff', async (node?: FileChangeNode) => {
			if (node) {
				await changesTree.openDiff(node);
				return;
			}
			await changesTree.openFirst();
		}),
		vscode.commands.registerCommand(
			'gitlabMergeRequests.openFileByPath',
			async (filePath?: string, line?: number) => {
				if (!filePath) {
					return;
				}
				const revealLine = typeof line === 'number' && line > 0 ? line - 1 : undefined;
				await changesTree.openFileByPath(filePath, revealLine);
			},
		),
		vscode.commands.registerCommand('gitlabMergeRequests.openCommit', async (node?: CommitNode) => {
			if (!node) {
				return;
			}
			await changesTree.openCommit(node);
		}),
		vscode.commands.registerCommand('gitlabMergeRequests.openCommitBySha', async (sha?: string) => {
			if (!sha) {
				return;
			}
			await changesTree.openCommitBySha(sha);
		}),
		vscode.commands.registerCommand('gitlabMergeRequests.openCommitFileDiff', async (node?: CommitFileNode) => {
			if (!node) {
				return;
			}
			await changesTree.openCommitFileDiff(node);
		}),
		vscode.commands.registerCommand('gitlabMergeRequests.openCommitOnGitLab', async (node?: CommitNode) => {
			const url = node?.commit.web_url;
			if (url) {
				await vscode.env.openExternal(vscode.Uri.parse(url));
			}
		}),
		vscode.commands.registerCommand('gitlabMergeRequests.openFirstChange', async (node?: MergeRequestNode) => {
			if (node?.item) {
				await withProgress('Opening review…', () =>
					loadAndPresent(node.item.project, node.item.mr.iid, { openFirstDiff: true }),
				);
				return;
			}
			if (!service.activeMr && !service.viewportMr) {
				const item = await pickMergeRequest(service);
				if (!item) {
					return;
				}
				await withProgress('Opening review…', () =>
					loadAndPresent(item.project, item.mr.iid, { openFirstDiff: true }),
				);
				return;
			}
			await changesTree.openFirst();
		}),
		vscode.commands.registerCommand('gitlabMergeRequests.nextFileChange', () => changesTree.openNext()),
		vscode.commands.registerCommand('gitlabMergeRequests.previousFileChange', () => changesTree.openPrevious()),
		vscode.commands.registerCommand('gitlabMergeRequests.viewAsTree', async () => {
			await changesTree.setLayout('tree');
			await vscode.commands.executeCommand('setContext', 'gitlabMergeRequests:fileListLayout', 'tree');
		}),
		vscode.commands.registerCommand('gitlabMergeRequests.viewAsList', async () => {
			await changesTree.setLayout('flat');
			await vscode.commands.executeCommand('setContext', 'gitlabMergeRequests:fileListLayout', 'flat');
		}),
		vscode.commands.registerCommand('gitlabMergeRequests.toggleHideViewedFiles', () =>
			changesTree.toggleHideViewed(),
		),
		vscode.commands.registerCommand('gitlabMergeRequests.markFileViewed', (node?: FileChangeNode) => {
			if (node) {
				changesTree.setViewed(node.filePath, true);
			}
		}),
		vscode.commands.registerCommand('gitlabMergeRequests.markFileUnviewed', (node?: FileChangeNode) => {
			if (node) {
				changesTree.setViewed(node.filePath, false);
			}
		}),
		vscode.commands.registerCommand('gitlabMergeRequests.checkout', async (node?: MergeRequestNode) => {
			const listItem = node?.item;
			const active = service.activeMr ?? service.viewportMr;
			const sourceBranch = listItem?.mr.source_branch ?? active?.mr.source_branch;
			const remoteName = listItem?.remote.remoteName ?? 'origin';
			if (!sourceBranch) {
				void vscode.window.showWarningMessage('Select a merge request first');
				return;
			}
			try {
				await withProgress(`Checking out ${sourceBranch}…`, async () => {
					await checkoutBranch(sourceBranch, remoteName);
					await service.initialize();
					if (listItem) {
						await loadAndPresent(listItem.project, listItem.mr.iid);
					} else if (active) {
						await reload();
					}
				});
				void vscode.window.showInformationMessage(`Checked out ${sourceBranch}`);
			} catch (err) {
				void vscode.window.showErrorMessage(`Checkout failed: ${errorMessage(err)}`);
			}
		}),
		vscode.commands.registerCommand('gitlabMergeRequests.openOnGitLab', async (node?: MergeRequestNode) => {
			const url = node?.item.mr.web_url ?? service.activeMr?.mr.web_url ?? service.viewportMr?.mr.web_url;
			if (!url) {
				void vscode.window.showWarningMessage('No merge request selected');
				return;
			}
			await vscode.env.openExternal(vscode.Uri.parse(url));
		}),
		vscode.commands.registerCommand('gitlabMergeRequests.create', async () => {
			await vscode.commands.executeCommand('gitlab:createMergeRequest.focus');
		}),
		vscode.commands.registerCommand('gitlabMergeRequests.approve', async (node?: MergeRequestNode) => {
			const target = resolveMrTarget(service, node);
			if (!target) {
				return;
			}
			try {
				await service.initialize();
				await service.approve(target.projectId, target.iid);
				void vscode.window.showInformationMessage(`Approved !${target.iid}`);
				await reload();
			} catch (err) {
				void vscode.window.showErrorMessage(`Approve failed: ${errorMessage(err)}`);
			}
		}),
		vscode.commands.registerCommand('gitlabMergeRequests.unapprove', async (node?: MergeRequestNode) => {
			const target = resolveMrTarget(service, node);
			if (!target) {
				return;
			}
			try {
				await service.initialize();
				await service.unapprove(target.projectId, target.iid);
				void vscode.window.showInformationMessage(`Revoked approval on !${target.iid}`);
				await reload();
			} catch (err) {
				void vscode.window.showErrorMessage(`Unapprove failed: ${errorMessage(err)}`);
			}
		}),
		vscode.commands.registerCommand('gitlabMergeRequests.merge', async (node?: MergeRequestNode) => {
			const target = resolveMrTarget(service, node);
			if (!target) {
				return;
			}
			const confirm = await vscode.window.showWarningMessage(`Merge !${target.iid}?`, { modal: true }, 'Merge');
			if (confirm !== 'Merge') {
				return;
			}
			try {
				await service.initialize();
				const merged = await service.merge(target.projectId, target.iid);
				void vscode.window.showInformationMessage(`Merged !${merged.iid}`);
				findTree.refresh();
				changesTree.refresh();
				await reload();
			} catch (err) {
				void vscode.window.showErrorMessage(`Merge failed: ${errorMessage(err)}`);
			}
		}),
		vscode.commands.registerCommand('gitlabMergeRequests.copyMrContext', async (node?: MergeRequestNode) => {
			await service.initialize();
			let ctx = service.activeMr ?? service.viewportMr;
			if (node?.item) {
				ctx = await service.loadMrContext(node.item.project, node.item.mr.iid, false);
			}
			if (!ctx) {
				void vscode.window.showWarningMessage('No merge request context available');
				return;
			}
			await vscode.env.clipboard.writeText(service.formatMrContext(ctx));
			void vscode.window.showInformationMessage('MR context copied — paste into the agent chat');
		}),
	);

	registerLanguageModelTools(context, service);
	registerChatContextProvider(context, service);
}

export function deactivate(): void {
	// no-op
}

function withProgress<T>(title: string, task: () => Promise<T>): Thenable<T> {
	return vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title }, task);
}

async function pickMergeRequest(service: GitLabService) {
	await service.initialize();
	const queries = service.getQueries();
	if (!queries.length) {
		return undefined;
	}
	const items = await service.listQueryMergeRequests(queries[0]);
	const picked = await vscode.window.showQuickPick(
		items.map((item) => ({
			label: `!${item.mr.iid} ${item.mr.title}`,
			description: item.project.path_with_namespace,
			item,
		})),
		{ placeHolder: 'Select a merge request' },
	);
	return picked?.item;
}

function resolveMrTarget(
	service: GitLabService,
	node?: MergeRequestNode,
): { projectId: number; iid: number } | undefined {
	if (node?.item) {
		return { projectId: node.item.project.id, iid: node.item.mr.iid };
	}
	const active = service.activeMr ?? service.viewportMr;
	if (!active) {
		void vscode.window.showWarningMessage('Select a merge request first');
		return undefined;
	}
	return { projectId: active.projectId, iid: active.mr.iid };
}

function errorMessage(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}
