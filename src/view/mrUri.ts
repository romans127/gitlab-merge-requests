import * as vscode from 'vscode';

export const MR_SCHEME = 'gitlab-mr';

export type MrSide = 'base' | 'head';

export interface MrFileUriParams {
	projectId: number;
	iid: number;
	side: MrSide;
	filePath: string;
	sha: string;
}

export function toMrFileUri(params: MrFileUriParams): vscode.Uri {
	const query = new URLSearchParams({
		projectId: String(params.projectId),
		iid: String(params.iid),
		side: params.side,
		sha: params.sha,
		path: params.filePath,
	});
	return vscode.Uri.from({
		scheme: MR_SCHEME,
		authority: 'review',
		path: `/${params.side}/${params.filePath}`,
		query: query.toString(),
	});
}

export function fromMrFileUri(uri: vscode.Uri): MrFileUriParams | undefined {
	if (uri.scheme !== MR_SCHEME) {
		return undefined;
	}
	const q = new URLSearchParams(uri.query);
	const projectId = Number(q.get('projectId'));
	const iid = Number(q.get('iid'));
	const side = q.get('side') as MrSide | null;
	const sha = q.get('sha') ?? '';
	const filePath = q.get('path') ?? uri.path.replace(/^\/(base|head)\//, '');
	if (!projectId || !iid || (side !== 'base' && side !== 'head') || !filePath) {
		return undefined;
	}
	return { projectId, iid, side, sha, filePath };
}
