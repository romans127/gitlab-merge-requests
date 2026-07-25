import * as fs from 'fs';
import * as path from 'path';
import type * as vscode from 'vscode';

const cache = new Map<string, string>();

/** Load a codicon SVG as inline HTML (currentColor fill, like the GitHub PR extension). */
export function codicon(context: vscode.ExtensionContext, name: string): string {
	const cached = cache.get(name);
	if (cached) {
		return cached;
	}
	const filePath = path.join(context.extensionPath, 'resources', 'icons', 'codicons', `${name}.svg`);
	try {
		const raw = fs.readFileSync(filePath, 'utf8');
		// Normalize to a span-friendly inline SVG
		const svg = raw
			.replace(/<\?xml[^>]*>/, '')
			.replace(/<!--[\s\S]*?-->/g, '')
			.trim();
		cache.set(name, svg);
		return svg;
	} catch {
		return '';
	}
}

export function iconButton(
	context: vscode.ExtensionContext,
	opts: { name: string; title: string; onclick: string; extraClass?: string; id?: string },
): string {
	const svg = codicon(context, opts.name);
	const idAttr = opts.id ? ` id="${opts.id}"` : '';
	return `<button type="button" class="icon-btn ${opts.extraClass ?? ''}"${idAttr} title="${opts.title}" aria-label="${opts.title}" onclick="${opts.onclick}">${svg}</button>`;
}
