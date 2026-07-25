import * as path from 'path';
import * as vscode from 'vscode';
import type { GitLabService } from '../gitlab/service';
import type { ActiveMrContext, GitLabChange, GitLabCommit, GitLabCommitDiff } from '../gitlab/types';
import { toMrFileUri } from './mrUri';

export type FileListLayout = 'tree' | 'flat';

export abstract class MrTreeNode extends vscode.TreeItem {
	children: MrTreeNode[] = [];
}

export class DescriptionNode extends MrTreeNode {
	constructor(readonly ctx: ActiveMrContext) {
		super(ctx.mr.title, vscode.TreeItemCollapsibleState.None);
		this.description = `!${ctx.mr.iid}`;
		this.contextValue = 'mrDescription';
		this.iconPath = new vscode.ThemeIcon(ctx.mr.draft ? 'git-pull-request-draft' : 'git-pull-request');
		this.tooltip = `${ctx.projectPath} !${ctx.mr.iid}\n${ctx.mr.source_branch} → ${ctx.mr.target_branch}`;
		this.command = {
			command: 'gitlabMergeRequests.openDescription',
			title: 'Open Merge Request Description',
			arguments: [],
		};
	}
}

export class CategoryNode extends MrTreeNode {
	constructor(label: string, contextValue: string, icon: string, children: MrTreeNode[] = []) {
		super(label, vscode.TreeItemCollapsibleState.Expanded);
		this.contextValue = contextValue;
		this.iconPath = new vscode.ThemeIcon(icon);
		this.children = children;
	}
}

export class DirectoryNode extends MrTreeNode {
	constructor(label: string, children: MrTreeNode[]) {
		super(label, vscode.TreeItemCollapsibleState.Expanded);
		this.contextValue = 'mrDirectory';
		this.iconPath = vscode.ThemeIcon.Folder;
		this.resourceUri = vscode.Uri.file(label);
		this.children = children;
	}
}

export class FileChangeNode extends MrTreeNode {
	constructor(
		readonly change: GitLabChange,
		readonly ctx: ActiveMrContext,
		commentCount: number,
		viewed: boolean,
		labelOverride?: string,
	) {
		const filePath = change.new_path || change.old_path;
		super(labelOverride ?? path.basename(filePath), vscode.TreeItemCollapsibleState.None);
		this.filePath = filePath;
		this.resourceUri = vscode.Uri.file(filePath);
		this.contextValue = viewed ? 'mrFileChange:viewed' : 'mrFileChange:unviewed';
		this.iconPath = vscode.ThemeIcon.File;
		const dir = path.dirname(filePath);
		const parts: string[] = [statusLetter(change)];
		if (labelOverride === undefined && dir !== '.') {
			parts.push(dir);
		}
		if (commentCount > 0) {
			parts.push(`${commentCount} comment${commentCount === 1 ? '' : 's'}`);
		}
		this.description = parts.join(' \u00b7 ');
		this.tooltip = `${filePath}\n${statusLabel(change)}`;
		this.checkboxState = viewed
			? vscode.TreeItemCheckboxState.Checked
			: vscode.TreeItemCheckboxState.Unchecked;
		this.command = {
			command: 'gitlabMergeRequests.openFileDiff',
			title: 'Open Diff',
			arguments: [this],
		};
	}

	readonly filePath: string;
}

export class CommitNode extends MrTreeNode {
	private loaded = false;
	loadError: string | undefined;

	constructor(
		readonly commit: GitLabCommit,
		readonly ctx: ActiveMrContext,
	) {
		super(commit.title, vscode.TreeItemCollapsibleState.Collapsed);
		this.contextValue = 'mrCommit';
		this.iconPath = new vscode.ThemeIcon('git-commit');
		this.description = `${commit.short_id} \u00b7 ${commit.author_name}`;
		this.tooltip = `${commit.message}\n\n${commit.author_name} \u00b7 ${new Date(commit.authored_date).toLocaleString()}`;
	}

