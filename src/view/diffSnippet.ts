import type { GitLabChange, GitLabNotePosition } from '../gitlab/types';

export type DiffLineKind = 'add' | 'del' | 'context';

export interface DiffSnippetLine {
	kind: DiffLineKind;
	oldLine: number | null;
	newLine: number | null;
	text: string;
}

export interface DiffSnippet {
	filePath: string;
	lines: DiffSnippetLine[];
}

interface ParsedDiffLine extends DiffSnippetLine {
	hunkIndex: number;
}

/**
 * Build a GitLab-style comment diff snippet from the MR file change + note position.
 * Prefers the hunk containing the commented line (or multi-line range).
 */
export function buildCommentDiffSnippet(
	changes: GitLabChange[] | undefined,
	position: GitLabNotePosition | undefined,
	maxLines = 40,
): DiffSnippet | undefined {
	if (!changes?.length || !position) {
		return undefined;
	}

	const filePath = position.new_path || position.old_path;
	if (!filePath) {
		return undefined;
	}

	const change = changes.find(
		(c) => c.new_path === filePath || c.old_path === filePath || c.new_path === position.new_path || c.old_path === position.old_path,
	);
	if (!change?.diff) {
		return undefined;
	}

	const parsed = parseUnifiedDiff(change.diff);
	if (!parsed.length) {
		return undefined;
	}

	const targetNew = position.new_line ?? position.line_range?.end?.new_line ?? position.line_range?.start?.new_line ?? null;
	const targetOld = position.old_line ?? position.line_range?.end?.old_line ?? position.line_range?.start?.old_line ?? null;
	const rangeStartNew = position.line_range?.start?.new_line ?? null;
	const rangeEndNew = position.line_range?.end?.new_line ?? null;
	const rangeStartOld = position.line_range?.start?.old_line ?? null;
	const rangeEndOld = position.line_range?.end?.old_line ?? null;

	let hunkIndex = parsed.find((line) => matchesLine(line, targetNew, targetOld))?.hunkIndex;
	if (hunkIndex === undefined) {
		hunkIndex = parsed.find((line) =>
			matchesRange(line, rangeStartNew, rangeEndNew, rangeStartOld, rangeEndOld),
		)?.hunkIndex;
	}
	if (hunkIndex === undefined) {
		// Fall back: nearest hunk by line number
		hunkIndex = findNearestHunk(parsed, targetNew, targetOld);
	}
	if (hunkIndex === undefined) {
		return undefined;
	}

	let lines = parsed.filter((line) => line.hunkIndex === hunkIndex);
	if (lines.length > maxLines) {
		const anchor =
			lines.findIndex((line) => matchesLine(line, targetNew, targetOld)) >= 0
				? lines.findIndex((line) => matchesLine(line, targetNew, targetOld))
				: Math.floor(lines.length / 2);
		const start = Math.max(0, anchor - Math.floor(maxLines / 2));
		lines = lines.slice(start, start + maxLines);
	}

	return {
		filePath,
		lines: lines.map(({ kind, oldLine, newLine, text }) => ({ kind, oldLine, newLine, text })),
	};
}

/**
 * Build a snippet from a precomputed unified diff (e.g. repository compare between
 * comment-time SHA and the version that addressed the line).
 */
