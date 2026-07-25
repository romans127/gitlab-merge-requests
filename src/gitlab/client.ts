import type {
	CreateMergeRequestInput,
	GitLabApprovalState,
	GitLabChange,
	GitLabCommit,
	GitLabCommitDiff,
	GitLabDiscussion,
	GitLabJob,
	GitLabLabel,
	GitLabMember,
	GitLabMergeRequest,
	GitLabMergeRequestDiffVersion,
	GitLabMilestone,
	GitLabNote,
	GitLabPipeline,
	GitLabProject,
	GitLabRepositoryCompare,
	GitLabUser,
	UpdateMergeRequestInput,
} from './types';

export class GitLabApiError extends Error {
	constructor(
		message: string,
		readonly status: number,
		readonly body?: string,
	) {
		super(message);
		this.name = 'GitLabApiError';
	}
}

export class GitLabClient {
	constructor(
		readonly instanceUrl: string,
		private readonly token: string,
	) {}

	private async request<T>(method: string, path: string, body?: unknown, query?: Record<string, string | number | undefined>): Promise<T> {
		const { items } = await this.requestPage<T>(method, path, body, query);
		return items;
	}

	private async requestPage<T>(
		method: string,
		path: string,
		body?: unknown,
		query?: Record<string, string | number | undefined>,
	): Promise<{ items: T; hasNext: boolean }> {
		const url = new URL(`${this.instanceUrl}/api/v4${path}`);
		if (query) {
			for (const [key, value] of Object.entries(query)) {
				if (value !== undefined && value !== '') {
					url.searchParams.set(key, String(value));
				}
			}
		}

		const res = await fetch(url, {
			method,
			headers: {
				'PRIVATE-TOKEN': this.token,
				Accept: 'application/json',
				...(body ? { 'Content-Type': 'application/json' } : {}),
			},
			body: body ? JSON.stringify(body) : undefined,
		});

		const text = await res.text();
		if (!res.ok) {
			throw new GitLabApiError(`GitLab API ${method} ${path} failed (${res.status})`, res.status, text);
		}
		const link = res.headers.get('link') || res.headers.get('Link') || '';
		const hasNext = /rel="next"/.test(link);
		if (!text) {
			return { items: undefined as T, hasNext: false };
		}
		return { items: JSON.parse(text) as T, hasNext };
	}

	getCurrentUser(): Promise<GitLabUser> {
		return this.request<GitLabUser>('GET', '/user');
	}

	getProject(pathWithNamespace: string): Promise<GitLabProject> {
		return this.request<GitLabProject>('GET', `/projects/${encodeURIComponent(pathWithNamespace)}`);
	}

	listMergeRequests(projectId: number | string, filters: Record<string, string | number | undefined> = {}): Promise<GitLabMergeRequest[]> {
		return this.request<GitLabMergeRequest[]>('GET', `/projects/${encodeURIComponent(String(projectId))}/merge_requests`, undefined, {
			per_page: 50,
			...filters,
		});
	}

	getMergeRequest(projectId: number | string, iid: number): Promise<GitLabMergeRequest> {
		return this.request<GitLabMergeRequest>('GET', `/projects/${encodeURIComponent(String(projectId))}/merge_requests/${iid}`);
	}

	getMergeRequestChanges(projectId: number | string, iid: number): Promise<GitLabMergeRequest & { changes: GitLabChange[] }> {
		return this.request('GET', `/projects/${encodeURIComponent(String(projectId))}/merge_requests/${iid}/changes`);
	}

	listMergeRequestCommits(projectId: number | string, iid: number): Promise<GitLabCommit[]> {
		return this.request('GET', `/projects/${encodeURIComponent(String(projectId))}/merge_requests/${iid}/commits`, undefined, {
			per_page: 100,
		});
	}

	getCommit(projectId: number | string, sha: string): Promise<GitLabCommit> {
		return this.request('GET', `/projects/${encodeURIComponent(String(projectId))}/repository/commits/${encodeURIComponent(sha)}`);
	}

	getCommitDiff(projectId: number | string, sha: string): Promise<GitLabCommitDiff[]> {
		return this.request('GET', `/projects/${encodeURIComponent(String(projectId))}/repository/commits/${encodeURIComponent(sha)}/diff`, undefined, {
			per_page: 100,
		});
	}

