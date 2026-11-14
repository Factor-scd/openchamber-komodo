// Komodo Work Status section.
//
// The section is project-shaped: it detects the open project's git remote in
// the loopback service, matches Komodo resources to it, and shows the ones that
// matter with forward-only actions. Pins (kept in host storage, written by the
// rail panel) win over automatic matches.
//
// The frame is short and ephemeral: it is at most 320 px tall and unmounts when
// the section is collapsed, so nothing important lives only in memory. An
// in-flight action's update id is written to storage and its poll resumes on
// the next mount.

import { connectHost } from '@openchamber/sdk';
import { applyHostReady, mountBadge, mountButton } from '@openchamber/sdk/ui';
import { actionParamsFor, type ActionSpec } from '../lib/actions.ts';
import { updateIdOf } from '../lib/panel-logic.ts';
import {
  isPinKind,
  parsePinsForProject,
  pinKey,
  serializePins,
  type PinKind,
  type ProjectPin,
} from '../lib/pins.ts';
import { matchProjectResources, projectKeyOf, projectRepoLine } from '../lib/project-match.ts';
import {
  buildStatusRows,
  projectSourceTag,
  projectSummaryText,
  projectVerdict,
  VISIBLE_ROWS,
  type ProjectLists,
  type StatusRowView,
} from '../lib/status-view.ts';
import { createService, describeError, type RpcResult, type ServiceApi } from '../panel/service.ts';
import type {
  BuildListItem,
  DeploymentListItem,
  ProjectDetection,
  RepoListItem,
  ServiceStatus,
  StackListItem,
  Update,
} from '../lib/types.ts';

const REFRESH_MS = 60_000;
const POLL_INTERVAL_MS = 1_500;
const POLL_TIMEOUT_MS = 300_000;
const PENDING_KEY = 'pending-action';

type PendingAction = {
  key: string;
  updateId: string;
  kind: PinKind;
  id: string;
  name: string;
  label: string;
  startedAt: number;
};

type PollView = {
  updateId: string;
  kind: PinKind;
  id: string;
  label: string;
  status: string;
  success: boolean | null;
  error: string | null;
};

const host = connectHost();
const service: ServiceApi = createService(host);

let root: HTMLElement | null = null;
let handles: Array<{ dispose: () => void }> = [];
let mounted = false;

let directory: string | null = null;
let detection: ProjectDetection | null = null;
let pins: ProjectPin[] = [];
let status: ServiceStatus | null = null;
let lists: ProjectLists = {};
let rows: StatusRowView[] = [];
let listNote: string | null = null;
let loadError: string | null = null;

let loading = false;
let busy = false;
let expanded = false;
let expandedActions = new Set<string>();
let confirm: { identity: string; action: ActionSpec } | null = null;
let focusConfirm = false;
let poll: PollView | null = null;
let pollToken = 0;
let loadToken = 0;
let resumeTried = false;
let refreshTimer: number | undefined;
let lastHeight = 0;

// ---- DOM helpers ----------------------------------------------------------

const element = <K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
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

const toast = async (kind: 'info' | 'success' | 'error', message: string): Promise<void> => {
  try {
    await host.toast({ kind, message });
  } catch {
    // The frame may already be gone; a failed toast is not worth surfacing.
  }
};

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    window.setTimeout(resolve, ms);
  });

const note = (text: string, tone: 'neutral' | 'warning' | 'error' = 'neutral'): HTMLElement => {
  const node = element('p', 'note', text);
  if (tone !== 'neutral') node.dataset.tone = tone;
  return node;
};

// ---- Data -----------------------------------------------------------------

const projectKey = (): string | null => projectKeyOf({ detection, directory });

const listsIncomplete = (): boolean =>
  [lists.stacks, lists.builds, lists.repos, lists.deployments].some((value) => value === null);

const settledList = <T>(result: PromiseSettledResult<RpcResult<T>>): T | null => {
  if (result.status !== 'fulfilled') return null;
  const data = result.value.data;
  return Array.isArray(data) ? (data as T) : ([] as unknown as T);
};

const recomputeRows = (): void => {
  rows = buildStatusRows(
    matchProjectResources({
      detection,
      directory,
      pins,
      stacks: lists.stacks,
      builds: lists.builds,
      repos: lists.repos,
      deployments: lists.deployments,
    }),
    lists,
    status?.baseUrl,
  );
};

