# GitLab Merge Requests

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

VS Code / Cursor extension for reviewing GitLab merge requests — a focused GitLab counterpart to the GitHub Pull Requests experience.

## Features

- Sign in with a GitLab Personal Access Token (`api` scope)
- Merge request tree with configurable query groups
- Changes view: description, files (tree/flat), expandable commits
- Full MR overview webview
  - Edit title/description, quote reply, copy description
  - Chronological timeline (commits, comments, system notes)
  - Pipeline checks, conflict status, merge / squash / rebase
  - Reviewers, assignees, labels, milestone
  - Review threads with resolve/reply, outdated badges, and **Compare changes**
  - Mermaid diagrams in markdown
- Inline diff comments
- Approve / unapprove, checkout, create MR
- Agent tooling: chat context (`gitlabmr`) + language model tools
- **Verify with Agent** on review threads

## Install

### From VSIX

```bash
npm install
npm run compile
npm run package
cursor --install-extension ./gitlab-merge-requests-*.vsix --force
# or: code --install-extension ./gitlab-merge-requests-*.vsix --force
```

Reload the window after install.

### From source (F5)

```bash
npm install
npm run watch
```

Then run **Run Extension** from the debug panel.

## Sign in

1. Open the **GitLab Merge Requests** activity bar icon
2. **Sign in**
3. Enter your GitLab instance URL (default `https://gitlab.com`) and a PAT with `api` scope

The token is stored in VS Code / Cursor Secret Storage — never committed to the repo.

## Settings

| Setting | Purpose |
|---|---|
| `gitlabMergeRequests.instanceUrl` | GitLab base URL |
| `gitlabMergeRequests.remotes` | Remotes to scan (`origin`, `upstream`, …) |
| `gitlabMergeRequests.queries` | Tree groups; GitLab list filters; `${user}` → your username |
| `gitlabMergeRequests.fileListLayout` | `tree` or `flat` |
| `gitlabMergeRequests.defaultMergeMethod` | `merge` / `squash` / `rebase_merge` |

## Agent tools

When the host exposes `vscode.lm` tools:

| Tool | Description |
|---|---|
| `activeMergeRequest` | Active / checked-out MR |
| `viewportMergeRequest` | MR open in the overview |
| `mrPipelineStatus` | Pipeline / jobs |
| `resolveMrThread` | Resolve a discussion by id |
| `createMergeRequest` | Create an MR from the current branch |

Also: **GitLab Merge Requests: Copy MR Context for Agent**.

## Coexistence

Works alongside `GitHub.vscode-pull-request-github`. If you also use official **GitLab Workflow**, consider hiding one activity bar icon to avoid overlap.

## Develop

```bash
npm install
npm run compile   # production bundle
npm run watch     # rebuild on change
npm run lint      # tsc --noEmit
npm run package   # produce .vsix
```

## Attribution

See [NOTICE.md](NOTICE.md). Inspired by Microsoft’s GitHub Pull Requests extension; this codebase is a separate GitLab implementation.

## License

MIT — see [LICENSE](LICENSE).