	async ensureChildren(service: GitLabService): Promise<MrTreeNode[]> {
		if (this.loaded) {
			return this.children;
		}
		try {
			await service.initialize();
			const { commit, diffs, parentSha } = await service.getCommitWithDiff(this.ctx.projectId, this.commit.id);
			this.commit.parent_ids = commit.parent_ids;
			const fileNodes = diffs.map(
				(diff) => new CommitFileNode(diff, this.ctx, commit, parentSha),
			);
			const useTree =
				vscode.workspace
					.getConfiguration('gitlabMergeRequests')
					.get<FileListLayout>('fileListLayout', 'tree') === 'tree';
			this.children =
				useTree && fileNodes.length > 1
					? buildCommitDirectoryTree(fileNodes)
					: fileNodes.sort((a, b) => a.filePath.localeCompare(b.filePath));
			this.loaded = true;
			this.loadError = undefined;
			this.description = `${commit.short_id} \u00b7 ${diffs.length} file${diffs.length === 1 ? '' : 's'}`;
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			this.loadError = message;
			this.children = [new MessageNode(`Failed to load commit: ${message}`, 'error')];
			this.loaded = true;
		}
		return this.children;
	}
}

export class CommitFileNode extends MrTreeNode {
	readonly filePath: string;

	constructor(
		readonly change: GitLabCommitDiff,
		readonly ctx: ActiveMrContext,
		readonly commit: GitLabCommit,
		readonly parentSha: string,
		labelOverride?: string,
	) {
		const filePath = change.new_path || change.old_path;
		super(labelOverride ?? path.basename(filePath), vscode.TreeItemCollapsibleState.None);
		this.filePath = filePath;
		this.resourceUri = vscode.Uri.file(filePath);
		this.contextValue = 'mrCommitFile';
		this.iconPath = vscode.ThemeIcon.File;
		const dir = path.dirname(filePath);
		const parts: string[] = [statusLetter(change)];
		if (labelOverride === undefined && dir !== '.') {
			parts.push(dir);
		}
		this.description = parts.join(' \u00b7 ');
		this.tooltip = `${filePath}\n${statusLabel(change)}\nCommit ${commit.short_id}`;
		this.command = {
			command: 'gitlabMergeRequests.openCommitFileDiff',
			title: 'Open Commit Diff',
			arguments: [this],
		};
	}
}

class MessageNode extends MrTreeNode {
	constructor(label: string, icon: string) {
		super(label, vscode.TreeItemCollapsibleState.None);
		this.iconPath = new vscode.ThemeIcon(icon);
	}
}

export class ChangesTreeProvider implements vscode.TreeDataProvider<MrTreeNode> {
	private readonly _onDidChangeTreeData = new vscode.EventEmitter<void>();
	readonly onDidChangeTreeData = this._onDidChangeTreeData.event;
	private fileNodes: FileChangeNode[] = [];
	private currentIndex = -1;
	private viewed = new Set<string>();
	private hideViewed = false;
	view: vscode.TreeView<MrTreeNode> | undefined;

	constructor(private readonly service: GitLabService) {}

	get layout(): FileListLayout {
		return vscode.workspace
			.getConfiguration('gitlabMergeRequests')
			.get<FileListLayout>('fileListLayout', 'tree');
	}

	async setLayout(layout: FileListLayout): Promise<void> {
		await vscode.workspace
			.getConfiguration('gitlabMergeRequests')
			.update('fileListLayout', layout, vscode.ConfigurationTarget.Global);
		this.refresh();
	}

	toggleHideViewed(): void {
		this.hideViewed = !this.hideViewed;
		void vscode.commands.executeCommand('setContext', 'gitlabMergeRequests:hideViewedFiles', this.hideViewed);
		this.refresh();
	}

	setViewed(filePath: string, viewed: boolean): void {
		if (viewed) {
			this.viewed.add(filePath);
		} else {
			this.viewed.delete(filePath);
		}
		this.refresh();
	}

