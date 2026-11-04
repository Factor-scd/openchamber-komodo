// Komodo Work Status section.
//
// A compact health strip that lives in the chat's Work Status panel. It reads
// the same loopback service as the rail panel, so no credentials ever reach
// this frame. Rendering stays dependency-light: the kit supplies the badge and
// button, everything else is a few flex rows.

import { connectHost } from '@openchamber/sdk';
import { applyHostReady, mountBadge, mountButton, type BadgeHandle } from '@openchamber/sdk/ui';
import { createService, describeError, type ServiceApi } from '../panel/service.ts';
import type {
  ActionSummary,
  BuildSummary,
  DeploymentSummary,
  RepoSummary,
  ServerSummary,
  ServiceStatus,
  StackSummary,
} from '../lib/types.ts';

const REFRESH_MS = 60_000;

type Tile = {
  label: string;
  value: string;
  of?: string;
  tone: 'neutral' | 'success' | 'warning' | 'error' | 'info';
};

type Snapshot = {
  status: ServiceStatus;
  tiles: Tile[];
  note: string;
  tone: Tile['tone'];
  /** Set only for the "Checking Komodo…" placeholder. */
  checking?: boolean;
};

const host = connectHost();
const service: ServiceApi = createService(host);

let root: HTMLElement | null = null;
let handles: Array<{ dispose: () => void }> = [];
let refresh: ReturnType<typeof setInterval> | undefined;
let busy = false;
let lastHeight = 0;

const tile = (label: string, value: number, total: number, bad: number): Tile => ({
  label,
  value: String(value),
  of: `/ ${total}`,
  tone: bad > 0 ? 'error' : value < total ? 'warning' : 'success',
});

const healthNote = (tiles: Tile[]): { note: string; tone: Tile['tone'] } => {
  const bad = tiles.filter((entry) => entry.tone === 'error');
  if (bad.length > 0) {
    return { note: `Needs attention: ${bad.map((entry) => entry.label).join(', ')}`, tone: 'error' };
  }
  const warn = tiles.filter((entry) => entry.tone === 'warning');
  if (warn.length > 0) {
    return { note: `Partially healthy: ${warn.map((entry) => entry.label).join(', ')}`, tone: 'warning' };
  }
  return { note: 'All monitored resources are healthy.', tone: 'success' };
};

const load = async (): Promise<Snapshot> => {
  const status = await service.status();
  if (!status.configured) {
    return {
      status,
      tiles: [],
      note:
        status.code && status.code !== 'config-missing'
          ? status.error ?? 'The Komodo config file could not be read.'
          : 'Not configured — open the Komodo panel to add credentials.',
      tone: status.code && status.code !== 'config-missing' ? 'error' : 'neutral',
    };
  }
  if (status.error) {
    return { status, tiles: [], note: status.error, tone: 'error' };
  }

  const [servers, stacks, deployments, builds, repos, actions] = await Promise.allSettled([
    service.read<ServerSummary>('GetServersSummary'),
    service.read<StackSummary>('GetStacksSummary'),
    service.read<DeploymentSummary>('GetDeploymentsSummary'),
    service.read<BuildSummary>('GetBuildsSummary'),
    service.read<RepoSummary>('GetReposSummary'),
    service.read<ActionSummary>('GetActionsSummary'),
  ]);
  const results = [servers, stacks, deployments, builds, repos, actions];
  const failed = results.filter((result) => result.status === 'rejected').length;
  const value = <T>(result: PromiseSettledResult<{ data: T }>): T | null =>
    result.status === 'fulfilled' ? (result.value.data ?? null) : null;
  const n = (input: unknown): number =>
    typeof input === 'number' && Number.isFinite(input) ? input : 0;

  const server = value(servers);
  const stack = value(stacks);
  const deployment = value(deployments);
  const build = value(builds);
  const repo = value(repos);
  const action = value(actions);

  const tiles: Tile[] = [];
  if (server) tiles.push(tile('Servers', n(server.healthy), n(server.total), n(server.unhealthy)));
  if (stack) tiles.push(tile('Stacks', n(stack.running), n(stack.total), n(stack.down) + n(stack.unhealthy)));
  if (deployment) {
    tiles.push(tile('Deployments', n(deployment.running), n(deployment.total), n(deployment.unhealthy)));
  }
  if (build) tiles.push(tile('Builds', n(build.ok), n(build.total), n(build.failed)));
  if (repo) tiles.push(tile('Repos', n(repo.ok), n(repo.total), n(repo.failed)));
  if (action) tiles.push(tile('Actions', n(action.ok), n(action.total), n(action.failed)));

  if (tiles.length === 0) {
    return { status, tiles: [], note: 'No summary data returned by Komodo.', tone: 'warning' };
  }
  const health = healthNote(tiles);
  const missing = [server, stack, deployment, build, repo, action].filter((value) => value === null).length;
  const unavailable = failed + missing;
  if (unavailable > 0) {
    const detail = `${unavailable} of ${results.length} summary requests could not be read.`;
    return {
      status,
      tiles,
      note: health.tone === 'success' ? `Health data is incomplete: ${detail}` : `${health.note} ${detail}`,
      tone: health.tone === 'error' ? 'error' : 'warning',
    };
  }
  return { status, tiles, ...health };
};