	getMergeRequestDiffVersion(
		projectId: number | string,
		iid: number,
		versionId: number,
	): Promise<GitLabMergeRequestDiffVersion> {
		return this.request(
			'GET',
			`/projects/${encodeURIComponent(String(projectId))}/merge_requests/${iid}/versions/${versionId}`,
		);
	}

	compareRepository(projectId: number | string, from: string, to: string): Promise<GitLabRepositoryCompare> {
		return this.request('GET', `/projects/${encodeURIComponent(String(projectId))}/repository/compare`, undefined, {
			from,
			to,
			straight: 'true',
		});
	}

	listMergeRequestPipelines(projectId: number | string, iid: number): Promise<GitLabPipeline[]> {
		return this.request('GET', `/projects/${encodeURIComponent(String(projectId))}/merge_requests/${iid}/pipelines`, undefined, {
			per_page: 10,
		});
	}

	updateMergeRequest(projectId: number | string, iid: number, input: UpdateMergeRequestInput): Promise<GitLabMergeRequest> {
		return this.request('PUT', `/projects/${encodeURIComponent(String(projectId))}/merge_requests/${iid}`, input);
	}

	createNote(projectId: number | string, iid: number, body: string): Promise<GitLabNote> {
		return this.request('POST', `/projects/${encodeURIComponent(String(projectId))}/merge_requests/${iid}/notes`, { body });
	}

	listProjectLabels(projectId: number | string): Promise<GitLabLabel[]> {
		return this.request('GET', `/projects/${encodeURIComponent(String(projectId))}/labels`, undefined, { per_page: 100 });
	}

	listProjectMilestones(projectId: number | string): Promise<GitLabMilestone[]> {
		return this.request('GET', `/projects/${encodeURIComponent(String(projectId))}/milestones`, undefined, {
			per_page: 100,
			state: 'active',
		});
	}

	listProjectMembers(projectId: number | string, search?: string): Promise<GitLabMember[]> {
		return this.request('GET', `/projects/${encodeURIComponent(String(projectId))}/members/all`, undefined, {
			per_page: 100,
			query: search,
		});
	}

	rebase(projectId: number | string, iid: number): Promise<{ rebase_in_progress?: boolean }> {
		return this.request('PUT', `/projects/${encodeURIComponent(String(projectId))}/merge_requests/${iid}/rebase`);
	}

	async listDiscussions(projectId: number | string, iid: number): Promise<GitLabDiscussion[]> {
		const all: GitLabDiscussion[] = [];
		let page = 1;
		for (;;) {
			const batch = await this.requestPage<GitLabDiscussion[]>(
				'GET',
				`/projects/${encodeURIComponent(String(projectId))}/merge_requests/${iid}/discussions`,
				undefined,
				{ per_page: 100, page },
			);
			all.push(...batch.items);
			if (!batch.hasNext || batch.items.length === 0) {
				break;
			}
			page += 1;
			if (page > 20) {
				break;
			}
		}
		return all;
	}

	createDiscussion(
		projectId: number | string,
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
		return this.request('POST', `/projects/${encodeURIComponent(String(projectId))}/merge_requests/${iid}/discussions`, {
			body,
			position,
		});
	}

	addDiscussionNote(projectId: number | string, iid: number, discussionId: string, body: string): Promise<GitLabNote> {
		return this.request('POST', `/projects/${encodeURIComponent(String(projectId))}/merge_requests/${iid}/discussions/${encodeURIComponent(discussionId)}/notes`, {
			body,
		});
	}

	resolveDiscussion(projectId: number | string, iid: number, discussionId: string, resolved: boolean): Promise<GitLabDiscussion> {
		return this.request('PUT', `/projects/${encodeURIComponent(String(projectId))}/merge_requests/${iid}/discussions/${encodeURIComponent(discussionId)}`, {
			resolved,
		});
	}

	getApprovals(projectId: number | string, iid: number): Promise<GitLabApprovalState> {
		return this.request('GET', `/projects/${encodeURIComponent(String(projectId))}/merge_requests/${iid}/approvals`);
	}

	approve(projectId: number | string, iid: number): Promise<GitLabApprovalState> {
		return this.request('POST', `/projects/${encodeURIComponent(String(projectId))}/merge_requests/${iid}/approve`);
	}