	resetViewed(): void {
		this.viewed.clear();
	}

	refresh(): void {
		this._onDidChangeTreeData.fire();
		this.updateTitle();
	}

	updateTitle(): void {
		if (!this.view) {
			return;
		}
		const ctx = this.service.activeMr ?? this.service.viewportMr;
		this.view.title = ctx ? `Changes in Merge Request !${ctx.mr.iid}` : 'Changes in Merge Request';
		this.view.description = ctx ? ctx.projectPath : undefined;
	}

	getTreeItem(element: MrTreeNode): vscode.TreeItem {
		return element;
	}

	async getChildren(element?: MrTreeNode): Promise<MrTreeNode[]> {
		if (element instanceof CommitNode) {
			return element.ensureChildren(this.service);
		}
		if (element) {
			return element.children;
		}

		const ctx = this.service.activeMr ?? this.service.viewportMr;
		if (!ctx) {
			this.fileNodes = [];
			return [];
		}

		return this.buildActiveMrChildren(ctx);
	}

	private buildActiveMrChildren(ctx: ActiveMrContext): MrTreeNode[] {
		const commentCounts = countCommentsByPath(ctx);
		const changes = ctx.changes ?? [];
		this.fileNodes = changes.map((change) => {
			const filePath = change.new_path || change.old_path;
			return new FileChangeNode(
				change,
				ctx,
				commentCounts.get(filePath) ?? 0,
				this.viewed.has(filePath),
			);
		});

		const visibleFiles = this.hideViewed
			? this.fileNodes.filter((n) => !this.viewed.has(n.filePath))
			: this.fileNodes;

		const fileChildren =
			this.layout === 'tree' ? buildDirectoryTree(visibleFiles, this.viewed, commentCounts, ctx) : visibleFiles;

		const commits = ctx.commits ?? [];
		this.updateTitle();
		return [
			new DescriptionNode(ctx),
			new CategoryNode(`Files (${changes.length})`, 'mrFilesCategory', 'files', fileChildren),
			new CategoryNode(
				`Commits (${commits.length})`,
				'mrCommitsCategory',
				'git-commit',
				commits.map((c) => new CommitNode(c, ctx)),
			),
		];
	}

	getNodes(): FileChangeNode[] {
		const ctx = this.service.activeMr ?? this.service.viewportMr;
		if (ctx && !this.fileNodes.length) {
			this.buildActiveMrChildren(ctx);
		}
		return this.fileNodes;
	}

	async openDiff(node: FileChangeNode, opts?: { preview?: boolean; revealLine?: number }): Promise<void> {
		const { change, ctx } = node;
		const diffs = ctx.mr.diff_refs;
		if (!diffs) {
			void vscode.window.showErrorMessage('MR is missing diff refs; cannot open review diff.');
			return;
		}

		const filePath = change.new_path || change.old_path;
		const oldPath = change.old_path || filePath;
		const newPath = change.new_path || filePath;
		const baseUri = toMrFileUri({
			projectId: ctx.projectId,
			iid: ctx.mr.iid,
			side: 'base',
			filePath: oldPath,
			sha: diffs.base_sha || diffs.start_sha,
		});
		const headUri = toMrFileUri({
			projectId: ctx.projectId,
			iid: ctx.mr.iid,
			side: 'head',
			filePath: newPath,
			sha: diffs.head_sha,
		});

		const title = `${path.basename(filePath)} (Merge Request)`;
		const selection =
			opts?.revealLine !== undefined
				? new vscode.Range(Math.max(opts.revealLine, 0), 0, Math.max(opts.revealLine, 0), 0)
				: undefined;

		await vscode.commands.executeCommand('vscode.diff', baseUri, headUri, title, {
			preview: opts?.preview ?? true,
			preserveFocus: false,
			selection,
		} satisfies vscode.TextDocumentShowOptions);

		this.currentIndex = this.getNodes().findIndex((n) => n.filePath === filePath);
	}

