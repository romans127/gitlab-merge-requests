import type { GitLabClient } from '../gitlab/client';
import type { GitLabNote, GitLabNotePosition } from '../gitlab/types';
import { buildSnippetFromUnifiedDiff, type DiffSnippet, type DiffSnippetLine } from './diffSnippet';

export interface LineChangeCompareRef {
	diffId: number;
	startSha: string;
}

/**
 * Parse GitLab's "changed this line in [version N of the diff](?diff_id=&start_sha=)" system note.
 * `start_sha` is the file state when the comment was made; `diff_id` is the MR version that addressed it.
 */
export function parseLineChangeCompareRef(body: string): LineChangeCompareRef | undefined {
	const decoded = body
		.replace(/&amp;/gi, '&')
		.replace(/&lt;/gi, '<')
		.replace(/&gt;/gi, '>')
		.replace(/&quot;/gi, '"')
		.replace(/&#39;/gi, "'");

	const markdown = /\[[^\]]*version[^\]]*diff[^\]]*\]\(([^)\s]+)\)/i.exec(decoded);
	const href = markdown?.[1] ?? /href=(["'])([^"']+)\1/i.exec(decoded)?.[2];
	if (!href) {
		return undefined;
	}

	try {
		const url = new URL(href, 'https://gitlab.example');
		const diffIdRaw = url.searchParams.get('diff_id');
		const startSha = url.searchParams.get('start_sha');
		const diffId = diffIdRaw ? Number(diffIdRaw) : NaN;
		if (!Number.isFinite(diffId) || !startSha) {
			return undefined;
		}
		return { diffId, startSha };
	} catch {
		return undefined;
	}
}

/**
 * Fetch the mini +/- diff GitLab shows under "Compare changes" for an outdated review line.
 */
export async function fetchLineChangeCompare(
	client: GitLabClient,
	projectId: number | string,
	mrIid: number,
	systemNote: GitLabNote,
	position: GitLabNotePosition | undefined,
): Promise<DiffSnippet | undefined> {
	const ref = parseLineChangeCompareRef(systemNote.body);
	if (!ref) {
		return undefined;
	}

	const filePath = position?.new_path || position?.old_path || systemNote.position?.new_path || systemNote.position?.old_path;
	if (!filePath) {
		return undefined;
	}

	const version = await client.getMergeRequestDiffVersion(projectId, mrIid, ref.diffId);
	const afterSha = version.head_commit_sha;
	if (!afterSha || afterSha === ref.startSha) {
		return undefined;
	}

	const compare = await client.compareRepository(projectId, ref.startSha, afterSha);
	const change = (compare.diffs ?? []).find(
		(d) => d.new_path === filePath || d.old_path === filePath || d.new_path === position?.new_path || d.old_path === position?.old_path,
	);
	if (!change?.diff) {
		return undefined;
	}

	const snippet = buildSnippetFromUnifiedDiff(filePath, change.diff, position ?? systemNote.position, 24);
	if (!snippet) {
		return undefined;
	}
	return { ...snippet, lines: focusChangedLines(snippet.lines, 1) };
}

/** Match GitLab’s Compare changes panel: changed lines + a little trailing context. */
function focusChangedLines(lines: DiffSnippetLine[], trailingContext: number): DiffSnippetLine[] {
	const first = lines.findIndex((l) => l.kind === 'add' || l.kind === 'del');
	if (first < 0) {
		return lines;
	}
	let last = first;
	for (let i = lines.length - 1; i >= first; i -= 1) {
		if (lines[i].kind === 'add' || lines[i].kind === 'del') {
			last = i;
			break;
		}
	}
	return lines.slice(first, Math.min(lines.length, last + 1 + trailingContext));
}