export function buildSnippetFromUnifiedDiff(
	filePath: string,
	diff: string,
	position?: GitLabNotePosition,
	maxLines = 40,
): DiffSnippet | undefined {
	const parsed = parseUnifiedDiff(diff);
	if (!parsed.length) {
		return undefined;
	}

	const targetNew = position?.new_line ?? position?.line_range?.end?.new_line ?? position?.line_range?.start?.new_line ?? null;
	const targetOld = position?.old_line ?? position?.line_range?.end?.old_line ?? position?.line_range?.start?.old_line ?? null;

	let hunkIndex = parsed.find((line) => matchesLine(line, targetNew, targetOld))?.hunkIndex;
	if (hunkIndex === undefined) {
		// Prefer a hunk that actually changes lines; fall back to first hunk.
		const changed = parsed.find((line) => line.kind === 'add' || line.kind === 'del');
		hunkIndex = changed?.hunkIndex ?? 0;
	}

	let lines = parsed.filter((line) => line.hunkIndex === hunkIndex);
	if (lines.length > maxLines) {
		const anchor =
			lines.findIndex((line) => matchesLine(line, targetNew, targetOld)) >= 0
				? lines.findIndex((line) => matchesLine(line, targetNew, targetOld))
				: lines.findIndex((line) => line.kind === 'add' || line.kind === 'del');
		const mid = anchor >= 0 ? anchor : Math.floor(lines.length / 2);
		const start = Math.max(0, mid - Math.floor(maxLines / 2));
		lines = lines.slice(start, start + maxLines);
	}

	return {
		filePath,
		lines: lines.map(({ kind, oldLine, newLine, text }) => ({ kind, oldLine, newLine, text })),
	};
}

function matchesLine(line: ParsedDiffLine, newLine: number | null, oldLine: number | null): boolean {
	if (typeof newLine === 'number' && line.newLine === newLine) {
		return true;
	}
	if (typeof oldLine === 'number' && line.oldLine === oldLine) {
		return true;
	}
	return false;
}

function matchesRange(
	line: ParsedDiffLine,
	startNew: number | null,
	endNew: number | null,
	startOld: number | null,
	endOld: number | null,
): boolean {
	if (typeof line.newLine === 'number' && typeof startNew === 'number' && typeof endNew === 'number') {
		if (line.newLine >= Math.min(startNew, endNew) && line.newLine <= Math.max(startNew, endNew)) {
			return true;
		}
	}
	if (typeof line.oldLine === 'number' && typeof startOld === 'number' && typeof endOld === 'number') {
		if (line.oldLine >= Math.min(startOld, endOld) && line.oldLine <= Math.max(startOld, endOld)) {
			return true;
		}
	}
	return false;
}

function findNearestHunk(
	parsed: ParsedDiffLine[],
	targetNew: number | null,
	targetOld: number | null,
): number | undefined {
	let best: { hunkIndex: number; distance: number } | undefined;
	for (const line of parsed) {
		let distance = Number.POSITIVE_INFINITY;
		if (typeof targetNew === 'number' && typeof line.newLine === 'number') {
			distance = Math.abs(line.newLine - targetNew);
		} else if (typeof targetOld === 'number' && typeof line.oldLine === 'number') {
			distance = Math.abs(line.oldLine - targetOld);
		}
		if (!Number.isFinite(distance)) {
			continue;
		}
		if (!best || distance < best.distance) {
			best = { hunkIndex: line.hunkIndex, distance };
		}
	}
	return best?.hunkIndex;
}

function parseUnifiedDiff(diff: string): ParsedDiffLine[] {
	const lines = diff.replace(/\r\n/g, '\n').split('\n');
	const out: ParsedDiffLine[] = [];
	let hunkIndex = -1;
	let oldLine = 0;
	let newLine = 0;

	for (const raw of lines) {
		if (raw.startsWith('@@')) {
			const match = /^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s@@/.exec(raw);
			if (!match) {
				continue;
			}
			hunkIndex += 1;
			oldLine = Number(match[1]);
			newLine = Number(match[2]);
			continue;
		}
		if (hunkIndex < 0) {
			continue;
		}
		if (raw.startsWith('\\')) {
			// "\ No newline at end of file"
			continue;
		}

		const prefix = raw.charAt(0);
		const text = raw.length > 0 ? raw.slice(1) : '';

		if (prefix === '+') {
			out.push({ hunkIndex, kind: 'add', oldLine: null, newLine, text });
			newLine += 1;
		} else if (prefix === '-') {
			out.push({ hunkIndex, kind: 'del', oldLine, newLine: null, text });
			oldLine += 1;
		} else if (prefix === ' ' || prefix === '') {
			out.push({ hunkIndex, kind: 'context', oldLine, newLine, text: prefix === '' ? raw : text });
			oldLine += 1;
			newLine += 1;
		}
	}

	return out;
}