const clear = (): void => {
  for (const handle of handles.splice(0).reverse()) {
    try {
      handle.dispose();
    } catch {
      // A handle the host already removed must not break a repaint.
    }
  }
  root?.replaceChildren();
};

/** Ask the host for exactly the height the content needs (24–320 is clamped there). */
const fitHeight = (): void => {
  const height = Math.ceil(document.body.scrollHeight);
  if (height <= 0 || Math.abs(height - lastHeight) < 2) return;
  lastHeight = height;
  void host.setHeight(height).catch(() => {
    // Older hosts ignore the request; the frame scrolls instead.
  });
};

const paint = (snapshot: Snapshot): void => {
  if (!root) return;
  clear();

  const head = document.createElement('div');
  head.className = 'status-head';
  const title = document.createElement('h2');
  title.className = 'status-title';
  title.textContent = 'Komodo';
  head.append(title);
  const badgeRoot = document.createElement('span');
  head.append(badgeRoot);
  const spacer = document.createElement('span');
  spacer.className = 'spacer';
  head.append(spacer);

  const badge: BadgeHandle = mountBadge(badgeRoot, {
    label: snapshot.checking
      ? 'checking…'
      : snapshot.status.coreVersion
        ? `v${snapshot.status.coreVersion}`
        : snapshot.status.error
          ? 'error'
          : snapshot.status.configured
            ? 'connected'
            : 'not configured',
    tone: snapshot.tone,
  });
  handles.push(badge);

  handles.push(
    mountButton(head, {
      label: 'Refresh',
      variant: 'ghost',
      size: 'xs',
      loading: busy,
      onClick: () => void refreshNow(),
    }),
  );
  root.append(head);

  if (snapshot.tiles.length > 0) {
    const tiles = document.createElement('div');
    tiles.className = 'tiles';
    for (const entry of snapshot.tiles) {
      const box = document.createElement('div');
      box.className = 'tile';
      box.dataset.tone = entry.tone;
      const top = document.createElement('span');
      top.className = 'tile-top';
      const dot = document.createElement('span');
      dot.className = 'dot';
      dot.dataset.tone = entry.tone;
      const label = document.createElement('span');
      label.className = 'tile-label';
      label.textContent = entry.label;
      top.append(dot, label);
      const value = document.createElement('span');
      value.className = 'tile-value';
      value.textContent = entry.value;
      if (entry.of) {
        const of = document.createElement('span');
        of.className = 'of';
        of.textContent = ` ${entry.of}`;
        value.append(of);
      }
      box.append(top, value);
      tiles.append(box);
    }
    root.append(tiles);
  }

  const note = document.createElement('p');
  note.className = 'muted';
  note.dataset.tone = snapshot.tone;
  note.textContent = snapshot.note;
  root.append(note);

  requestAnimationFrame(fitHeight);
};

const refreshNow = async (): Promise<void> => {
  if (busy || !root) return;
  busy = true;
  paint({ status: { configured: true }, tiles: [], note: 'Checking Komodo…', tone: 'neutral', checking: true });
  let snapshot: Snapshot;
  try {
    snapshot = await load();
  } catch (error) {
    snapshot = { status: { configured: true }, tiles: [], note: describeError(error), tone: 'error' };
  }
  busy = false;
  paint(snapshot);
};

host.onReady((context) => {
  applyHostReady(context, document.documentElement);
  // A later ready is a theme/settings snapshot; keep the mounted content.
  if (root) return;
  root = document.querySelector<HTMLElement>('#root');
  if (!root) return;
  paint({ status: { configured: true }, tiles: [], note: 'Connecting…', tone: 'neutral', checking: true });
  void refreshNow();

  if (refresh === undefined) {
    refresh = setInterval(() => {
      if (document.visibilityState === 'visible') void refreshNow();
    }, REFRESH_MS);
  }
});

window.addEventListener('pagehide', () => {
  if (refresh !== undefined) clearInterval(refresh);
  clear();
  host.dispose();
});
