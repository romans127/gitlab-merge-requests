export interface GitLabUser {
	id: number;
	username: string;
	name: string;
	avatar_url?: string;
	web_url?: string;
}

export interface GitLabProject {
	id: number;
	path_with_namespace: string;
	name: string;
	default_branch: string;
	web_url: string;
	http_url_to_repo: string;
	ssh_url_to_repo: string;
}

export interface GitLabMergeRequest {
	id: number;
	iid: number;
	project_id: number;
	title: string;
	description: string | null;
	state: string;
	milestone?: GitLabMilestone | null;
	force_remove_source_branch?: boolean | null;
	squash?: boolean;
	blocking_discussions_resolved?: boolean;
	changes_count?: string;
	merged_at: string | null;
	created_at: string;
	updated_at: string;
	target_branch: string;
	source_branch: string;
	web_url: string;
	draft: boolean;
	work_in_progress?: boolean;
	author: GitLabUser;
	assignees: GitLabUser[];
	reviewers: GitLabUser[];
	labels: string[];
	merge_status: string;
	detailed_merge_status?: string;
	has_conflicts: boolean;
	sha: string;
	diff_refs?: {
		base_sha: string;
		head_sha: string;
		start_sha: string;
	};
	user?: {
		can_merge: boolean;
	};
}

export interface GitLabChange {
	old_path: string;
	new_path: string;
	a_mode: string;
	b_mode: string;
	new_file: boolean;
	renamed_file: boolean;
	deleted_file: boolean;
	diff: string;
}

export interface GitLabLineRangeBound {
	line_code?: string;
	type?: 'new' | 'old' | null;
	old_line?: number | null;
	new_line?: number | null;
}

export interface GitLabNotePosition {
	base_sha: string;
	start_sha: string;
	head_sha: string;
	old_path: string;
	new_path: string;
	position_type: 'text' | 'image' | 'file';
	old_line?: number | null;
	new_line?: number | null;
	line_range?: {
		start?: GitLabLineRangeBound;
		end?: GitLabLineRangeBound;
	} | null;
}

export interface GitLabNote {
	id: number;
	type: string | null;
	body: string;
	created_at: string;
	updated_at: string;
	system: boolean;
	resolvable: boolean;
	resolved?: boolean;
	resolved_at?: string | null;
	resolved_by?: GitLabUser | null;
	author: GitLabUser;
	position?: GitLabNotePosition;
	commit_id?: string | null;
}

export interface GitLabDiscussion {
	id: string;
	individual_note: boolean;
	notes: GitLabNote[];
}

export interface GitLabApprovalState {
	approved_by: Array<{ user: GitLabUser }>;
	approvals_left?: number;
	approved?: boolean;
	user_has_approved?: boolean;
	user_can_approve?: boolean;
}

export interface GitLabPipeline {
	id: number;
	status: string;
	ref: string;
	sha: string;
	web_url: string;
	created_at: string;
	updated_at: string;
}

export interface GitLabJob {
	id: number;
	name: string;
	status: string;
	stage: string;
	web_url: string;
	allow_failure: boolean;
}

export interface GitLabCommit {
	id: string;
	short_id: string;
	title: string;
	message: string;
	author_name: string;
	author_email: string;
	authored_date: string;
	web_url: string;
	parent_ids?: string[];
}

export interface GitLabCommitDiff {
	old_path: string;
	new_path: string;
	a_mode: string;
	b_mode: string;
	new_file: boolean;
	renamed_file: boolean;
	deleted_file: boolean;
	diff: string;
}

/** One collected MR diff version (`GET .../merge_requests/:iid/versions/:id`). */
export interface GitLabMergeRequestDiffVersion {
	id: number;
	head_commit_sha: string;
	base_commit_sha: string;
	start_commit_sha: string;
	created_at: string;
	state?: string;
	real_size?: string;
	diffs?: GitLabCommitDiff[];
}

/** Repository compare between two SHAs (`GET .../repository/compare`). */
export interface GitLabRepositoryCompare {
	commit?: GitLabCommit | null;
	commits?: GitLabCommit[];
	diffs?: GitLabCommitDiff[];
	compare_timeout?: boolean;
	compare_same_ref?: boolean;
}

export interface GitLabLabel {
	id: number;
	name: string;
	color: string;
	text_color: string;
	description?: string | null;
}

export interface GitLabMilestone {
	id: number;
	iid: number;
	title: string;
	state: string;
	web_url: string;
}

export interface GitLabMember {
	id: number;
	username: string;
	name: string;
	avatar_url?: string;
	access_level?: number;
}

export interface UpdateMergeRequestInput {
	title?: string;
	description?: string;
	assignee_ids?: number[];
	reviewer_ids?: number[];
	labels?: string;
	milestone_id?: number | null;
	state_event?: 'close' | 'reopen';
	target_branch?: string;
}

export interface ParsedRemote {
	remoteName: string;
	host: string;
	pathWithNamespace: string;
	url: string;
}

export interface MrQuery {
	label: string;
	query: string;
}

export interface CreateMergeRequestInput {
	title: string;
	description?: string;
	source_branch: string;
	target_branch: string;
	draft?: boolean;
	remove_source_branch?: boolean;
}

export interface ActiveMrContext {
	projectPath: string;
	projectId: number;
	project?: GitLabProject;
	mr: GitLabMergeRequest;
	changes?: GitLabChange[];
	discussions?: GitLabDiscussion[];
	approvals?: GitLabApprovalState;
	pipeline?: GitLabPipeline | null;
	jobs?: GitLabJob[];
	commits?: GitLabCommit[];
}
