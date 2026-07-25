/**
 * Webview-side Mermaid boot script (bundled to dist/mermaidBoot.js).
 * Renders GitLab/GH-style ```mermaid fenced blocks using the pretty-mermaid
 * tokyo-night / tokyo-night-light palette.
 */
import mermaid from 'mermaid';

declare global {
	interface Window {
		renderMermaidDiagrams?: () => Promise<void>;
	}
}

/** pretty-mermaid / beautiful-mermaid built-in themes (see skill THEMES.md). */
const PRETTY_MERMAID = {
	dark: {
		name: 'tokyo-night',
		bg: '#1a1b26',
		fg: '#a9b1d6',
		line: '#3d59a1',
		accent: '#7aa2f7',
		muted: '#565f89',
		node: '#24283b',
		cluster: '#16161e',
	},
	light: {
		name: 'tokyo-night-light',
		bg: '#d5d6db',
		fg: '#343b58',
		line: '#34548a',
		accent: '#34548a',
		muted: '#9699a3',
		node: '#e6e7ed',
		cluster: '#c8c9d0',
	},
} as const;

function isDarkHost(): boolean {
	const kind =
		document.body.getAttribute('data-vscode-theme-kind') ||
		document.body.className ||
		'';
	return /\b(vscode-dark|vscode-high-contrast)\b/i.test(kind) || /\bdark\b/i.test(kind);
}

function prettyThemeVariables(dark: boolean) {
	const p = dark ? PRETTY_MERMAID.dark : PRETTY_MERMAID.light;
	return {
		darkMode: dark,
		background: p.bg,
		primaryColor: p.node,
		primaryTextColor: p.fg,
		primaryBorderColor: p.accent,
		secondaryColor: p.cluster,
		secondaryTextColor: p.fg,
		secondaryBorderColor: p.line,
		tertiaryColor: p.bg,
		tertiaryTextColor: p.fg,
		tertiaryBorderColor: p.muted,
		lineColor: p.line,
		textColor: p.fg,
		mainBkg: p.node,
		nodeBorder: p.accent,
		clusterBkg: p.cluster,
		clusterBorder: p.line,
		titleColor: p.fg,
		edgeLabelBackground: p.bg,
		actorBkg: p.node,
		actorBorder: p.accent,
		actorTextColor: p.fg,
		actorLineColor: p.line,
		signalColor: p.fg,
		signalTextColor: p.fg,
		labelBoxBkgColor: p.node,
		labelBoxBorderColor: p.accent,
		labelTextColor: p.fg,
		loopTextColor: p.fg,
		noteBkgColor: p.node,
		noteTextColor: p.fg,
		noteBorderColor: p.muted,
		activationBkgColor: p.line,
		activationBorderColor: p.accent,
		sequenceNumberColor: p.bg,
		fontFamily: 'var(--vscode-font-family, sans-serif)',
	};
}

async function renderMermaidDiagrams(): Promise<void> {
	const blocks = Array.from(document.querySelectorAll('pre code.language-mermaid'));
	if (!blocks.length) {
		return;
	}

	const dark = isDarkHost();
	const palette = dark ? PRETTY_MERMAID.dark : PRETTY_MERMAID.light;

	mermaid.initialize({
		startOnLoad: false,
		theme: 'base',
		themeVariables: prettyThemeVariables(dark),
		securityLevel: 'strict',
		fontFamily: 'var(--vscode-font-family, sans-serif)',
	});

	const targets: HTMLElement[] = [];
	for (const code of blocks) {
		const pre = code.parentElement;
		if (!pre) {
			continue;
		}
		const div = document.createElement('div');
		div.className = 'mermaid';
		div.dataset.prettyMermaidTheme = palette.name;
		div.style.background = palette.bg;
		div.textContent = code.textContent || '';
		pre.replaceWith(div);
		targets.push(div);
	}

	if (!targets.length) {
		return;
	}

	try {
		await mermaid.run({ nodes: targets });
	} catch (err) {
		console.error('Mermaid render failed', err);
	}
}

window.renderMermaidDiagrams = renderMermaidDiagrams;
void renderMermaidDiagrams();
