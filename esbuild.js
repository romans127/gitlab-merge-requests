const esbuild = require('esbuild');

const production = process.argv.includes('--production');
const watch = process.argv.includes('--watch');

/** @type {import('esbuild').Plugin} */
const esbuildProblemMatcherPlugin = {
	name: 'esbuild-problem-matcher',
	setup(build) {
		build.onStart(() => {
			console.log('[watch] build started');
		});
		build.onEnd((result) => {
			result.errors.forEach(({ text, location }) => {
				console.error(`✘ [ERROR] ${text}`);
				if (location) {
					console.error(`    ${location.file}:${location.line}:${location.column}:`);
				}
			});
			console.log('[watch] build finished');
		});
	},
};

async function main() {
	const common = {
		bundle: true,
		minify: production,
		sourcemap: !production,
		sourcesContent: false,
		logLevel: 'info',
		plugins: [esbuildProblemMatcherPlugin],
	};

	const extensionCtx = await esbuild.context({
		...common,
		entryPoints: ['src/extension.ts'],
		format: 'cjs',
		platform: 'node',
		outfile: 'dist/extension.js',
		external: ['vscode'],
	});

	// Browser bundle for MR overview Mermaid rendering (loaded via webview CSP).
	const mermaidCtx = await esbuild.context({
		...common,
		entryPoints: ['src/view/mermaidBoot.ts'],
		format: 'iife',
		platform: 'browser',
		outfile: 'dist/mermaidBoot.js',
		target: ['es2020'],
	});

	if (watch) {
		await Promise.all([extensionCtx.watch(), mermaidCtx.watch()]);
	} else {
		await Promise.all([extensionCtx.rebuild(), mermaidCtx.rebuild()]);
		await Promise.all([extensionCtx.dispose(), mermaidCtx.dispose()]);
	}
}

main().catch((e) => {
	console.error(e);
	process.exit(1);
});