const readPending = async (key: string): Promise<PendingAction | null> => {
  let stored: unknown;
  try {
    stored = await host.storage.get(PENDING_KEY);
  } catch {
    return null;
  }
  if (!stored || typeof stored !== 'object') return null;
  const value = stored as Partial<PendingAction>;
  if (
    value.key !== key ||
    typeof value.updateId !== 'string' ||
    !value.updateId ||
    typeof value.name !== 'string' ||
    typeof value.label !== 'string' ||
    typeof value.startedAt !== 'number' ||
    !isPinKind(value.kind) ||
    typeof value.id !== 'string'
  ) {
    return null;
  }
  if (Date.now() - value.startedAt > POLL_TIMEOUT_MS) {
    await clearPending();
    return null;
  }
  return value as PendingAction;
};

const writePending = async (pending: PendingAction): Promise<void> => {
  try {
    await host.storage.set(PENDING_KEY, pending);
  } catch {
    // The action is already queued; losing the resume pointer is cosmetic.
  }
};

const clearPending = async (): Promise<void> => {
  try {
    await host.storage.delete(PENDING_KEY);
  } catch {
    // Best effort: an expired record is ignored on the next read anyway.
  }
};

const load = async (): Promise<void> => {
  if (!root) return;
  loadToken += 1;
  const token = loadToken;
  loading = true;
  loadError = null;
  paint();

  try {
    let nextStatus: ServiceStatus;
    try {
      nextStatus = await service.status();
    } catch (error) {
      if (token !== loadToken) return;
      loadError = describeError(error);
      rows = [];
      return;
    }
    if (token !== loadToken) return;
    status = nextStatus;

    if (!nextStatus.configured || nextStatus.error) {
      rows = [];
      pins = [];
      detection = null;
      listNote = null;
      return;
    }

    let nextDetection: ProjectDetection | null = null;
    if (directory) {
      try {
        nextDetection = await service.project(directory);
      } catch {
        nextDetection = null;
      }
    }
    if (token !== loadToken) return;
    detection = nextDetection;

    const key = projectKey();
    let nextPins: ProjectPin[] = [];
    if (key) {
      try {
        nextPins = parsePinsForProject(await host.storage.get(pinKey(key)), key);
      } catch {
        nextPins = [];
      }
    }
    if (token !== loadToken) return;
    pins = nextPins;

    const [stacks, builds, repos, deployments] = await Promise.allSettled([
      service.read<StackListItem[]>('ListStacks'),
      service.read<BuildListItem[]>('ListBuilds'),
      service.read<RepoListItem[]>('ListRepos'),
      service.read<DeploymentListItem[]>('ListDeployments'),
    ]);
    if (token !== loadToken) return;

    lists = {
      stacks: settledList(stacks),
      builds: settledList(builds),
      repos: settledList(repos),
      deployments: settledList(deployments),
    };
    const missing = [lists.stacks, lists.builds, lists.repos, lists.deployments].filter(
      (value) => value === null,
    ).length;
    listNote = missing > 0 ? `${missing} of 4 resource lists could not be read.` : null;

    recomputeRows();
    void resumePending();
  } catch (error) {
    if (token !== loadToken) return;
    loadError = describeError(error);
    rows = [];
  } finally {
    if (token === loadToken) {
      loading = false;
      paint();
    }
  }
};

const refreshNow = async (): Promise<void> => {
  if (busy || loading) return;
  await load();
};

// ---- Actions --------------------------------------------------------------

const identityOf = (row: StatusRowView): string => `${row.kind}:${row.id}`;

const askConfirm = (row: StatusRowView, action: ActionSpec): void => {
  confirm = { identity: identityOf(row), action };
  focusConfirm = true;
  paint();
};

const unpin = async (row: StatusRowView): Promise<void> => {
  const key = projectKey();
  if (!key) return;
  const previous = pins;
  pins = pins.filter((pin) => !(pin.kind === row.kind && pin.id === row.id));
  try {
    await host.storage.set(pinKey(key), serializePins(key, pins));
  } catch (error) {
    pins = previous;
    await toast('error', `Could not remove the pin: ${describeError(error)}`);
    return;
  }
  await toast('info', `${row.name} unpinned from this project`);
  recomputeRows();
  paint();
};

