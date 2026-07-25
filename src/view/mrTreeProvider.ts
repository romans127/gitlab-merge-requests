import * as vscode from 'vscode';
import type { GitLabService, MrListItem } from '../gitlab/service';
import type { MrQuery } from '../gitlab/types';

export class QueryNode extends vscode.TreeItem {
	constructor(readonly query: MrQuery) {
		super(query.label, vscode.TreeItemCollapsibleState.Expanded);
		this.contextValue = 'mrQuery';
		this.iconPath = new vscode.ThemeIcon('filter');
	}
}

export class MergeRequestNode extends vscode.TreeItem {
	constructor(readonly item: MrListItem) {
		super(`!${item.mr.iid} ${item.mr.title}`, vscode.TreeItemCollapsibleState.None);
		this.contextValue = 'mergeRequest';
		this.description = `${item.mr.source_branch} → ${item.mr.target_branch}`;
		this.tooltip = `${item.project.path_with_namespace}\n@${item.mr.author.username}\n${item.mr.web_url}`;
		this.iconPath = new vscode.ThemeIcon(item.mr.draft ? 'git-pull-request-draft' : 'git-pull-request');
		this.command = {
			command: 'gitlabMergeRequests.openMr',
			title: 'Open Merge Request',
			arguments: [this],
		};
	}
}

export class FindMergeRequestsProvider implements vscode.TreeDataProvider<vscode.TreeItem> {
	private readonly _onDidChangeTreeData = new vscode.EventEmitter<vscode.TreeItem | undefined | null | void>();
	readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

	constructor(private readonly service: GitLabService) {}

	refresh(): void {
		this._onDidChangeTreeData.fire();
	}

	getTreeItem(element: vscode.TreeItem): vscode.TreeItem {
		return element;
	}

	async getChildren(element?: vscode.TreeItem): Promise<vscode.TreeItem[]> {
		if (!(await this.service.initialize())) {
			return [];
		}

		if (!element) {
			return this.service.getQueries().map((q) => new QueryNode(q));
		}

		if (element instanceof QueryNode) {
			try {
				const items = await this.service.listQueryMergeRequests(element.query);
				if (!items.length) {
					const empty = new vscode.TreeItem('No merge requests');
					empty.iconPath = new vscode.ThemeIcon('info');
					return [empty];
				}
				return items.map((item) => new MergeRequestNode(item));
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				const errorItem = new vscode.TreeItem(`Error: ${message}`);
				errorItem.iconPath = new vscode.ThemeIcon('error');
				return [errorItem];
			}
		}

		return [];
	}
}
