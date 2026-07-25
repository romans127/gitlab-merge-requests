import * as vscode from 'vscode';
import { GitLabClient, parseQueryString } from './client';
import { CredentialStore } from './credentials';
import { detectGitLabRemotes, getCurrentBranch } from './remotes';
import type {
	ActiveMrContext,
	CreateMergeRequestInput,
	GitLabCommit,
	GitLabCommitDiff,
	GitLabDiscussion,
	GitLabJob,
	GitLabLabel,
	GitLabMember,
	GitLabMergeRequest,
	GitLabMilestone,
	GitLabProject,
	MrQuery,
	ParsedRemote,
	UpdateMergeRequestInput,
} from './types';

export interface MrListItem {
	project: GitLabProject;
	remote: ParsedRemote;
	mr: GitLabMergeRequest;
}

export class GitLabService {
	private client: GitLabClient | undefined;
	private projectCache = new Map<string, GitLabProject>();
	activeMr: ActiveMrContext | undefined;
	viewportMr: ActiveMrContext | undefined;

	constructor(private readonly credentials: CredentialStore) {}

	async initialize(): Promise<boolean> {
		const session = await this.credentials.ensureSession();
		if (!session) {
			this.client = undefined;
			return false;
		}
		this.client = new GitLabClient(session.instanceUrl, session.token);
		return true;
	}

	requireClient(): GitLabClient {
		if (!this.client) {
			throw new Error('Not signed in to GitLab');
		}
		return this.client;
	}

	get username(): string {
		return this.credentials.currentUser?.username ?? 'you';
	}

	get currentUserAvatar(): string | undefined {
		return this.credentials.currentUser?.avatar_url;
	}

	getQueries(): MrQuery[] {
		return vscode.workspace.getConfiguration('gitlabMergeRequests').get<MrQuery[]>('queries') ?? [];
	}

	async getPrimaryRemote(): Promise<ParsedRemote | undefined> {
		const remotes = vscode.workspace.getConfiguration('gitlabMergeRequests').get<string[]>('remotes') ?? ['origin', 'upstream'];
		const found = await detectGitLabRemotes(remotes, this.credentials.instanceUrl);
		return found[0];
	}

	async getProjectForRemote(remote: ParsedRemote): Promise<GitLabProject> {
		const cached = this.projectCache.get(remote.pathWithNamespace);
		if (cached) {
			return cached;
		}
		const project = await this.requireClient().getProject(remote.pathWithNamespace);
		this.projectCache.set(remote.pathWithNamespace, project);
		return project;
	}

	async listQueryMergeRequests(query: MrQuery): Promise<MrListItem[]> {
		const remotes = vscode.workspace.getConfiguration('gitlabMergeRequests').get<string[]>('remotes') ?? ['origin', 'upstream'];
		const found = await detectGitLabRemotes(remotes, this.credentials.instanceUrl);
		if (!found.length) {
			return [];
		}

		const user = this.credentials.currentUser;
		if (!user) {
			return [];
		}

		const filters = parseQueryString(query.query, user.username);
		const client = this.requireClient();
		const items: MrListItem[] = [];

		for (const remote of found) {
			const project = await this.getProjectForRemote(remote);
			const mrs = await client.listMergeRequests(project.id, filters);
			for (const mr of mrs) {
				items.push({ project, remote, mr });
			}
		}

		return items;
	}

	async loadMrContext(project: GitLabProject, iid: number, asActive = true): Promise<ActiveMrContext> {
		const client = this.requireClient();
		const [mr, changesPayload, discussions, approvals, pipelines, commits] = await Promise.all([
			client.getMergeRequest(project.id, iid),
			client.getMergeRequestChanges(project.id, iid).catch(() => undefined),
			client.listDiscussions(project.id, iid).catch(() => [] as GitLabDiscussion[]),
			client.getApprovals(project.id, iid).catch(() => undefined),
			client.listMergeRequestPipelines(project.id, iid).catch(() => []),
			client.listMergeRequestCommits(project.id, iid).catch(() => [] as GitLabCommit[]),
		]);

		const pipeline =
			pipelines.find((p) => p.sha === mr.sha) ??
			pipelines[0] ??
			null;

		const jobs = pipeline ? await client.getPipelineJobs(project.id, pipeline.id).catch(() => [] as GitLabJob[]) : [];

		const context: ActiveMrContext = {
			projectPath: project.path_with_namespace,
			projectId: project.id,
			project,
			mr,
			changes: changesPayload?.changes,
			discussions,
			approvals,
			pipeline,
			jobs,
			commits,
		};

		this.viewportMr = context;
		if (asActive) {
			this.activeMr = context;
			await vscode.commands.executeCommand('setContext', 'gitlabMergeRequests:hasActiveMr', true);
		}
		return context;
	}

	async reloadContext(ctx: ActiveMrContext): Promise<ActiveMrContext> {
		const project = ctx.project ?? {
			id: ctx.projectId,
			path_with_namespace: ctx.projectPath,
			name: ctx.projectPath,
			default_branch: ctx.mr.target_branch,
			web_url: ctx.mr.web_url,
			http_url_to_repo: '',
			ssh_url_to_repo: '',
		};
		return this.loadMrContext(project, ctx.mr.iid, this.activeMr?.mr.iid === ctx.mr.iid);
	}