const resumePending = async (): Promise<void> => {
  if (resumeTried) return;
  resumeTried = true;
  const key = projectKey();
  if (!key) return;
  if (poll) return;
  const pending = await readPending(key);
  if (!pending) return;
  poll = {
    updateId: pending.updateId,
    kind: pending.kind,
    id: pending.id,
    label: pending.label,
    status: 'Queued',
    success: null,
    error: null,
  };
  paint();
  void startPoll(pending);
};

const startPoll = async (pending: PendingAction): Promise<void> => {
  pollToken += 1;
  const token = pollToken;
  const deadline = Date.now() + POLL_TIMEOUT_MS;

  while (Date.now() < deadline && token === pollToken) {
    await sleep(POLL_INTERVAL_MS);
    if (token !== pollToken) return;

    let update: Update | null = null;
    try {
      const result = await service.read<Update>('GetUpdate', { id: pending.updateId });
      update = result.data ?? null;
    } catch (error) {
      if (token !== pollToken) return;
      poll = {
        updateId: pending.updateId,
        kind: pending.kind,
        id: pending.id,
        label: pending.label,
        status: 'Failed to read update',
        success: null,
        error: describeError(error),
      };
      // A poll that cannot read the update is not going to recover by retrying
      // every 1.5 s; drop the resume record and let the list refresh tell the
      // story.
      await clearPending();
      paint();
      return;
    }
    if (token !== pollToken) return;

    poll = {
      updateId: pending.updateId,
      kind: pending.kind,
      id: pending.id,
      label: pending.label,
      status: update?.status ?? 'Unknown',
      success: typeof update?.success === 'boolean' ? update.success : null,
      error: null,
    };
    paint();

    if (update?.status === 'Complete') {
      await clearPending();
      poll = null;
      await toast(
        update.success === false ? 'error' : 'success',
        `${pending.label} ${update.success === false ? 'failed' : 'complete'} for ${pending.name}`,
      );
      await load();
      return;
    }
  }

  if (token === pollToken && poll) {
    poll = { ...poll, status: 'Timed out' };
    paint();
  }
};

const runAction = async (row: StatusRowView, action: ActionSpec): Promise<void> => {
  if (busy) return;
  confirm = null;
  busy = true;
  paint();

  try {
    const { data } = await service.execute<Update>(action.rpc, actionParamsFor(row.kind, row.id));
    const updateId = updateIdOf(data);
    if (!updateId) {
      await toast('error', `${action.label} started but Komodo returned no update id.`);
      return;
    }
    const pending: PendingAction = {
      key: projectKey() ?? '',
      updateId,
      kind: row.kind,
      id: row.id,
      name: row.name,
      label: action.label,
      startedAt: Date.now(),
    };
    await writePending(pending);
    poll = {
      updateId,
      kind: row.kind,
      id: row.id,
      label: action.label,
      status: 'Queued',
      success: null,
      error: null,
    };
    await toast('info', `${action.label} queued for ${row.name}`);
    void startPoll(pending);
  } catch (error) {
    await toast('error', `${action.label} failed: ${describeError(error)}`);
  } finally {
    busy = false;
    paint();
  }
};

const sendToAgent = async (): Promise<void> => {
  const line = projectRepoLine(detection, directory);
  const text = projectSummaryText({
    label: line.label,
    branch: line.branch,
    rows,
    verdict: projectVerdict(rows, { incomplete: listsIncomplete() }),
  });
  try {
    // `compose` writes the composer and needs no approval; `prompt` would.
    await host.compose({ text, mode: 'append' });
    await toast('info', 'Komodo project context added to the composer.');
  } catch (error) {
    await toast('error', `Could not reach the chat: ${describeError(error)}`);
  }
};

// ---- Rendering ------------------------------------------------------------

const badgeProps = (): { label: string; tone: 'neutral' | 'success' | 'error' | 'info' } => {
  if (!status) return { label: 'connecting…', tone: 'neutral' };
  if (!status.configured) return { label: 'not configured', tone: 'neutral' };
  if (status.error) return { label: 'error', tone: 'error' };
  return status.coreVersion ? { label: `v${status.coreVersion}`, tone: 'success' } : { label: 'connected', tone: 'success' };
};

