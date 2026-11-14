# Komodo

An OpenChamber v2 extension that puts a [Komodo](https://komo.do) Core server
panel in the rail: servers, stacks, deployments, builds, repos, procedures,
actions, containers and update history. It adds usage trends, log search, a
project-aware Work Status section, and a small set of confirm-gated actions.

## Screenshots

**Servers** — live resources, trends and the containers on the host:

![Komodo panel: server detail](docs/screenshots/panel-servers.png)

**Stacks** — state, server/repo, matched deployments and service logs:

![Komodo panel: stack detail and logs](docs/screenshots/panel-stacks.png)

**Work Status** — the project's Komodo resources, verdict and inline actions:

![Komodo Work Status section](docs/screenshots/work-status.png)

The screenshot still shows the earlier fleet-wide strip; the current section is
project-scoped (see [Work Status section](#work-status-section)).

## How it works

The extension has four parts:

- `panel/` — a sandboxed iframe page. It never talks to Komodo directly; it
  calls the local service through `host.serviceRequest`.
- `background/` — a hidden page that resolves `/stack`, `/build`, `/deploy`,
  `/repo` and `/procedure` into attach chips without booting the panel.
- `status/` — the Work Status section: it detects the open project, lists the
  Komodo resources that belong to it, and offers their forward-only actions.
- `service/main.js` — a loopback HTTP server the host spawns. It owns the config
  file and the API key, forwards a **whitelisted** set of Komodo RPC calls over
  the configured HTTP(S) endpoint, and reads the open project's git metadata for
  the Work Status section.

The stored API key never enters the panel, the background resolver or the
status frame: it lives in the service's config file and is never returned by
`/status`. The panel only sends a key you type into the setup form, and it never
reads one back. The service binds `127.0.0.1` only and requires the host's
bearer token on every request (including `/health`).

## Install

1. Settings → Extensions → add the repository root (git or zip install) or the
   `extensions/komodo` folder (local folder install).
2. Approve the requested permission: the local service. The extension asks for
   no other capability; `service` is derived from `contributes.service`.
3. Open the Komodo panel and enter the URL and API key pair in the setup view.

This repository holds several extensions. The repository root is also a
manifest for this extension, so a git URL install of the repo works; a folder
install can point at `extensions/komodo`. The root `package.json` is the
workspace manifest plus this extension's entry block.

The extension targets OpenChamber **2.4.0 or newer** because the Work Status
section (`contributes.statusSection`) ships in that release. The panel itself
degrades gracefully on older hosts, but the manifest will refuse to install.

### Runtime support

OpenChamber loads extensions in its **web and desktop** apps. The mobile app
marks the extension catalog unsupported, so no extension — this one included —
runs there; that is a host rule, not a build choice. The panel and the Work
Status section are laid out for narrow widths anyway: the two panes stack, rows
and action clusters wrap, and touch targets grow on coarse pointers, so the web
UI stays usable on a phone-sized viewport.

## Config

Path: `~/.config/openchamber-komodo/config.json`. The **service** creates the
directory and writes the file atomically with `0600`; `OPENCHAMBER_KOMODO_CONFIG`
overrides the path (the service reports the resolved path to the panel).
`GET /status` returns the path and a `code` when the file is missing, unparsable
or invalid.

```json
{
  "baseUrl": "https://komodo.example.com",
  "apiKey": "K-...",
  "apiSecret": "S-..."
}
```

- `baseUrl` must be `http` or `https` and must not end with a slash.
- `apiKey` / `apiSecret` are a Komodo API key pair (Core → Settings → API Keys).

`POST /config` accepts a patch. A blank or absent `apiKey` / `apiSecret` keeps
the stored value, so one half of the pair can be rotated without the panel ever
seeing the other half.

## Project detection

The Work Status section is project-scoped: the section only appears while a
project is open (`statusSection.requiresProject`). It asks the service to read
git facts for the directory the host handed it:

```http
POST /project
{ "directory": "/home/you/projects/astrolabe" }

200 { "directory": "...", "isGit": true, "root": "...", "commonDir": "...",
      "branch": "main", "remotes": [{ "name": "origin", "url": "git@host:owner/repo.git" }] }
```

The directory must be absolute and must exist; git runs with a 2 s timeout and
returns metadata only — remote URLs, the repo root, the shared common dir and
the checked-out branch. A non-git folder (or a host without git) answers
`isGit: false`, and matching falls back to the folder name.

Matching, strongest evidence first:

| Evidence | Rule |
|---|---|
| pin | the user pinned the resource in the rail panel |
| repo | the resource's `repo` equals a remote's `owner/repo` (case-insensitive) |
| relation | a deployment of a matched build (`build_id`), or of a matched stack (`<stack>-<service>`) |
| name | the stack/resource is named like the repo or the checkout folder |

Host names only add confidence. A Gitea instance is routinely
`git.example.com` over HTTPS and `gitssh.example.com` over SSH, so Komodo stores
one while the checkout uses the other; the path stays the real key. Every remote
is scored and `origin` wins ties, so a personal fork with an upstream remote
still finds the upstream's resources.

Pins live in extension storage, keyed by the repository's shared git common dir
so every worktree of a project shares them, capped at 20 per project. A pinned
resource that no longer exists in Komodo stays visible until it is unpinned.

## RPC whitelist

Read: `GetVersion`, `ListServers`, `GetServersSummary`, `GetSystemStats`,
`GetHistoricalServerStats`, `GetContainersSummary`, `ListContainers`,
`GetContainerLog`, `ListStacks`, `GetStacksSummary`, `GetStack`, `GetStackLog`,
`ListDeployments`, `GetDeploymentsSummary`, `GetDeployment`,
`GetDeploymentLog`, `GetDeploymentStats`, `ListBuilds`, `GetBuildsSummary`,
`GetBuild`, `GetBuildMonthlyStats`, `ListRepos`, `GetReposSummary`, `GetRepo`,
`ListProcedures`, `GetProceduresSummary`, `GetProcedure`, `ListActions`,
`GetActionsSummary`, `GetAction`, `ListUpdates`, `GetUpdate`.

Execute: `DeployStack`, `PullStack`, `StartStack`, `StopStack`,
`RestartStack`, `DestroyStack`, `Deploy`, `PullDeployment`, `StartDeployment`,
`StopDeployment`, `RestartDeployment`, `DestroyDeployment`, `RunBuild`,
`BuildRepo`, `CloneRepo`, `PullRepo`, `RunProcedure`, `RunAction`.

Everything else is rejected with `400 rpc-not-allowed`. There is no `write`
bucket: resource definitions cannot be created, edited or deleted, and Core
backups are not reachable from here. `DestroyStack` and `DestroyDeployment` are
the only removal operations, and both require the resource name to be typed in
the confirmation dialog.

Responses are clamped before they leave the service: `config`,
`deployed_contents` and `remote_contents` are stripped, log tails are trimmed
(200 000 chars per stdout/stderr block), and a payload that still exceeds
500 000 chars is replaced with a summary. SDK 2.3+ allows an 8 MB service
response, so those ceilings are the service's own choice, not the transport's.

## Using the panel

The first time the panel opens, if `/status` reports no config (or Komodo
rejects it), you get the **setup view**. Fill in the base URL
(`http://komodo.example.com:9120`), API key and API secret, then press **Save &
Test**. The service writes the file and the panel probes Komodo; a toast
reports success. Errors from the service appear as a banner and the form stays
open; **Retry connection** re-probes without touching the saved config. The
**Settings** button in the header reopens this view at any time. The saved URL
is prefilled; the key pair fields are left blank so the stored pair is never
read back, and leaving both fields blank keeps it.

Once connected, the panel has seven tabs. Each one is a list on the left and a
detail pane on the right. Every list has a filter box, a **Refresh** button and,
when Komodo returns a full page, a **Load more** button:

- **Servers** — state, address and region; historical CPU, memory and disk
  sparklines with a bucket-size picker; live usage bars, load average, per-disk
  usage and the containers on that server.
- **Stacks** — state, server, repo/branch, matched deployments, service logs
  (with a service picker for Swarm stacks, a line filter and a tail-size
  picker), and Redeploy / Pull / Start / Stop / Restart / Destroy.
- **Deployments** — state, server, image, `docker stats` CPU and memory, logs
  with filter and tail size, recent runs, and Deploy / Pull / Start / Stop /
  Restart / Destroy.
- **Builds** — version, repo/branch, last build time, a 30-day build-activity
  bar chart, recent runs and their logs, plus **Run build**.
- **Repos** — working-copy state (cloned/built/latest hashes and messages),
  recent runs, and Build / Clone / Pull.
- **Procedures** — last/next run, run history and logs, plus **Run procedure**.
- **Actions** — last/next run, schedule errors, run history and logs, plus
  **Run action**.

Every action is confirm-gated: a small overlay shows what will run and the
consequence, traps focus, and restores focus to the button you came from.
**Cancel** / Escape backs out. Destroy actions additionally require typing the
resource name. After confirming, the panel asks Komodo to queue the action,
then polls `GetUpdate` every 1.5 s for up to five minutes, showing live status
and the update log. When it finishes, the tab refreshes and a toast reports
success or failure. Only one poll loop runs at a time. Lists refresh themselves
every 30 seconds while the panel is visible, and the detail pane shows when it
was last loaded with its own **Refresh** button.

Recent runs are fetched with a targeted `ListUpdates` query, so a run stays
visible even on a busy Core where 100 newer updates belong to other resources.

### Work Status section

The chat's Work Status panel gets a **Komodo** strip that follows the open
project rather than the whole fleet. It shows the detected `owner/repo` and
branch, how the resources were found (`pinned`, `repo match`, `name match`,
`no match`, `no git`), a one-line verdict, and up to four resource rows:

- **Stacks** — state, server, service count, image updates waiting.
- **Builds** — version, last built, whether new commits are waiting.
- **Repos** — server, last pull, whether new commits are waiting.
- **Deployments** — state, server, image, image update.

Each row carries the forward-only actions for its kind: Redeploy/Pull for a
stack, Run build for a build, Build/Pull for a repo, Deploy/Pull/Restart for a
deployment. Confirmation happens inline in the row — a fixed overlay would be
clipped by the section's 320 px ceiling — and Stop, Destroy and Clone stay in
their own tab. While an action runs the row shows live `GetUpdate` status. The
update id is written to storage, so collapsing the section and reopening it
resumes the progress display instead of forgetting the run.

Rows beyond four fold behind "N more". The section refreshes every 60 seconds
while visible, has its own Refresh, and **Send to agent** writes a plain-text
project summary into the composer. With no project open the section is hidden;
with a project but no match it stays and points at the panel's Pin action.

Pins are set from a resource's detail view in the rail panel (**Pin to
project**); pinned rows sort first in their tab and are labelled `pinned`.

### Attaching resources and handing context to the agent

Every detail view can attach the resource to the chat as a chip (**Attach**) or
push a plain-text summary into the composer (**Send to agent**). A failed run
adds a **Send failure to agent** button that includes the update id, operation
and log tail, so the agent can diagnose without a second round trip.

Slash commands run in the hidden `background/` entry, so they resolve without
mounting the panel. They match first on id then on name (case-insensitive,
unique prefix, then unique substring): `/stack`, `/build`, `/deploy`, `/repo`,
`/procedure`. A missing or ambiguous name produces a toast instead of a silent
no-op.

## Known limits

- **Procedures and actions** run with their configured/default arguments. Core's
  `RunProcedure` takes no parameters; `RunAction` accepts optional `args` that
  the panel does not prompt for.
- **Deployment → stack** matching is name-based. Komodo has no `stack_id` on a
  deployment, so the panel matches `<stack>-<service>` and shows a best-effort
  list.
- **Project name matching** is exact (case-insensitive) and only a fallback;
  projects whose checkout folder and repo name differ from every Komodo name
  need a pin.
- **Project detection** considers the first 100 resources of each kind, the same
  page the panel lists. A resource beyond that page cannot be auto-matched, only
  pinned.
- **The Work Status section** shows four rows before folding; the frame is
  capped at 320 px, so longer projects scroll.
- The panel shows the first 100 resources per page and offers **Load more**;
  slash commands resolve against the first 100 names.

## Build

```sh
bun scripts/bundle-entry.ts --node extensions/komodo/service/main.ts extensions/komodo/service/main.js
bun scripts/bundle-entry.ts extensions/komodo/panel/main.ts extensions/komodo/panel/main.js
bun scripts/bundle-entry.ts extensions/komodo/background/main.ts extensions/komodo/background/main.js
bun scripts/bundle-entry.ts extensions/komodo/status/main.ts extensions/komodo/status/main.js
```

The first builds the service (`node` target, ESM); the others build the panel,
background and status pages (IIFE, browser target). All emit committed JS — the
host never compiles TypeScript. `bun scripts/build-all.ts` builds every
extension.

## License

AGPL-3.0-or-later. See [LICENSE](../../LICENSE) and
[THIRD-PARTY-NOTICES.md](../../THIRD-PARTY-NOTICES.md). The rail icon is adapted
from the [Komodo](https://github.com/moghtech/komodo) project favicon
(GPL-3.0); GPL-3.0 and AGPL-3.0 are compatible.

## Relationship to komodo-mcp-server

This panel is a human UI for the same Core API. It complements the
[komodo-mcp-server](https://github.com/MP-Tool/komodo-mcp-server) MCP server
(which gives agents tools) and does not replace it: the extension renders
`mcp.komodo.*` tool calls in chat, hands resource context to the agent on
request, and shares only the API-key config, keeping an interactive panel and
agent tooling on one server.

OpenChamber extensions cannot register agent tools directly, so the MCP server
remains the agent's tool path. The extension's job is the context handoff:
chips, summaries and failure logs.