	async updateMergeRequest(projectId: number, iid: number, input: UpdateMergeRequestInput): Promise<GitLabMergeRequest> {
		return this.requireClient().updateMergeRequest(projectId, iid, input);
	}

	async addComment(projectId: number, iid: number, body: string): Promise<void> {
		await this.requireClient().createNote(projectId, iid, body);
	}

	async listLabels(projectId: number): Promise<GitLabLabel[]> {
		return this.requireClient().listProjectLabels(projectId).catch(() => []);
	}

	async listMilestones(projectId: number): Promise<GitLabMilestone[]> {
		return this.requireClient().listProjectMilestones(projectId).catch(() => []);
	}

	async listMembers(projectId: number): Promise<GitLabMember[]> {
		return this.requireClient().listProjectMembers(projectId).catch(() => []);
	}

	async getCommitWithDiff(
		projectId: number,
		sha: string,
	): Promise<{ commit: GitLabCommit; diffs: GitLabCommitDiff[]; parentSha: string }> {
		const client = this.requireClient();
		const [commit, diffs] = await Promise.all([
			client.getCommit(projectId, sha),
			client.getCommitDiff(projectId, sha),
		]);
		const parentSha = commit.parent_ids?.[0] ?? '';
		return { commit, diffs, parentSha };
	}

	async approve(projectId: number, iid: number): Promise<void> {
		await this.requireClient().approve(projectId, iid);
	}

	async unapprove(projectId: number, iid: number): Promise<void> {
		await this.requireClient().unapprove(projectId, iid);
	}

	async merge(projectId: number, iid: number, method?: 'merge' | 'squash' | 'rebase_merge'): Promise<GitLabMergeRequest> {
		const resolved =
			method ??
			vscode.workspace
				.getConfiguration('gitlabMergeRequests')
				.get<'merge' | 'squash' | 'rebase_merge'>('defaultMergeMethod', 'merge');
		if (resolved === 'rebase_merge') {
			await this.requireClient().rebase(projectId, iid).catch(() => undefined);
		}
		return this.requireClient().merge(projectId, iid, { merge_method: resolved, squash: resolved === 'squash' });
	}

	async createMergeRequest(input: Omit<CreateMergeRequestInput, 'source_branch' | 'target_branch'> & {
		source_branch?: string;
		target_branch?: string;
	}): Promise<GitLabMergeRequest> {
		const remote = await this.getPrimaryRemote();
		if (!remote) {
			throw new Error('No GitLab remote detected. Check gitlabMergeRequests.remotes.');
		}
		const project = await this.getProjectForRemote(remote);
		const source = input.source_branch || (await getCurrentBranch());
		if (!source) {
			throw new Error('Could not determine source branch');
		}
		const target = input.target_branch || project.default_branch;
		return this.requireClient().createMergeRequest(project.id, {
			title: input.title,
			description: input.description,
			source_branch: source,
			target_branch: target,
			draft: input.draft,
		});
	}

	async resolveDiscussion(projectId: number, iid: number, discussionId: string, resolved = true): Promise<void> {
		await this.requireClient().resolveDiscussion(projectId, iid, discussionId, resolved);
	}

	async addDiscussionNote(projectId: number, iid: number, discussionId: string, body: string): Promise<void> {
		await this.requireClient().addDiscussionNote(projectId, iid, discussionId, body);
	}

	async createDiscussion(
		projectId: number,
		iid: number,
		body: string,
		position?: {
			base_sha: string;
			start_sha: string;
			head_sha: string;
			old_path: string;
			new_path: string;
			position_type: 'text';
			new_line?: number;
			old_line?: number;
		},
	): Promise<GitLabDiscussion> {
		return this.requireClient().createDiscussion(projectId, iid, body, position);
	}

	formatMrContext(ctx: ActiveMrContext): string {
		const files = (ctx.changes ?? []).map((c) => `- ${c.new_path || c.old_path}`).join('\n');
		const discussions = (ctx.discussions ?? [])
			.filter((d) => !d.individual_note || d.notes.some((n) => n.resolvable))
			.map((d) => {
				const first = d.notes[0];
				const resolved = first?.resolved ? 'resolved' : 'open';
				return `- [${resolved}] ${d.id}: ${first?.body?.slice(0, 200) ?? ''}`;
			})
			.join('\n');
		const approvals = (ctx.approvals?.approved_by ?? []).map((a) => a.user.username).join(', ') || 'none';
		return [
			`# Merge Request !${ctx.mr.iid}: ${ctx.mr.title}`,
			`Project: ${ctx.projectPath}`,
			`State: ${ctx.mr.state}`,
			`Source: ${ctx.mr.source_branch} → ${ctx.mr.target_branch}`,
			`Author: @${ctx.mr.author.username}`,
			`URL: ${ctx.mr.web_url}`,
			`Approvals: ${approvals}`,
			`Pipeline: ${ctx.pipeline?.status ?? 'unknown'}`,
			'',
			'## Description',
			ctx.mr.description || '(empty)',
			'',
			'## Changed files',
			files || '(none loaded)',
			'',
			'## Discussions',
			discussions || '(none)',
		].join('\n');
	}
}