const statePill = (label: string, tone: StatusRowView['tone']): HTMLElement => {
  const pill = element('span', 'tag');
  pill.dataset.tone = tone;
  pill.textContent = label || 'unknown';
  return pill;
};

const actionButton = (
  parent: HTMLElement,
  label: string,
  onClick: () => void,
  options: { disabled?: boolean; variant?: 'secondary' | 'ghost'; destructive?: boolean } = {},
): void => {
  handles.push(
    mountButton(parent, {
      label,
      variant: options.destructive ? 'destructive' : (options.variant ?? 'secondary'),
      size: 'xs',
      disabled: options.disabled,
      onClick,
    }),
  );
};

const renderConfirm = (row: StatusRowView, entry: { identity: string; action: ActionSpec }): HTMLElement => {
  const box = element('div', 'confirm');
  box.append(element('p', 'confirm-title', `Run ${entry.action.label} on ${row.name}?`));
  box.append(element('p', 'confirm-note', entry.action.consequence));
  const actions = element('div', 'confirm-actions');

  const cancel = element('span');
  actions.append(cancel);
  actionButton(cancel, 'Cancel', () => {
    confirm = null;
    paint();
  }, { variant: 'secondary' });

  const run = element('span');
  actions.append(run);
  actionButton(run, entry.action.label, () => {
    void runAction(row, entry.action);
  }, {
    destructive: entry.action.variant === 'destructive',
    disabled: busy,
  });

  box.append(actions);
  return box;
};

const renderActions = (row: StatusRowView, polling: boolean): HTMLElement => {
  const identity = identityOf(row);
  const actions = element('div', 'row-actions');
  const primary = row.actions[0];
  const active = busy || polling;

  if (primary) {
    actionButton(
      actions,
      primary.label,
      () => askConfirm(row, primary),
      { disabled: active, variant: 'secondary' },
    );
  }
  if (row.actions.length > 1) {
    const showing = expandedActions.has(identity);
    actionButton(actions, showing ? 'Less' : 'More', () => {
      if (showing) expandedActions.delete(identity);
      else expandedActions.add(identity);
      paint();
    }, { variant: 'ghost', disabled: active });
  }
  if (row.pinned) {
    actionButton(actions, 'Unpin', () => void unpin(row), { variant: 'ghost', disabled: busy });
  }
  return actions;
};

const renderRow = (row: StatusRowView): HTMLElement => {
  const identity = identityOf(row);
  const rowEl = element('div', 'row');
  const pollForRow = poll !== null && poll.kind === row.kind && poll.id === row.id;
  rowEl.dataset.tone = pollForRow ? (poll?.error ? 'warning' : 'info') : row.tone;

  const main = element('div', 'row-main');
  const top = element('div', 'row-top');
  top.append(element('span', 'row-kind', row.kindLabel));
  top.append(element('span', 'row-name', row.name));
  top.append(statePill(row.stale ? 'missing' : row.state, row.tone));
  if (row.pinned) {
    const pinned = element('span', 'tag', 'pinned');
    pinned.dataset.tone = 'primary';
    top.append(pinned);
  }
  main.append(top);
  const detail = element('div', 'row-sub', row.detail);
  detail.title = row.detail;
  main.append(detail);

  if (pollForRow && poll) {
    const line = element(
      'div',
      'row-sub',
      `${poll.label} · ${poll.status}`,
    );
    line.dataset.tone = poll.status === 'Complete' ? 'success' : 'info';
    main.append(line);
  }

  if (confirm?.identity === identity) {
    rowEl.append(main, renderConfirm(row, confirm));
  } else {
    if (expandedActions.has(identity) && row.actions.length > 1) {
      const extra = element('div', 'row-extra');
      for (const action of row.actions.slice(1)) {
        actionButton(extra, action.label, () => askConfirm(row, action), {
          variant: 'ghost',
          disabled: busy || (poll !== null && poll.error === null),
        });
      }
      main.append(extra);
    }
    // One tracked run at a time: a second action would overwrite the pending
    // record and leave the first update untracked.
    rowEl.append(main, renderActions(row, poll !== null && poll.error === null));
  }

  return rowEl;
};