	async openCommitFileDiff(node: CommitFileNode, opts?: { preview?: boolean }): Promise<void> {
		const { change, ctx, commit, parentSha } = node;
		const filePath = change.new_path || change.old_path;
		const oldPath = change.old_path || filePath;
		const newPath = change.new_path || filePath;

		const baseUri = toMrFileUri({
			projectId: ctx.projectId,
			iid: ctx.mr.iid,
			side: 'base',
			filePath: oldPath,
			sha: parentSha || '0000000000000000000000000000000000000000',
		});
		const headUri = toMrFileUri({
			projectId: ctx.projectId,
			iid: ctx.mr.iid,
			side: 'head',
			filePath: newPath,
			sha: commit.id,
		});

		const title = `${filePath} from ${commit.short_id}`;
		await vscode.commands.executeCommand('vscode.diff', baseUri, headUri, title, {
			preview: opts?.preview ?? true,
			preserveFocus: false,
		} satisfies vscode.TextDocumentShowOptions);
	}

	async openCommit(node: CommitNode): Promise<void> {
		const children = await node.ensureChildren(this.service);
		const firstFile = findFirstCommitFile(children);
		if (!firstFile) {
			void vscode.window.showInformationMessage(
				node.loadError ? `Could not load commit: ${node.loadError}` : 'No file changes in this commit',
			);
			return;
		}
		this.refresh();
		await this.openCommitFileDiff(firstFile);
	}

	async openCommitBySha(sha: string): Promise<void> {
		const ctx = this.service.activeMr ?? this.service.viewportMr;
		if (!ctx) {
			void vscode.window.showWarningMessage('No active merge request');
			return;
		}
		const commit = (ctx.commits ?? []).find(
			(c) => c.id === sha || c.short_id === sha || c.id.startsWith(sha),
		);
		if (!commit) {
			void vscode.window.showWarningMessage(`Commit not found on this MR: ${sha}`);
			return;
		}
		await this.openCommit(new CommitNode(commit, ctx));
	}

	async openFileByPath(filePath: string, revealLine?: number): Promise<void> {
		const node = this.getNodes().find((n) => n.filePath === filePath);
		if (!node) {
			void vscode.window.showWarningMessage(`File not in MR changes: ${filePath}`);
			return;
		}
		await this.openDiff(node, { preview: true, revealLine });
	}

	async openNext(): Promise<void> {
		const nodes = this.getNodes();
		if (!nodes.length) {
			return;
		}
		this.currentIndex = Math.min(this.currentIndex + 1, nodes.length - 1);
		if (this.currentIndex < 0) {
			this.currentIndex = 0;
		}
		await this.openDiff(nodes[this.currentIndex]);
	}

	async openPrevious(): Promise<void> {
		const nodes = this.getNodes();
		if (!nodes.length) {
			return;
		}
		this.currentIndex = Math.max(this.currentIndex - 1, 0);
		await this.openDiff(nodes[this.currentIndex]);
	}

	async openFirst(): Promise<void> {
		const nodes = this.getNodes();
		if (!nodes.length) {
			void vscode.window.showInformationMessage('No file changes on this merge request');
			return;
		}
		this.currentIndex = 0;
		await this.openDiff(nodes[0]);
	}
}

function findFirstCommitFile(nodes: MrTreeNode[]): CommitFileNode | undefined {
	for (const node of nodes) {
		if (node instanceof CommitFileNode) {
			return node;
		}
		const nested = findFirstCommitFile(node.children);
		if (nested) {
			return nested;
		}
	}
	return undefined;
}

function statusLabel(change: Pick<GitLabChange, 'new_file' | 'deleted_file' | 'renamed_file' | 'old_path'>): string {
	if (change.new_file) {
		return 'Added';
	}
	if (change.deleted_file) {
		return 'Deleted';
	}
	if (change.renamed_file) {
		return `Renamed from ${change.old_path}`;
	}
	return 'Modified';
}

