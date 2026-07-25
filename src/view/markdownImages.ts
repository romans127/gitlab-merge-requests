import type { GitLabClient } from '../gitlab/client';

/** Max bytes per upload to inline as a data URI (keeps webview/comment payloads sane). */
const MAX_INLINE_BYTES = 5 * 1024 * 1024;

/**
 * Matches GitLab markdown upload paths:
 * - `/uploads/<32-hex>/<filename>`
 * - `/-/project/<id>/uploads/<32-hex>/<filename>`
 * - `https://host/group/proj/uploads/<32-hex>/<filename>`
 */
const UPLOAD_HREF_RE =
	/(?:https?:\/\/[^)\s"']+?)?(?:\/-\/project\/\d+)?(?:\/[\w.-]+)*\/uploads\/([a-fA-F0-9]{32})\/([^)\s"']+)/g;

export interface MarkdownUploadRef {
	secret: string;
	filename: string;
	/** Exact substring matched in the markdown (path or absolute URL). */
	matched: string;
}

export function collectMarkdownUploads(markdown: string): MarkdownUploadRef[] {
	const seen = new Set<string>();
	const out: MarkdownUploadRef[] = [];
	UPLOAD_HREF_RE.lastIndex = 0;
	for (const match of markdown.matchAll(UPLOAD_HREF_RE)) {
		const matched = match[0];
		const secret = match[1];
		const filename = decodeURIComponent(match[2]);
		const key = `${secret}/${filename}`;
		if (seen.has(key)) {
			continue;
		}
		seen.add(key);
		out.push({ secret, filename, matched });
	}
	return out;
}

/** Prefer the authenticated project upload URL form GitLab documents for browsers. */
export function projectUploadUrl(instanceUrl: string, projectId: number | string, secret: string, filename: string): string {
	const origin = instanceUrl.replace(/\/$/, '');
	return `${origin}/-/project/${projectId}/uploads/${secret}/${encodeURIComponent(filename)}`;
}

/**
 * Rewrite upload hrefs in markdown to absolute project URLs (fixes webview-relative `/uploads/...`).
 * Prefer this before marked / MarkdownString when authenticated inlining is unavailable.
 */
export function absolutizeMarkdownUploads(markdown: string, instanceUrl: string, projectId: number | string): string {
	UPLOAD_HREF_RE.lastIndex = 0;
	return markdown.replace(UPLOAD_HREF_RE, (_full, secret: string, filename: string) =>
		projectUploadUrl(instanceUrl, projectId, secret, decodeURIComponent(filename)),
	);
}

function toBase64(data: Uint8Array): string {
	return Buffer.from(data).toString('base64');
}

function guessContentType(filename: string, headerType: string): string {
	const mime = headerType.split(';')[0]?.trim().toLowerCase();
	if (mime && mime !== 'application/octet-stream') {
		return mime;
	}
	const lower = filename.toLowerCase();
	if (lower.endsWith('.png')) return 'image/png';
	if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
	if (lower.endsWith('.gif')) return 'image/gif';
	if (lower.endsWith('.webp')) return 'image/webp';
	if (lower.endsWith('.svg')) return 'image/svg+xml';
	return mime || 'application/octet-stream';
}

/**
 * Fetch private markdown uploads with the API token and rewrite markdown image/link
 * targets to `data:` URIs (or absolute project URLs when download fails / is too large).
 */
export async function resolveMarkdownUploads(
	markdown: string,
	client: GitLabClient,
	projectId: number | string,
): Promise<string> {
	const refs = collectMarkdownUploads(markdown);
	if (!refs.length) {
		return markdown;
	}

	const replacements = new Map<string, string>();
	await Promise.all(
		refs.map(async (ref) => {
			const fallback = projectUploadUrl(client.instanceUrl, projectId, ref.secret, ref.filename);
			try {
				const { data, contentType } = await client.getUpload(projectId, ref.secret, ref.filename);
				if (data.byteLength === 0 || data.byteLength > MAX_INLINE_BYTES) {
					replacements.set(ref.matched, fallback);
					return;
				}
				const mime = guessContentType(ref.filename, contentType);
				replacements.set(ref.matched, `data:${mime};base64,${toBase64(data)}`);
			} catch {
				replacements.set(ref.matched, fallback);
			}
		}),
	);

	UPLOAD_HREF_RE.lastIndex = 0;
	return markdown.replace(UPLOAD_HREF_RE, (matched) => replacements.get(matched) ?? matched);
}

/** Collect unique markdown bodies and resolve uploads once for a batch of notes/descriptions. */
export async function resolveMarkdownBodies(
	bodies: Iterable<string>,
	client: GitLabClient,
	projectId: number | string,
): Promise<Map<string, string>> {
	const unique = [...new Set([...bodies].filter((b) => b && collectMarkdownUploads(b).length > 0))];
	const resolved = new Map<string, string>();
	await Promise.all(
		unique.map(async (body) => {
			resolved.set(body, await resolveMarkdownUploads(body, client, projectId));
		}),
	);
	return resolved;
}

export function applyResolvedMarkdown(body: string, resolved: Map<string, string>, instanceUrl: string, projectId: number | string): string {
	const rewritten = resolved.get(body);
	if (rewritten !== undefined) {
		return rewritten;
	}
	return absolutizeMarkdownUploads(body, instanceUrl, projectId);
}