const paint = (): void => {
  if (!root) return;
  clear();

  const head = element('div', 'status-head');
  head.append(element('h2', 'status-title', 'Komodo'));
  const badgeRoot = element('span');
  head.append(badgeRoot);
  handles.push(mountBadge(badgeRoot, badgeProps()));
  head.append(element('span', 'spacer'));

  const send = element('span');
  head.append(send);
  actionButton(send, 'Send to agent', () => void sendToAgent(), {
    variant: 'ghost',
    disabled: rows.length === 0 || busy,
  });
  const refresh = element('span');
  head.append(refresh);
  handles.push(
    mountButton(refresh, {
      label: 'Refresh',
      variant: 'ghost',
      size: 'xs',
      loading: loading,
      disabled: busy,
      onClick: () => void refreshNow(),
    }),
  );
  root.append(head);

  if (!status) {
    root.append(note(loadError ?? 'Connecting to Komodo…', loadError ? 'error' : 'neutral'));
    requestAnimationFrame(fitHeight);
    return;
  }
  if (!status.configured) {
    root.append(note('Not configured — open the Komodo panel to add credentials.'));
    requestAnimationFrame(fitHeight);
    return;
  }
  if (status.error) {
    const message = status.error;
    root.append(note(message, 'error'));
    requestAnimationFrame(fitHeight);
    return;
  }
  if (loadError) {
    root.append(note(loadError, 'error'));
    requestAnimationFrame(fitHeight);
    return;
  }

  const line = projectRepoLine(detection, directory);
  const tag = projectSourceTag(rows, detection?.isGit === true);
  const project = element('div', 'project');
  const repo = element('span', 'project-repo', line.label);
  if (line.url) repo.title = line.url;
  project.append(repo);
  if (line.branch) project.append(element('span', 'project-branch', `· ${line.branch}`));
  const tagEl = element('span', 'tag', tag.label);
  tagEl.dataset.tone = tag.tone;
  project.append(tagEl);
  root.append(project);

  const verdict = projectVerdict(rows, { incomplete: listsIncomplete() });
  const verdictEl = element('p', 'verdict', verdict.text);
  verdictEl.dataset.tone = verdict.tone;
  root.append(verdictEl);

  const visible = expanded ? rows : rows.slice(0, VISIBLE_ROWS);
  if (visible.length > 0) {
    const list = element('div', 'rows');
    list.setAttribute('role', 'group');
    list.setAttribute('aria-label', 'Komodo resources for this project');
    for (const row of visible) list.append(renderRow(row));
    root.append(list);
  } else {
    root.append(
      note(
        detection && !detection.isGit
          ? 'No git remote here — pin Komodo resources in the panel.'
          : 'Pin resources in the Komodo panel to see them here.',
      ),
    );
  }

  if (rows.length > VISIBLE_ROWS) {
    const more = element('div');
    root.append(more);
    actionButton(more, expanded ? 'Show less' : `${rows.length - VISIBLE_ROWS} more`, () => {
      expanded = !expanded;
      paint();
    }, { variant: 'ghost' });
  }

  if (listNote) root.append(note(listNote, 'warning'));

  requestAnimationFrame(() => {
    fitHeight();
    if (focusConfirm) {
      focusConfirm = false;
      const first = root?.querySelector<HTMLElement>('.confirm-actions .oc-sdk-btn') ?? null;
      first?.focus();
    }
  });
};

// ---- Host wiring ----------------------------------------------------------

host.onReady((context) => {
  applyHostReady(context, document.documentElement);
  // A later ready is a theme/settings snapshot; keep the mounted content.
  if (mounted) return;
  mounted = true;
  directory = context.directory;
  root = document.querySelector<HTMLElement>('#root');
  if (!root) return;
  paint();
  void load();

  if (refreshTimer === undefined) {
    refreshTimer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void load();
    }, REFRESH_MS);
  }
});

host.onDirectory((next) => {
  if (!mounted) return;
  directory = next;
  detection = null;
  pins = [];
  rows = [];
  expanded = false;
  expandedActions = new Set();
  confirm = null;
  resumeTried = false;
  pollToken += 1;
  poll = null;
  void load();
});

document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape' || !confirm) return;
  event.preventDefault();
  event.stopPropagation();
  confirm = null;
  paint();
});

window.addEventListener('pagehide', () => {
  if (refreshTimer !== undefined) window.clearInterval(refreshTimer);
  refreshTimer = undefined;
  pollToken += 1;
  loadToken += 1;
  clear();
  host.dispose();
});