function statusLetter(change: Pick<GitLabChange, 'new_file' | 'deleted_file' | 'renamed_file'>): string {
	if (change.new_file) {
		return 'A';
	}
	if (change.deleted_file) {
		return 'D';
	}
	if (change.renamed_file) {
		return 'R';
	}
	return 'M';
}

function buildCommitDirectoryTree(files: CommitFileNode[]): MrTreeNode[] {
	interface Dir {
		dirs: Map<string, Dir>;
		files: CommitFileNode[];
	}
	const root: Dir = { dirs: new Map(), files: [] };

	for (const file of files) {
		const segments = file.filePath.split('/');
		const fileName = segments.pop()!;
		let cursor = root;
		for (const segment of segments) {
			let next = cursor.dirs.get(segment);
			if (!next) {
				next = { dirs: new Map(), files: [] };
				cursor.dirs.set(segment, next);
			}
			cursor = next;
		}
		cursor.files.push(
			new CommitFileNode(file.change, file.ctx, file.commit, file.parentSha, fileName),
		);
	}

	function toNodes(dir: Dir): MrTreeNode[] {
		const nodes: MrTreeNode[] = [];
		for (const [name, child] of [...dir.dirs.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
			let label = name;
			let current = child;
			while (current.files.length === 0 && current.dirs.size === 1) {
				const [childName, grandChild] = [...current.dirs.entries()][0];
				label = `${label}/${childName}`;
				current = grandChild;
			}
			nodes.push(new DirectoryNode(label, toNodes(current)));
		}
		nodes.push(...dir.files.sort((a, b) => String(a.label).localeCompare(String(b.label))));
		return nodes;
	}

	return toNodes(root);
}

/** Collapses single-child directory chains the way the GitHub extension does. */
function buildDirectoryTree(
	files: FileChangeNode[],
	viewed: Set<string>,
	commentCounts: Map<string, number>,
	ctx: ActiveMrContext,
): MrTreeNode[] {
	interface Dir {
		dirs: Map<string, Dir>;
		files: FileChangeNode[];
	}
	const root: Dir = { dirs: new Map(), files: [] };

	for (const file of files) {
		const segments = file.filePath.split('/');
		const fileName = segments.pop()!;
		let cursor = root;
		for (const segment of segments) {
			let next = cursor.dirs.get(segment);
			if (!next) {
				next = { dirs: new Map(), files: [] };
				cursor.dirs.set(segment, next);
			}
			cursor = next;
		}
		cursor.files.push(
			new FileChangeNode(
				file.change,
				ctx,
				commentCounts.get(file.filePath) ?? 0,
				viewed.has(file.filePath),
				fileName,
			),
		);
	}

	function toNodes(dir: Dir): MrTreeNode[] {
		const nodes: MrTreeNode[] = [];
		for (const [name, child] of [...dir.dirs.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
			let label = name;
			let current = child;
			while (current.files.length === 0 && current.dirs.size === 1) {
				const [childName, grandChild] = [...current.dirs.entries()][0];
				label = `${label}/${childName}`;
				current = grandChild;
			}
			nodes.push(new DirectoryNode(label, toNodes(current)));
		}
		nodes.push(...dir.files.sort((a, b) => String(a.label).localeCompare(String(b.label))));
		return nodes;
	}

	return toNodes(root);
}

function countCommentsByPath(ctx: ActiveMrContext): Map<string, number> {
	const map = new Map<string, number>();
	for (const discussion of ctx.discussions ?? []) {
		const note = discussion.notes.find((n) => n.position?.new_path || n.position?.old_path);
		const filePath = note?.position?.new_path || note?.position?.old_path;
		if (!filePath || !discussion.notes.some((n) => !n.system)) {
			continue;
		}
		map.set(filePath, (map.get(filePath) ?? 0) + 1);
	}
	return map;
}