	unapprove(projectId: number | string, iid: number): Promise<GitLabApprovalState> {
		return this.request('POST', `/projects/${encodeURIComponent(String(projectId))}/merge_requests/${iid}/unapprove`);
	}

	merge(
		projectId: number | string,
		iid: number,
		options: { merge_method?: 'merge' | 'squash' | 'rebase_merge'; squash?: boolean; should_remove_source_branch?: boolean } = {},
	): Promise<GitLabMergeRequest> {
		const body: Record<string, unknown> = {
			should_remove_source_branch: options.should_remove_source_branch ?? false,
		};
		if (options.merge_method === 'squash' || options.squash) {
			body.squash = true;
		}
		return this.request('PUT', `/projects/${encodeURIComponent(String(projectId))}/merge_requests/${iid}/merge`, body);
	}

	createMergeRequest(projectId: number | string, input: CreateMergeRequestInput): Promise<GitLabMergeRequest> {
		return this.request('POST', `/projects/${encodeURIComponent(String(projectId))}/merge_requests`, input);
	}

	listPipelines(projectId: number | string, ref?: string): Promise<GitLabPipeline[]> {
		return this.request('GET', `/projects/${encodeURIComponent(String(projectId))}/pipelines`, undefined, {
			ref,
			per_page: 5,
		});
	}

	getPipelineJobs(projectId: number | string, pipelineId: number): Promise<GitLabJob[]> {
		return this.request('GET', `/projects/${encodeURIComponent(String(projectId))}/pipelines/${pipelineId}/jobs`, undefined, {
			per_page: 100,
		});
	}

	getFileRaw(projectId: number | string, filePath: string, ref: string): Promise<string> {
		const encodedPath = encodeURIComponent(filePath);
		return this.requestRaw('GET', `/projects/${encodeURIComponent(String(projectId))}/repository/files/${encodedPath}/raw`, { ref });
	}

	/**
	 * Download a markdown upload by secret + filename (private-token auth).
	 * @see https://docs.gitlab.com/api/project_markdown_uploads/
	 */
	getUpload(
		projectId: number | string,
		secret: string,
		filename: string,
	): Promise<{ data: Uint8Array; contentType: string }> {
		const path = `/projects/${encodeURIComponent(String(projectId))}/uploads/${encodeURIComponent(secret)}/${encodeURIComponent(filename)}`;
		return this.requestBinary('GET', path);
	}

	private async requestRaw(method: string, path: string, query?: Record<string, string | number | undefined>): Promise<string> {
		const url = new URL(`${this.instanceUrl}/api/v4${path}`);
		if (query) {
			for (const [key, value] of Object.entries(query)) {
				if (value !== undefined && value !== '') {
					url.searchParams.set(key, String(value));
				}
			}
		}
		const res = await fetch(url, {
			method,
			headers: {
				'PRIVATE-TOKEN': this.token,
			},
		});
		const text = await res.text();
		if (!res.ok) {
			throw new GitLabApiError(`GitLab API ${method} ${path} failed (${res.status})`, res.status, text);
		}
		return text;
	}

	private async requestBinary(
		method: string,
		path: string,
		query?: Record<string, string | number | undefined>,
	): Promise<{ data: Uint8Array; contentType: string }> {
		const url = new URL(`${this.instanceUrl}/api/v4${path}`);
		if (query) {
			for (const [key, value] of Object.entries(query)) {
				if (value !== undefined && value !== '') {
					url.searchParams.set(key, String(value));
				}
			}
		}
		const res = await fetch(url, {
			method,
			headers: {
				'PRIVATE-TOKEN': this.token,
			},
		});
		if (!res.ok) {
			const text = await res.text();
			throw new GitLabApiError(`GitLab API ${method} ${path} failed (${res.status})`, res.status, text);
		}
		const data = new Uint8Array(await res.arrayBuffer());
		const contentType = res.headers.get('content-type') || 'application/octet-stream';
		return { data, contentType };
	}
}

export function parseQueryString(query: string, username: string): Record<string, string> {
	const replaced = query.replaceAll('${user}', username);
	const params = new URLSearchParams(replaced);
	const out: Record<string, string> = {};
	for (const [key, value] of params.entries()) {
		out[key] = value;
	}
	return out;
}
