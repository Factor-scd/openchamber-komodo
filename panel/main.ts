// Komodo panel entry point.
//
// The page is a sandboxed iframe, so everything runs through the host API:
// `serviceRequest` reaches the loopback Komodo service, `compose`/`attach`/`toast`
// talk to the chat shell. The API key stays in the service's config file; this
// frame never reads it. The bundle is one classic IIFE (see panel/index.html).

import {
  connectHost,
  type AttachIssueRequest,
  type HostReadyContext,
} from '@openchamber/sdk';
import {
  applyHostReady,
  mountBadge,
  mountBanner,
  mountButton,
  mountEmpty,
  mountList,
  mountProgress,
  mountSearchField,
  mountSelect,
  mountSpinner,
  mountTabs,
  mountTextField,
  type BadgeHandle,
  type BannerHandle,
  type BannerProps,
  type BannerTone,
  type ButtonHandle,
  type ButtonVariant,
  type ListItem,
  type TabsHandle,
} from '@openchamber/sdk/ui';
import { confirmAction } from './confirm.ts';
import { createService, describeError, PanelError, toPanelError, type ServiceApi } from './service.ts';
import {
  badgeToneForState,
  buildAgentReport,
  classifyLogLine,
  countLogLines,
  decideBootstrap,
  filterItems,
  filterLogLines,
  formatNumber,
  formatRelativeTime,
  formatTimestamp,
  formatUsage,
  formatVersion,
  logResponseText,
  matchDeploymentToStack,
  mergeById,
  parsePercentText,
  percentOf,
  resolveByName,
  resourceUrl,
  sortByHealth,
  summarizeContainers,
  summarizeTrend,
  updateIdOf,
  RESOURCE_KINDS,
  PROVIDER_ID,
  type KomodoResourceKind,
  type PanelTone,
} from '../lib/panel-logic.ts';
import { barGeometry, sparklineGeometry } from '../lib/sparkline.ts';
import {
  DEPLOYMENT_ACTIONS,
  REPO_ACTIONS,
  RUN_ACTION,
  RUN_BUILD,
  RUN_PROCEDURE,
  STACK_ACTIONS,
  type ActionSpec,
} from '../lib/actions.ts';
import {
  hasPin,
  parsePinsForProject,
  pinKey,
  pinnedIdsFor,
  serializePins,
  togglePin,
  type PinKind,
  type ProjectPin,
} from '../lib/pins.ts';
import { projectKeyOf } from '../lib/project-match.ts';
import type {
  Action,
  ActionListItem,
  ActionListItemInfo,
  Build,
  BuildListItem,
  BuildListItemInfo,
  BuildMonthlyStats,
  ContainerListItem,
  ContainerStats,
  Deployment,
  DeploymentListItem,
  DeploymentListItemInfo,
  HistoricalServerStats,
  ListUpdatesResponse,
  Procedure,
  ProcedureListItem,
  ProcedureListItemInfo,
  ProjectDetection,
  Repo,
  RepoListItem,
  RepoListItemInfo,
  ServerListItem,
  ServiceStatus,
  Stack,
  StackListItem,
  StackListItemInfo,
  SystemDiskUsage,
  SystemStats,
  Timelength,
  Update,
  UpdateListItem,
} from '../lib/types.ts';

const CONFIG_PATH = '~/.config/openchamber-komodo/config.json';
const LIST_PAGE_SIZE = 100;
const LOG_TAILS = [100, 200, 500, 1000, 2000];
const LOG_TAIL = 200;
const POLL_INTERVAL_MS = 1_500;
// Live smoke against Core 2.3.3: a `RunBuild` took ~86 s (a `DeployStack` ~17 s,
// a `RunProcedure` ~29 s), so a 45 s deadline would abandon most builds. Five
// minutes covers realistic multi-stage builds; the UI just shows "Timed out"
// when it is exceeded.
const POLL_TIMEOUT_MS = 300_000;
const AUTO_REFRESH_MS = 30_000;
const HISTORY_GRANULARITIES: ReadonlyArray<{ id: Timelength; label: string }> = [
  { id: '5-min', label: '5 min' },
  { id: '15-min', label: '15 min' },
  { id: '1-hr', label: '1 hour' },
  { id: '1-day', label: '1 day' },
];

type TabId = 'servers' | 'stacks' | 'deployments' | 'builds' | 'repos' | 'procedures' | 'actions';

const TABS: ReadonlyArray<{ id: TabId; label: string; singular: string }> = [
  { id: 'servers', label: 'Servers', singular: 'server' },
  { id: 'stacks', label: 'Stacks', singular: 'stack' },
  { id: 'deployments', label: 'Deployments', singular: 'deployment' },
  { id: 'builds', label: 'Builds', singular: 'build' },
  { id: 'repos', label: 'Repos', singular: 'repo' },
  { id: 'procedures', label: 'Procedures', singular: 'procedure' },
  { id: 'actions', label: 'Actions', singular: 'action' },
];

const LIST_RPC: Record<TabId, string> = {
  servers: 'ListServers',
  stacks: 'ListStacks',
  deployments: 'ListDeployments',
  builds: 'ListBuilds',
  repos: 'ListRepos',
  procedures: 'ListProcedures',
  actions: 'ListActions',
};

const tabMeta = (tab: TabId): { id: TabId; label: string; singular: string } =>
  TABS.find((item) => item.id === tab) ?? TABS[0]!;

// ---- State ----------------------------------------------------------------

type PollState = {
  id: string;
  status: string;
  success: boolean | null;
  error: string | null;
  update?: Update;
  truncated?: boolean;
};

type UpdateView = {
  id: string;
  loading: boolean;
  error: string | null;
  update: Update | null;
  truncated?: boolean;
};

type ServerDetail = {
  tab: 'servers';
  server: ServerListItem;
  stats: SystemStats | null;
  statsError: string | null;
  containers: ContainerListItem[] | null;
  containersError: string | null;
  history: HistoricalServerStats | null;
  historyError: string | null;
  granularity: Timelength;
};

type StackDetail = {
  tab: 'stacks';
  id: string;
  stack: Stack;
  /** List-item view: state, host, repo, services. `GetStack.info` is different. */
  info: StackListItemInfo | null;
  log: string;
  logError: string | null;
  logTruncated: boolean;
  deployments: DeploymentListItem[];
  deploymentsError: string | null;
};

type DeploymentDetail = {
  tab: 'deployments';
  id: string;
  deployment: Deployment;
  /** List-item view: state, host, image. `GetDeployment.info` is different. */
  info: DeploymentListItemInfo | null;
  stats: ContainerStats | null;
  statsError: string | null;
  log: string;
  logError: string | null;
  logTruncated: boolean;
  updates: UpdateListItem[];
  updatesError: string | null;
};

type BuildDetail = {
  tab: 'builds';
  id: string;
  build: Build;
  /** List-item view: state, version, repo, branch. `GetBuild.info` is different. */
  info: BuildListItemInfo | null;
  updates: UpdateListItem[];
  updatesError: string | null;
  monthly: BuildMonthlyStats | null;
  monthlyError: string | null;
};

type RepoDetail = {
  tab: 'repos';
  id: string;
  repo: Repo;
  /** List-item view: state, provider, hashes. `GetRepo.info` is different. */
  info: RepoListItemInfo | null;
  updates: UpdateListItem[];
  updatesError: string | null;
};

type ProcedureDetail = {
  tab: 'procedures';
  id: string;
  procedure: Procedure;
  /** Core stores no info on `GetProcedure`; run state comes from the list. */
  info: ProcedureListItemInfo | null;
  updates: UpdateListItem[];
  updatesError: string | null;
};

type ActionDetail = {
  tab: 'actions';
  id: string;
  action: Action;
  /** Core stores no info on `GetAction`; run state comes from the list. */
  info: ActionListItemInfo | null;
  updates: UpdateListItem[];
  updatesError: string | null;
};

type DetailData =
  | ServerDetail
  | StackDetail
  | DeploymentDetail
  | BuildDetail
  | RepoDetail
  | ProcedureDetail
  | ActionDetail;

type TabState = {
  items: unknown[] | null;
  loading: boolean;
  loadingMore: boolean;
  error: string | null;
  page: number;
  hasMore: boolean;
  query: string;
  selectedId: string | null;
  detail: DetailData | null;
  detailLoading: boolean;
  detailError: string | null;
  detailLoadedAt: number | null;
  updateView: UpdateView | null;
  poll: PollState | null;
  actionBusy: boolean;
  logQuery: string;
  logTail: number;
  logWrap: boolean;
  /** Selected service for a Swarm stack's log; null for Server-mode stacks. */
  logService: string | null;
};

const createTabState = (): TabState => ({
  items: null,
  loading: false,
  loadingMore: false,
  error: null,
  page: 0,
  hasMore: false,
  query: '',
  selectedId: null,
  detail: null,
  detailLoading: false,
  detailError: null,
  detailLoadedAt: null,
  updateView: null,
  poll: null,
  actionBusy: false,
  logQuery: '',
  logTail: LOG_TAIL,
  logWrap: true,
  logService: null,
});

const tabState: Record<TabId, TabState> = {
  servers: createTabState(),
  stacks: createTabState(),
  deployments: createTabState(),
  builds: createTabState(),
  repos: createTabState(),
  procedures: createTabState(),
  actions: createTabState(),
};

const listToken: Record<TabId, number> = {
  servers: 0,
  stacks: 0,
  deployments: 0,
  builds: 0,
  repos: 0,
  procedures: 0,
  actions: 0,
};
const detailToken: Record<TabId, number> = {
  servers: 0,
  stacks: 0,
  deployments: 0,
  builds: 0,
  repos: 0,
  procedures: 0,
  actions: 0,
};

// ---- DOM helpers ----------------------------------------------------------

/** A DOM subtree that owns the mount handles created inside it. */
class Slot {
  readonly el: HTMLElement;
  private handles: Array<{ dispose: () => void }> = [];

  constructor(el: HTMLElement) {
    this.el = el;
  }

  add<T extends { dispose: () => void }>(handle: T): T {
    this.handles.push(handle);
    return handle;
  }

  /** Dispose every kit node, then drop the plain DOM. Safe to call repeatedly. */
  clear(): void {
    for (const handle of this.handles.splice(0).reverse()) {
      try {
        handle.dispose();
      } catch {
        // A handle whose node the host already removed must not break a repaint.
      }
    }
    this.el.replaceChildren();
  }
}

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

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const joinParts = (parts: Array<string | null | undefined>, separator = ' · '): string =>
  parts.filter((part): part is string => typeof part === 'string' && part.trim().length > 0).join(separator);

// ---- Host wiring ----------------------------------------------------------

const host = connectHost();
const service: ServiceApi = createService(host);

let mounted = false;
let view: 'loading' | 'setup' | 'panel' = 'loading';
let status: ServiceStatus | null = null;
let activeTab: TabId = 'servers';
let initialItem: AttachIssueRequest | null = null;

// Project context for pins. The directory comes from the host; the git facts
// come from the service, because this frame has no filesystem capability.
let projectDirectory: string | null = null;
let projectDetection: ProjectDetection | null = null;
let projectPins: ProjectPin[] = [];
let projectLoadToken = 0;

let panelRoot: HTMLElement | null = null;
let bodySlot: Slot | null = null;
let statusBadge: BadgeHandle | null = null;
let settingsButton: ButtonHandle | null = null;

let listPane: HTMLElement | null = null;
let detailPane: HTMLElement | null = null;
let listSlot: Slot | null = null;
let detailSlot: Slot | null = null;
let toolbarSlot: Slot | null = null;
let tabsHandle: TabsHandle | null = null;

let autoRefresh: number | undefined;
let pollToken = 0;

// ---- Small UI helpers -----------------------------------------------------

const toast = async (kind: 'info' | 'success' | 'error', message: string): Promise<void> => {
  try {
    await host.toast({ kind, message });
  } catch {
    // The frame may already be gone; a failed toast is not worth surfacing.
  }
};

const toneForPercent = (percent: number | null): PanelTone => {
  if (percent === null) return 'neutral';
  if (percent >= 90) return 'error';
  if (percent >= 75) return 'warning';
  return 'primary';
};

const updateTone = (update: UpdateListItem): PanelTone => {
  if (update.status === 'Complete') return update.success ? 'success' : 'error';
  if (update.status === 'InProgress') return 'info';
  return 'neutral';
};

const setStatusBadge = (props: { label: string; tone: PanelTone }): void => {
  statusBadge?.update(props);
};

const badgeForStatus = (): { label: string; tone: PanelTone } => {
  if (!status) return { label: 'connecting…', tone: 'neutral' };
  if (!status.configured) return { label: 'not configured', tone: 'neutral' };
  if (status.error) return { label: 'error', tone: 'error' };
  return status.coreVersion
    ? { label: `v${status.coreVersion}`, tone: 'success' }
    : { label: 'connected', tone: 'success' };
};

// ---- Project pins ---------------------------------------------------------

const projectKey = (): string | null =>
  projectKeyOf({ detection: projectDetection, directory: projectDirectory });

const isPinnableTab = (tab: TabId): tab is PinKind =>
  tab === 'stacks' || tab === 'builds' || tab === 'repos' || tab === 'deployments';

const pinnedIdsForTab = (tab: TabId): Set<string> =>
  isPinnableTab(tab) ? pinnedIdsFor(projectPins, tab) : new Set<string>();

/**
 * Resolve the open project's git facts and its pins. The host supplies the
 * directory; the service reads git; storage holds the pins. A failure in any
 * step degrades to "no pins", never to a broken panel.
 */
const loadProject = async (directory: string | null): Promise<void> => {
  projectLoadToken += 1;
  const token = projectLoadToken;
  projectDirectory = directory;
  projectDetection = null;
  projectPins = [];
  if (!directory) return;

  try {
    const detection = await service.project(directory);
    if (token !== projectLoadToken) return;
    projectDetection = detection;
  } catch {
    if (token !== projectLoadToken) return;
    projectDetection = null;
  }

  const key = projectKey();
  if (!key) return;
  try {
    const stored = await host.storage.get(pinKey(key));
    if (token !== projectLoadToken) return;
    projectPins = parsePinsForProject(stored, key);
  } catch {
    if (token !== projectLoadToken) return;
    projectPins = [];
  }
};

const toggleResourcePin = async (kind: PinKind, id: string, name: string): Promise<void> => {
  const key = projectKey();
  if (!key) {
    await toast('error', 'Open a project before pinning a Komodo resource.');
    return;
  }
  const previous = projectPins;
  const wasPinned = hasPin(previous, kind, id);
  projectPins = togglePin(previous, { kind, id, name });
  try {
    await host.storage.set(pinKey(key), serializePins(key, projectPins));
  } catch (error) {
    projectPins = previous;
    await toast('error', `Could not save the pin: ${describeError(error)}`);
    return;
  }
  await toast(
    'success',
    wasPinned ? `${name} unpinned from this project` : `${name} pinned to this project`,
  );
  paintList();
  paintDetail();
};

const pinHeroAction = (kind: PinKind, id: string, name: string): HeroAction => ({
  label: hasPin(projectPins, kind, id) ? 'Unpin from project' : 'Pin to project',
  variant: 'ghost',
  disabled: projectKey() === null,
  onClick: () => void toggleResourcePin(kind, id, name),
});

const samePins = (left: readonly ProjectPin[], right: readonly ProjectPin[]): boolean =>
  left.length === right.length &&
  left.every((pin, index) => {
    const other = right[index];
    return other !== undefined && other.kind === pin.kind && other.id === pin.id;
  });

/**
 * Re-read the pins without re-running git. The status frame can unpin a
 * resource while the panel stays mounted, so the 30 s list refresh also pulls
 * the stored pins and repaints when they changed.
 */
const refreshPins = async (): Promise<void> => {
  const key = projectKey();
  if (!key) return;
  try {
    const next = parsePinsForProject(await host.storage.get(pinKey(key)), key);
    if (samePins(next, projectPins)) return;
    projectPins = next;
    if (view === 'panel') {
      paintList();
      paintDetail();
    }
  } catch {
    // A storage hiccup keeps the pins the panel already has.
  }
};

const sectionTitle = (parent: HTMLElement, text: string): HTMLElement => {
  const node = element('h3', 'komodo-h3', text);
  parent.append(node);
  return node;
};

const footnote = (parent: HTMLElement, text: string): void => {
  parent.append(element('p', 'komodo-muted', text));
};

const buttonRow = (parent: HTMLElement): HTMLElement => {
  const row = element('div', 'komodo-actions');
  parent.append(row);
  return row;
};

/** Carded section: `<section class="komodo-section">` with a header row + body. */
const sectionCard = (
  parent: HTMLElement,
  title: string,
  sub?: string,
): { section: HTMLElement; body: HTMLElement; head: HTMLElement } => {
  const section = element('section', 'komodo-section');
  const head = element('div', 'komodo-section-head');
  head.append(element('h3', 'komodo-h3', title));
  if (sub) {
    const note = element('p', 'komodo-section-sub', sub);
    section.append(head, note);
  } else {
    section.append(head);
  }
  const body = element('div', 'komodo-section-body');
  section.append(body);
  parent.append(section);
  return { section, body, head };
};

type StatCard = {
  label: string;
  value: string;
  sub?: string;
  tone?: PanelTone;
};

/** Small metric grid used at the top of detail views (max 4 cards, wraps). */
const statGrid = (parent: HTMLElement, stats: StatCard[]): void => {
  if (stats.length === 0) return;
  const grid = element('div', 'komodo-stat-grid');
  for (const stat of stats.slice(0, 8)) {
    const card = element('div', 'komodo-stat');
    if (stat.tone && stat.tone !== 'neutral') card.dataset.tone = stat.tone;
    card.append(element('span', 'komodo-stat-label', stat.label));
    card.append(element('span', 'komodo-stat-value', stat.value));
    if (stat.sub) card.append(element('span', 'komodo-stat-sub', stat.sub));
    grid.append(card);
  }
  parent.append(grid);
};

type KvRow = { key: string; value: string; mono?: boolean };

/** Definition-list style rows replacing `mountText` blobs. */
const kvList = (parent: HTMLElement, rows: KvRow[]): void => {
  const filtered = rows.filter((row) => row.value.trim().length > 0);
  if (filtered.length === 0) return;
  const list = element('div', 'komodo-kv');
  for (const row of filtered) {
    const line = element('div', 'komodo-kv-row');
    line.append(element('span', 'komodo-kv-key', row.key));
    const value = element('span', row.mono ? 'komodo-kv-val mono' : 'komodo-kv-val', row.value);
    line.append(value);
    list.append(line);
  }
  parent.append(list);
};

const skeleton = (parent: HTMLElement, rows: number, cards = 0): void => {
  const box = element('div', 'komodo-skeleton');
  box.setAttribute('aria-hidden', 'true');
  for (let index = 0; index < rows; index += 1) box.append(element('div', 'komodo-skeleton-row'));
  for (let index = 0; index < cards; index += 1) box.append(element('div', 'komodo-skeleton-card'));
  parent.append(box);
};

type HeroAction = {
  label: string;
  variant?: ButtonVariant;
  disabled?: boolean;
  onClick: () => void;
};

/**
 * Sticky detail hero: kicker + large title + subtitle, state badge on the
 * right, then an Updated/Refresh meta row and grouped primary actions.
 */
const heroHeader = (
  parent: HTMLElement,
  options: {
    kicker: string;
    title: string;
    subtitle: string;
    state: string | null | undefined;
    updatedAt: number | null;
    refreshing: boolean;
    onRefresh: () => void;
    primary: HeroAction[];
    secondary?: HeroAction[];
  },
): void => {
  const hero = element('div', 'komodo-hero');
  const top = element('div', 'komodo-hero-top');
  const titles = element('div', 'komodo-hero-titles');
  titles.append(element('p', 'komodo-hero-kicker', options.kicker));
  titles.append(element('h2', 'komodo-h2', options.title));
  if (options.subtitle) titles.append(element('p', 'komodo-hero-sub', options.subtitle));
  top.append(titles);
  const side = element('div', 'komodo-hero-side');
  detailSlot?.add(mountBadge(side, { label: options.state || 'unknown', tone: badgeToneForState(options.state) }));
  top.append(side);
  hero.append(top);

  const meta = element('div', 'komodo-hero-meta');
  meta.append(
    element(
      'span',
      'komodo-updated',
      options.updatedAt ? `Updated ${formatRelativeTime(options.updatedAt)}` : 'Never loaded',
    ),
  );
  meta.append(element('span', 'komodo-spacer'));
  detailSlot?.add(
    mountButton(meta, {
      label: 'Refresh',
      variant: 'ghost',
      size: 'xs',
      loading: options.refreshing,
      onClick: options.onRefresh,
    }),
  );
  hero.append(meta);

  if (options.primary.length > 0 || (options.secondary?.length ?? 0) > 0) {
    const actions = element('div', 'komodo-hero-actions');
    const primary = element('div', 'komodo-action-group');
    for (const action of options.primary) {
      detailSlot?.add(
        mountButton(primary, {
          label: action.label,
          variant: action.variant ?? 'secondary',
          size: 'sm',
          disabled: action.disabled,
          onClick: action.onClick,
        }),
      );
    }
    actions.append(primary);
    if (options.secondary && options.secondary.length > 0) {
      actions.append(element('span', 'komodo-action-divider'));
      const extra = element('div', 'komodo-action-group');
      for (const action of options.secondary) {
        detailSlot?.add(
          mountButton(extra, {
            label: action.label,
            variant: action.variant ?? 'ghost',
            size: 'xs',
            disabled: action.disabled,
            onClick: action.onClick,
          }),
        );
      }
      actions.append(extra);
    }
    hero.append(actions);
  }
  parent.append(hero);
};

const SVG_NS = 'http://www.w3.org/2000/svg';

const sparklineSeries = (
  history: HistoricalServerStats | null,
  pick: (sample: HistoricalServerStats['stats'][number]) => number | null,
): Array<number | null> => {
  const samples = Array.isArray(history?.stats) ? history.stats : [];
  return [...samples]
    .sort((left, right) => (left?.ts ?? 0) - (right?.ts ?? 0))
    .map((sample) => {
      const value = pick(sample);
      return typeof value === 'number' && Number.isFinite(value) ? value : null;
    });
};

const trendTone = (latest: number | null, suffix: string): PanelTone => {
  if (latest === null || suffix !== '%') return 'neutral';
  if (latest >= 90) return 'error';
  if (latest >= 75) return 'warning';
  return 'neutral';
};

const renderSparkline = (
  parent: HTMLElement,
  label: string,
  values: Array<number | null>,
  suffix = '%',
): void => {
  const geo = sparklineGeometry(values, { width: 260, height: 64 });
  const summary = summarizeTrend(values);
  const latest = geo.last === null ? '—' : `${formatNumber(geo.last, 0)}${suffix}`;
  const tone = trendTone(geo.last, suffix);
  const wrap = element('div', 'komodo-trend');
  if (tone !== 'neutral') wrap.dataset.tone = tone;
  const head = element('div', 'komodo-trend-head');
  head.append(element('span', 'komodo-trend-label', label));
  head.append(element('span', 'komodo-trend-value', latest));
  wrap.append(head);

  if (geo.points.length < 2) {
    wrap.append(element('p', 'komodo-muted', 'Not enough samples yet.'));
    parent.append(wrap);
    return;
  }

  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 260 64');
  svg.setAttribute('preserveAspectRatio', 'none');
  svg.setAttribute('class', 'komodo-sparkline');
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', `${label} trend; latest ${latest}`);
  for (const fraction of [0.25, 0.5, 0.75]) {
    const grid = document.createElementNS(SVG_NS, 'line');
    grid.setAttribute('x1', '0');
    grid.setAttribute('x2', '260');
    grid.setAttribute('y1', String(64 * fraction));
    grid.setAttribute('y2', String(64 * fraction));
    grid.setAttribute('class', 'komodo-sparkline-grid');
    svg.append(grid);
  }
  const area = document.createElementNS(SVG_NS, 'path');
  area.setAttribute('d', geo.area);
  area.setAttribute('class', 'komodo-sparkline-area');
  const line = document.createElementNS(SVG_NS, 'path');
  line.setAttribute('d', geo.path);
  line.setAttribute('class', 'komodo-sparkline-line');
  svg.append(area, line);
  const lastPoint = geo.points[geo.points.length - 1];
  if (lastPoint) {
    const dot = document.createElementNS(SVG_NS, 'circle');
    dot.setAttribute('cx', String(lastPoint.x));
    dot.setAttribute('cy', String(lastPoint.y));
    dot.setAttribute('r', '3');
    dot.setAttribute('class', 'komodo-sparkline-dot');
    svg.append(dot);
  }
  wrap.append(svg);
  const foot = element('div', 'komodo-trend-foot');
  const range = summary.min !== null && summary.max !== null
    ? `min ${formatNumber(summary.min, 0)}${suffix} · max ${formatNumber(summary.max, 0)}${suffix}`
    : '—';
  foot.append(element('span', '', range));
  const delta = summary.delta === null
    ? `${summary.count} samples`
    : `${summary.delta >= 0 ? '+' : ''}${formatNumber(summary.delta, 1)}${suffix} · ${summary.count} samples`;
  foot.append(element('span', '', delta));
  wrap.append(foot);
  parent.append(wrap);
};

const renderDailyBars = (parent: HTMLElement, days: Array<{ count: number; ts: number }>): void => {
  const values = days.slice(-30).map((day) => (Number.isFinite(day?.count) ? day.count : 0));
  const geo = barGeometry(values, { width: 260, height: 68, gap: 3 });
  const wrap = element('div', 'komodo-trend');
  const head = element('div', 'komodo-trend-head');
  head.append(element('span', 'komodo-trend-label', 'Builds per day (last 30)'));
  head.append(element('span', 'komodo-trend-value', `${geo.total} total`));
  wrap.append(head);
  if (geo.bars.length === 0) {
    wrap.append(element('p', 'komodo-muted', 'No build activity recorded.'));
    parent.append(wrap);
    return;
  }
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 260 68');
  svg.setAttribute('preserveAspectRatio', 'none');
  svg.setAttribute('class', 'komodo-bars');
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', `Builds per day for the last ${geo.bars.length} days, ${geo.total} total`);
  for (const bar of geo.bars) {
    const rect = document.createElementNS(SVG_NS, 'rect');
    rect.setAttribute('x', String(bar.x));
    rect.setAttribute('y', String(bar.y));
    rect.setAttribute('width', String(bar.width));
    rect.setAttribute('height', String(Math.max(1.5, bar.height)));
    rect.setAttribute('rx', '1.5');
    rect.setAttribute('class', 'komodo-bar');
    if (bar.height <= 0) rect.setAttribute('opacity', '0.25');
    svg.append(rect);
  }
  wrap.append(svg);
  const foot = element('div', 'komodo-trend-foot');
  foot.append(element('span', '', `peak ${geo.max}/day`));
  foot.append(element('span', '', `${geo.bars.length} days`));
  wrap.append(foot);
  parent.append(wrap);
};

type LogBlockOptions = {
  title: string;
  text: string;
  error?: string | null;
  truncated?: boolean;
  state?: TabState;
  onTailChange?: (tail: number) => void;
  onSendToAgent?: () => void;
  /** Swarm stacks answer one service at a time; offer a picker for them. */
  services?: Array<{ id: string; label: string }>;
  service?: string | null;
  onServiceChange?: (service: string) => void;
};

const renderLogs = (parent: HTMLElement, options: LogBlockOptions): void => {
  const { section, body, head } = sectionCard(parent, options.title);
  head.append(element('span', 'komodo-spacer'));
  const totalLines = countLogLines(options.text);

  if (options.error) {
    const err = element('p', 'komodo-muted', `Log unavailable: ${options.error}`);
    body.append(err);
    return;
  }

  const card = element('div', 'komodo-log-card');
  body.append(card);
  const toolbar = element('div', 'komodo-log-toolbar');
  card.append(toolbar);

  const paintLines = (box: HTMLElement): void => {
    box.replaceChildren();
    const filtered = filterLogLines(options.text, options.state?.logQuery ?? '');
    const lines = filtered.length > 0 ? filtered.split('\n') : [];
    if (lines.length === 0) {
      const empty = element('div', 'komodo-log-empty');
      empty.textContent = options.state?.logQuery
        ? `No lines match “${options.state.logQuery}”.`
        : 'No output yet.';
      box.append(empty);
      return;
    }
    const fragment = document.createDocumentFragment();
    lines.forEach((lineText, index) => {
      const line = document.createElement('div');
      line.className = 'komodo-log-line';
      const tone = classifyLogLine(lineText);
      if (tone !== 'info') line.dataset.tone = tone;
      const num = document.createElement('span');
      num.className = 'komodo-log-line-num';
      num.textContent = String(index + 1);
      const text = document.createElement('span');
      text.className = 'komodo-log-line-text';
      text.textContent = lineText.length > 0 ? lineText : ' ';
      line.append(num, text);
      fragment.append(line);
    });
    box.append(fragment);
  };

  const box = element('div', 'komodo-log');
  box.dataset.wrap = options.state?.logWrap === false ? 'false' : 'true';
  card.append(box);

  const meta = element('span', 'komodo-log-meta');
  const updateMeta = (): void => {
    const filtered = filterLogLines(options.text, options.state?.logQuery ?? '');
    const shown = filtered.length > 0 ? filtered.split('\n').length : 0;
    const bits = options.state?.logQuery ? `${shown} of ${totalLines} lines` : `${totalLines} lines`;
    meta.textContent = options.truncated ? `${bits} · truncated by service` : bits;
  };

  if (options.state) {
    const searchWrap = element('div', 'komodo-search-row');
    toolbar.append(searchWrap);
    detailSlot?.add(
      mountSearchField(searchWrap, {
        value: options.state.logQuery,
        placeholder: 'Filter log lines…',
        label: 'Filter log lines',
        onChange: (value) => {
          if (!options.state) return;
          options.state.logQuery = value;
          paintLines(box);
          updateMeta();
        },
      }),
    );
  }
  if (options.services && options.services.length > 0 && options.onServiceChange) {
    detailSlot?.add(
      mountSelect(toolbar, {
        label: 'Service',
        value: options.service ?? options.services[0]?.id ?? null,
        options: options.services,
        onChange: options.onServiceChange,
      }),
    );
  }
  if (options.state && options.onTailChange) {
    detailSlot?.add(
      mountSelect(toolbar, {
        value: String(options.state.logTail),
        options: LOG_TAILS.map((tail) => ({ id: String(tail), label: `${tail} lines` })),
        onChange: (id) => {
          const tail = Number(id);
          if (Number.isFinite(tail) && tail > 0) options.onTailChange?.(tail);
        },
      }),
    );
    const wrapLabel = options.state.logWrap === false ? 'Wrap: off' : 'Wrap: on';
    detailSlot?.add(
      mountButton(toolbar, {
        label: wrapLabel,
        variant: 'ghost',
        size: 'xs',
        onClick: () => {
          if (!options.state) return;
          options.state.logWrap = !options.state.logWrap;
          box.dataset.wrap = options.state.logWrap ? 'true' : 'false';
          paintDetail();
        },
      }),
    );
  }
  if (options.onSendToAgent) {
    detailSlot?.add(
      mountButton(toolbar, {
        label: 'Send to agent',
        variant: 'ghost',
        size: 'xs',
        onClick: options.onSendToAgent,
      }),
    );
  }
  toolbar.append(meta);

  paintLines(box);
  updateMeta();
  section.dataset.lines = String(totalLines);
  requestAnimationFrame(() => {
    if (document.contains(box) && !options.state?.logQuery) box.scrollTop = box.scrollHeight;
  });
};

const updateLogText = (update: Update | null): string => {
  if (!update || !Array.isArray(update.logs)) return '';
  return update.logs
    .map((log) => {
      const stage = typeof log?.stage === 'string' && log.stage ? `[${log.stage}]` : '[stage]';
      const command = typeof log?.command === 'string' ? log.command : '';
      const parts = [log?.stdout, log?.stderr].filter(
        (part): part is string => typeof part === 'string' && part.trim().length > 0,
      );
      const head = command ? `${stage} ${command}` : stage;
      return parts.length > 0 ? `${head}\n${parts.join('\n')}` : head;
    })
    .join('\n\n');
};

// ---- Shell ----------------------------------------------------------------

const buildShell = (): void => {
  const root = document.querySelector<HTMLElement>('#root');
  if (!root) throw new Error('Missing #root');
  panelRoot = root;

  const header = element('header', 'komodo-header');
  const brand = element('div', 'komodo-brand');
  brand.append(element('span', 'komodo-mark', 'K'));
  brand.append(element('h1', 'komodo-title', 'Komodo'));
  const badgeRoot = element('div', 'komodo-status');
  header.append(brand, badgeRoot, element('span', 'komodo-spacer'));
  const settingsRoot = element('div', 'komodo-settings');
  header.append(settingsRoot);
  root.append(header);

  statusBadge = mountBadge(badgeRoot, { label: 'connecting…', tone: 'neutral' });
  settingsButton = mountButton(settingsRoot, {
    label: 'Settings',
    variant: 'ghost',
    size: 'xs',
    onClick: () => {
      void openSetup();
    },
  });

  bodySlot = new Slot(element('main', 'komodo-body'));
  root.append(bodySlot.el);
};

const showLoadingView = (): void => {
  view = 'loading';
  const slot = bodySlot;
  if (!slot) return;
  resetPanelRefs();
  slot.clear();
  const wrap = element('div', 'komodo-centering');
  slot.el.append(wrap);
  slot.add(mountSpinner(wrap, { label: 'Connecting to Komodo…' }));
};

const resetPanelRefs = (): void => {
  listPane = null;
  detailPane = null;
  listSlot = null;
  detailSlot = null;
  toolbarSlot = null;
  tabsHandle = null;
};

// ---- Setup view -----------------------------------------------------------

/** Working copy of the credentials form; secrets are always blank on open. */
type SetupForm = { baseUrl: string; apiKey: string; apiSecret: string };

const openSetup = async (initialError?: string | null): Promise<void> => {
  view = 'setup';
  settingsButton?.update({ disabled: true });
  setStatusBadge(badgeForStatus());

  const slot = bodySlot;
  if (!slot) return;
  resetPanelRefs();
  slot.clear();

  // Only the URL comes back from `/status`; the panel never reads the file, so
  // the stored key pair cannot leak into this frame.
  const saved = status?.configured && status.baseUrl
    ? { baseUrl: status.baseUrl, apiKey: '', apiSecret: '' }
    : null;
  paintSetup(saved, initialError ?? null);
};

const paintSetup = (config: SetupForm | null, initialError: string | null): void => {
  const slot = bodySlot;
  if (!slot) return;

  const form = {
    baseUrl: config?.baseUrl ?? '',
    apiKey: config?.apiKey ?? '',
    apiSecret: config?.apiSecret ?? '',
  };

  const container = element('div', 'komodo-setup');
  slot.el.append(container);
  const hero = element('div', 'komodo-setup-hero');
  hero.append(element('span', 'komodo-mark', 'K'));
  const heroText = element('div');
  heroText.append(element('h2', '', status?.configured ? 'Komodo settings' : 'Connect to Komodo'));
  heroText.append(
    element(
      'p',
      '',
      status?.configured
        ? 'Update the Core URL or rotate the API key pair. Saving re-tests the connection before returning to the panel.'
        : 'Enter the Core URL and an API key pair (Core → Settings → API Keys). The local service saves and tests the connection.',
    ),
  );
  hero.append(heroText);
  container.append(hero);
  const savedPath = status?.configPath ?? CONFIG_PATH;
  slot.add(
    mountBanner(container, {
      tone: 'info',
      title: 'Where credentials live',
      body: `The local Komodo service writes ${savedPath} (0600) and reads it for every request. The stored key is never returned to this panel; the chat never sees it.`,
    }),
  );

  const card = element('div', 'komodo-card');
  container.append(card);
  const fields = element('div', 'komodo-fields');
  card.append(fields);

  const baseField = slot.add(
    mountTextField(fields, {
      label: 'Komodo base URL',
      value: form.baseUrl,
      placeholder: 'http://komodo.example.com:9120',
      helper: 'http or https, no trailing slash.',
      mono: true,
      onChange: (value) => {
        form.baseUrl = value;
      },
    }),
  );
  const keyField = slot.add(
    mountTextField(fields, {
      label: 'API key',
      value: form.apiKey,
      password: true,
      placeholder: 'K-…',
      helper: status?.configured ? 'Leave blank to keep the saved key.' : 'Core → Settings → API Keys.',
      onChange: (value) => {
        form.apiKey = value;
      },
    }),
  );
  const secretField = slot.add(
    mountTextField(fields, {
      label: 'API secret',
      value: form.apiSecret,
      password: true,
      placeholder: 'S-…',
      helper: status?.configured ? 'Leave blank to keep the saved secret.' : 'Stored only in the service’s config file.',
      onChange: (value) => {
        form.apiSecret = value;
      },
    }),
  );

  const errorBox = element('div', 'komodo-setup-errors');
  container.append(errorBox);
  let errorBanner: BannerHandle | null = null;
  const showError = (message: string | null): void => {
    errorBanner?.dispose();
    errorBanner = null;
    errorBox.replaceChildren();
    if (message) {
      errorBanner = mountBanner(errorBox, { tone: 'error', title: 'Could not connect', body: message });
    }
  };
  if (initialError) showError(initialError);

  const actionRow = buttonRow(card);
  if (status?.configured) {
    slot.add(
      mountButton(actionRow, {
        label: 'Cancel',
        variant: 'ghost',
        size: 'sm',
        onClick: () => {
          void enterPanel(null);
        },
      }),
    );
  }

  let saving = false;
  const saveButton = slot.add(
    mountButton(actionRow, {
      label: 'Save & Test',
      variant: 'default',
      onClick: () => {
        void saveSetup();
      },
    }),
  );

  // Always reachable, in both the first-run and error states: re-probe the
  // service without touching the config so a transient failure can recover.
  let retrying = false;
  const retryButton = slot.add(
    mountButton(actionRow, {
      label: 'Retry connection',
      variant: 'secondary',
      size: 'sm',
      onClick: () => {
        if (retrying) return;
        retrying = true;
        retryButton.update({ loading: true, disabled: true });
        void bootstrap(null);
      },
    }),
  );

  const validate = (): { baseUrl: string; apiKey: string; apiSecret: string } | null => {
    baseField.update({ error: undefined });
    keyField.update({ error: undefined });
    secretField.update({ error: undefined });
    showError(null);

    const baseUrl = form.baseUrl.trim().replace(/\/+$/, '');
    const apiKey = form.apiKey.trim();
    const apiSecret = form.apiSecret.trim();
    let invalid = false;

    if (!baseUrl) {
      baseField.update({ error: 'Required' });
      invalid = true;
    } else if (!/^https?:\/\//i.test(baseUrl)) {
      baseField.update({ error: 'Must start with http:// or https://' });
      invalid = true;
    } else {
      try {
        const parsed = new URL(baseUrl);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          baseField.update({ error: 'Must be an http or https URL' });
          invalid = true;
        }
      } catch {
        baseField.update({ error: 'Not a valid URL' });
        invalid = true;
      }
    }
    // A stored pair can be rotated one half at a time; blank means "keep".
    if (!apiKey && !status?.configured) {
      keyField.update({ error: 'Required' });
      invalid = true;
    }
    if (!apiSecret && !status?.configured) {
      secretField.update({ error: 'Required' });
      invalid = true;
    }
    if (invalid) return null;

    form.baseUrl = baseUrl;
    baseField.update({ value: baseUrl });
    return { baseUrl, apiKey, apiSecret };
  };

  const saveSetup = async (): Promise<void> => {
    if (saving) return;
    const values = validate();
    if (!values) return;

    saving = true;
    saveButton.update({ loading: true, disabled: true });
    try {
      await service.saveConfig({
        baseUrl: values.baseUrl,
        ...(values.apiKey ? { apiKey: values.apiKey } : {}),
        ...(values.apiSecret ? { apiSecret: values.apiSecret } : {}),
      });
    } catch (error) {
      saving = false;
      saveButton.update({ loading: false, disabled: false });
      showError(`Could not save the credentials: ${describeError(error)}`);
      return;
    }

    let next: ServiceStatus;
    try {
      next = await service.status();
    } catch (error) {
      saving = false;
      saveButton.update({ loading: false, disabled: false });
      showError(`Credentials saved, but the local Komodo service did not answer the test request. ${describeError(error)}`);
      return;
    }

    status = next;
    setStatusBadge(badgeForStatus());
    if (!next.configured || next.error) {
      saving = false;
      saveButton.update({ loading: false, disabled: false });
      showError(next.error ?? 'Komodo did not accept those credentials. Check the URL and API key pair.');
      return;
    }

    // Do not keep the secret in panel state once it is safely on disk.
    form.apiKey = '';
    form.apiSecret = '';
    await toast(
      'success',
      next.coreVersion ? `Komodo connected (v${next.coreVersion})` : 'Komodo connected',
    );
    await enterPanel(null);
  };
};

// ---- Panel view -----------------------------------------------------------

const showPanel = (): void => {
  view = 'panel';
  settingsButton?.update({ disabled: false });
  setStatusBadge(badgeForStatus());

  const slot = bodySlot;
  if (!slot) return;
  resetPanelRefs();
  slot.clear();

  const tabBar = element('div', 'komodo-tabbar');
  slot.el.append(tabBar);
  const split = element('div', 'komodo-split');
  slot.el.append(split);

  listPane = element('div', 'komodo-list-pane');
  detailPane = element('div', 'komodo-detail-pane');
  split.append(listPane, detailPane);

  const toolbar = element('div', 'komodo-toolbar');
  const listBody = element('div', 'komodo-list-body');
  listPane.append(toolbar, listBody);
  toolbarSlot = new Slot(toolbar);
  listSlot = new Slot(listBody);
  detailSlot = new Slot(detailPane);

  tabsHandle = slot.add(
    mountTabs(tabBar, {
      items: TABS.map((tab) => ({ id: tab.id, label: tab.label })),
      activeId: activeTab,
      onChange: (id) => switchTab(id as TabId),
    }),
  );

  startAutoRefresh();
  repaintTab();
};

const syncTabs = (): void => {
  tabsHandle?.update({
    activeId: activeTab,
    items: TABS.map((tab) => {
      const count = tabState[tab.id].items?.length;
      return count === undefined ? { id: tab.id, label: tab.label } : { id: tab.id, label: tab.label, count };
    }),
  });
};

const switchTab = (next: TabId): void => {
  if (next === activeTab) {
    tabsHandle?.update({ activeId: next });
    return;
  }
  activeTab = next;
  tabsHandle?.update({ activeId: next });
  repaintTab();
  const state = tabState[next];
  void (async () => {
    // Load the list first: the detail renders state from its list item.
    if (state.items === null && !state.loading) await loadList(next);
    if (state.selectedId && state.detail === null && !state.detailLoading) await loadDetail(next);
  })();
};

const repaintTab = (): void => {
  paintList();
  paintDetail();
};

const searchValues = (tab: TabId, item: unknown): Array<string | number | null | undefined> => {
  if (!isRecord(item)) return [];
  const info = isRecord(item.info) ? item.info : {};
  const text = (value: unknown): string | number | null | undefined =>
    typeof value === 'string' || typeof value === 'number' ? value : undefined;
  switch (tab) {
    case 'servers':
      return [text(item.name), text(info.address), text(info.region), text(info.state)];
    case 'stacks':
      return [text(item.name), text(info.server_name), text(info.state), text(info.status)];
    case 'deployments':
      return [
        text(item.name),
        text(info.custom_name),
        text(info.server_name),
        text(info.image),
        text(info.state),
      ];
    case 'builds':
      return [text(item.name), text(info.repo), text(info.branch), text(info.state)];
    case 'repos':
      return [
        text(item.name),
        text(info.repo),
        text(info.branch),
        text(info.server_name),
        text(info.state),
      ];
    case 'procedures':
      return [text(item.name), text(info.state)];
    case 'actions':
      return [text(item.name), text(info.state)];
    default:
      return [text(item.name)];
  }
};

const visibleItems = (tab: TabId, state: TabState): unknown[] => {
  const items = Array.isArray(state.items) ? state.items : [];
  const filtered = filterItems(items, state.query, (item) => searchValues(tab, item));
  const stateOf = (item: unknown): string | null | undefined => {
    if (!isRecord(item) || !isRecord(item.info)) return null;
    const value = item.info.state;
    return typeof value === 'string' ? value : null;
  };
  const nameOf = (item: unknown): string | null => {
    if (!isRecord(item)) return null;
    return typeof item.name === 'string' ? item.name : null;
  };
  const sorted = sortByHealth(filtered, stateOf, nameOf);
  const pinned = pinnedIdsForTab(tab);
  if (pinned.size === 0) return sorted;

  // Pins first, each group keeping the health sort, so the project's own
  // resources stay on top without hiding anything unhealthy below.
  const pinnedItems: unknown[] = [];
  const rest: unknown[] = [];
  for (const item of sorted) {
    const id = isRecord(item) && typeof item.id === 'string' ? item.id : null;
    if (id && pinned.has(id)) pinnedItems.push(item);
    else rest.push(item);
  }
  return [...pinnedItems, ...rest];
};

const DOT = '●';

const buildRows = (tab: TabId, items: unknown[]): ListItem[] => {
  switch (tab) {
    case 'servers':
      return (items as ServerListItem[]).map((item) => ({
        id: item.id,
        title: item.name,
        subtitle: joinParts([item.info?.address, item.info?.region]) || 'No address reported',
        leading: DOT,
        badge: { label: item.info?.state || 'unknown', tone: badgeToneForState(item.info?.state) },
        meta: item.info?.region || undefined,
      }));
    case 'stacks':
      return (items as StackListItem[]).map((item) => ({
        id: item.id,
        title: item.name,
        subtitle: joinParts([item.info?.server_name, item.info?.status]) || 'No server reported',
        leading: DOT,
        badge: { label: item.info?.state || 'unknown', tone: badgeToneForState(item.info?.state) },
      }));
    case 'deployments':
      return (items as DeploymentListItem[]).map((item) => ({
        id: item.id,
        title: item.info?.custom_name || item.name,
        subtitle: joinParts([item.info?.server_name, item.info?.image]) || 'No server reported',
        leading: DOT,
        badge: { label: item.info?.state || 'unknown', tone: badgeToneForState(item.info?.state) },
        meta: item.info?.update_available ? '⇪ update' : undefined,
      }));
    case 'builds':
      return (items as BuildListItem[]).map((item) => ({
        id: item.id,
        title: item.name,
        subtitle: item.info?.last_built_at ? `Built ${formatTimestamp(item.info.last_built_at)}` : 'Never built',
        leading: DOT,
        badge: { label: item.info?.state || 'unknown', tone: badgeToneForState(item.info?.state) },
        meta: item.info?.version ? `v${formatVersion(item.info.version)}` : undefined,
      }));
    case 'repos':
      return (items as RepoListItem[]).map((item) => {
        const info = item.info;
        return {
          id: item.id,
          title: item.name,
          subtitle:
            joinParts([
              info?.repo ? `${info.repo}${info.branch ? ` · ${info.branch}` : ''}` : null,
              info?.server_name,
            ]) || 'No repository reported',
          leading: DOT,
          badge: { label: info?.state || 'unknown', tone: badgeToneForState(info?.state) },
          meta: info?.cloned_hash ? info.cloned_hash.slice(0, 7) : undefined,
        };
      });
    case 'procedures':
      return (items as ProcedureListItem[]).map((item) => {
        const info = item.info;
        const when = info?.last_run_at
          ? `Last run ${formatTimestamp(info.last_run_at)}`
          : info?.next_scheduled_run
            ? `Next ${formatTimestamp(info.next_scheduled_run)}`
            : 'Never run';
        return {
          id: item.id,
          title: item.name,
          subtitle: when,
          leading: DOT,
          badge: { label: info?.state || 'unknown', tone: badgeToneForState(info?.state) },
          meta: info?.schedule_error
            ? '⚠ schedule'
            : typeof info?.stages === 'number'
              ? `${info.stages} stages`
              : undefined,
        };
      });
    case 'actions':
      return (items as ActionListItem[]).map((item) => {
        const info = item.info;
        const when = info?.last_run_at
          ? `Last run ${formatTimestamp(info.last_run_at)}`
          : info?.next_scheduled_run
            ? `Next ${formatTimestamp(info.next_scheduled_run)}`
            : 'Never run';
        return {
          id: item.id,
          title: item.name,
          subtitle: when,
          leading: DOT,
          badge: { label: info?.state || 'unknown', tone: badgeToneForState(info?.state) },
          meta: info?.schedule_error ? '⚠ schedule' : undefined,
        };
      });
    default:
      return [];
  }
};

const paintListToolbar = (): void => {
  const toolbar = toolbarSlot;
  if (!toolbar) return;
  const state = tabState[activeTab];
  const meta = tabMeta(activeTab);
  const items = Array.isArray(state.items) ? state.items : [];
  const visible = visibleItems(activeTab, state);

  // Auto-refresh rebuilds this toolbar; keep a filter caret where it was.
  const active = document.activeElement;
  const hadFilterFocus =
    active instanceof HTMLInputElement && toolbar.el.contains(active);
  const selection = hadFilterFocus
    ? { start: active.selectionStart, end: active.selectionEnd }
    : null;

  toolbar.clear();
  const row = element('div', 'komodo-toolbar-row');
  const count = element('span', 'komodo-count');
  const bad = visible.filter((item) => {
    if (!isRecord(item) || !isRecord(item.info)) return false;
    const tone = badgeToneForState(typeof item.info.state === 'string' ? item.info.state : null);
    return tone === 'error' || tone === 'warning';
  }).length;
  count.textContent =
    state.items === null
      ? meta.label
      : state.query
        ? `${visible.length} of ${items.length} ${meta.label.toLowerCase()}${bad > 0 ? ` · ${bad} need attention` : ''}`
        : `${items.length} ${meta.label.toLowerCase()}${bad > 0 ? ` · ${bad} need attention` : ''}`;
  row.append(count, element('span', 'komodo-spacer'));
  toolbar.add(
    mountButton(row, {
      label: 'Refresh',
      variant: 'ghost',
      size: 'xs',
      loading: state.loading,
      onClick: () => void refreshCurrentTab(),
    }),
  );
  toolbar.el.append(row);

  if (state.items !== null) {
    const searchRow = element('div', 'komodo-search-row');
    toolbar.el.append(searchRow);
    toolbar.add(
      mountSearchField(searchRow, {
        value: state.query,
        placeholder: `Filter ${meta.label.toLowerCase()}…`,
        label: `Filter ${meta.label.toLowerCase()}`,
        onChange: (value) => {
          state.query = value;
          const visible = filterItems(items, value, (item) => searchValues(activeTab, item));
          count.textContent = value
            ? `${visible.length} of ${items.length} ${meta.label.toLowerCase()}`
            : `${items.length} ${meta.label.toLowerCase()}`;
          paintListRows();
        },
      }),
    );
  }

  if (hadFilterFocus) {
    requestAnimationFrame(() => {
      const input = toolbar.el.querySelector<HTMLInputElement>('.komodo-search-row input');
      if (!input) return;
      input.focus();
      if (selection && selection.start !== null && selection.end !== null) {
        try {
          input.setSelectionRange(selection.start, selection.end);
        } catch {
          // Some input types reject selection ranges; focus alone is enough.
        }
      }
    });
  }
};

const paintListRows = (): void => {
  const pane = listPane;
  const slot = listSlot;
  if (!pane || !slot) return;

  syncTabs();
  const state = tabState[activeTab];
  const meta = tabMeta(activeTab);
  // The scrolling element is the list body, not the pane around it.
  const scrollTop = slot.el.scrollTop;

  slot.clear();
  const content = element('div', 'komodo-list-content');
  slot.el.append(content);

  if (state.error) {
    slot.add(
      mountBanner(content, {
        tone: 'error',
        title: 'Could not load items',
        body: state.error,
        action: { label: 'Retry', onClick: () => void loadList(activeTab, { force: true }) },
      }),
    );
  }

  if (state.items === null) {
    if (!state.error) {
      skeleton(content, 5);
      slot.add(mountSpinner(content, { label: `Loading ${meta.label.toLowerCase()}…` }));
    }
  } else {
    const visible = visibleItems(activeTab, state);
    if (visible.length === 0) {
      if (!state.error) {
        const emptyRoot = element('div');
        content.append(emptyRoot);
        slot.add(
          mountEmpty(emptyRoot, {
            title: state.query ? 'No matches' : `No ${meta.label.toLowerCase()}`,
            body: state.query
              ? `Nothing matched “${state.query}”. Unhealthy items sort first when present — try clearing the filter.`
              : 'Komodo returned an empty list. Resources appear here once they exist in Core.',
          }),
        );
      }
    } else {
      const pinned = pinnedIdsForTab(activeTab);
      const rows = buildRows(activeTab, visible).map((row) =>
        pinned.has(row.id) ? { ...row, subtitle: joinParts(['pinned', row.subtitle]) } : row,
      );
      slot.add(
        mountList(content, {
          ariaLabel: meta.label,
          items: rows,
          selectedId: state.selectedId,
          onSelect: (id) => selectItem(id),
        }),
      );
    }

    if (state.hasMore) {
      const more = element('div', 'komodo-load-more');
      content.append(more);
      slot.add(
        mountButton(more, {
          label: state.loadingMore ? 'Loading…' : 'Load more',
          variant: 'ghost',
          size: 'xs',
          loading: state.loadingMore,
          onClick: () => void loadList(activeTab, { more: true }),
        }),
      );
    }
  }

  slot.el.scrollTop = scrollTop;
};

const paintList = (): void => {
  paintListToolbar();
  paintListRows();
};

const selectItem = (id: string): void => {
  const state = tabState[activeTab];
  if (state.selectedId === id) return;
  cancelPoll();
  state.selectedId = id;
  state.detail = null;
  state.detailError = null;
  state.detailLoadedAt = null;
  state.logQuery = '';
  state.logService = null;
  state.updateView = null;
  state.poll = null;
  paintList();
  paintDetail();
  void loadDetail(activeTab);
};

const paintDetail = (): void => {
  const pane = detailPane;
  const slot = detailSlot;
  if (!pane || !slot) return;

  const state = tabState[activeTab];
  const meta = tabMeta(activeTab);
  // Preserve the log filter focus across poll repaints: remember it, restore after.
  const hadLogFocus = pane.contains(document.activeElement) && document.activeElement instanceof HTMLElement
    && document.activeElement.closest('.komodo-log-toolbar') !== null;
  const scrollTop = pane.scrollTop;

  slot.clear();
  const container = element('div', 'komodo-detail');
  slot.el.append(container);

  if (!state.selectedId) {
    const emptyRoot = element('div');
    container.append(emptyRoot);
    slot.add(
      mountEmpty(emptyRoot, {
        title: 'Select an item',
        body: `Choose a ${meta.singular} from the list. Unhealthy ${meta.label.toLowerCase()} sort to the top.`,
      }),
    );
    pane.scrollTop = 0;
    return;
  }

  if (state.detailError) {
    slot.add(
      mountBanner(container, {
        tone: 'error',
        title: 'Could not load details',
        body: state.detailError,
        action: { label: 'Retry', onClick: () => void loadDetail(activeTab) },
      }),
    );
  }

  const detail = state.detail;
  if (!detail) {
    if (!state.detailError) {
      skeleton(container, 0, 3);
      slot.add(mountSpinner(container, { label: 'Loading details…' }));
    }
    pane.scrollTop = scrollTop;
    return;
  }

  switch (detail.tab) {
    case 'servers':
      renderServerDetail(container, detail);
      break;
    case 'stacks':
      renderStackDetail(container, detail, state);
      break;
    case 'deployments':
      renderDeploymentDetail(container, detail, state);
      break;
    case 'builds':
      renderBuildDetail(container, detail, state);
      break;
    case 'repos':
      renderRepoDetail(container, detail, state);
      break;
    case 'procedures':
      renderProcedureDetail(container, detail, state);
      break;
    case 'actions':
      renderActionDetail(container, detail, state);
      break;
  }

  pane.scrollTop = scrollTop;
  if (hadLogFocus) {
    requestAnimationFrame(() => {
      pane.querySelector<HTMLElement>('.komodo-log-toolbar input')?.focus();
    });
  }
};

// ---- Detail renderers -----------------------------------------------------

const sumDisk = (disks: SystemDiskUsage[] | undefined, key: 'used_gb' | 'total_gb'): number | null => {
  if (!Array.isArray(disks) || disks.length === 0) return null;
  let total = 0;
  let seen = false;
  for (const disk of disks) {
    const value = disk?.[key];
    if (typeof value === 'number' && Number.isFinite(value)) {
      total += value;
      seen = true;
    }
  }
  return seen ? total : null;
};

const sendTextToAgent = async (text: string): Promise<void> => {
  if (!text.trim()) return;
  try {
    // `compose` only writes the composer; unlike `prompt` it needs no approval.
    // Append so a draft the user already typed survives.
    await host.compose({ text, mode: 'append' });
    await toast('info', 'Komodo context added to the chat composer.');
  } catch (error) {
    await toast('error', `Could not reach the chat: ${describeError(error)}`);
  }
};

const renderServerDetail = (parent: HTMLElement, detail: ServerDetail): void => {
  const info = detail.server.info;
  const state = tabState.servers;
  const subtitle =
    joinParts([info?.address, info?.region], ' · ') || 'No address reported';
  heroHeader(parent, {
    kicker: 'Server',
    title: detail.server.name,
    subtitle,
    state: info?.state,
    updatedAt: state.detailLoadedAt,
    refreshing: state.detailLoading,
    onRefresh: () => void loadDetail('servers'),
    primary: [],
    secondary: [
      {
        label: 'Send to agent',
        variant: 'ghost',
        onClick: () =>
          void sendTextToAgent(
            buildAgentReport({
              kind: 'servers',
              name: detail.server.name,
              state: detail.server.info?.state,
              url: resourceUrl(status?.baseUrl, 'servers', detail.server.name),
            }),
          ),
      },
    ],
  });

  {
    const { body, head } = sectionCard(parent, 'Live resources');
    if (detail.statsError) {
      detailSlot?.add(
        mountBanner(body, { tone: 'warning', title: 'System stats unavailable', body: detail.statsError }),
      );
    } else if (!detail.stats) {
      skeleton(body, 0, 2);
      detailSlot?.add(mountSpinner(body, { label: 'Loading stats…' }));
    } else {
      const stats = detail.stats;
      const cpu = percentOf(stats.cpu_perc, 100);
      const memory = percentOf(stats.mem_used_gb, stats.mem_total_gb);
      const diskUsed = sumDisk(stats.disks, 'used_gb') ?? info?.stats?.disk_used_gb ?? null;
      const diskTotal = sumDisk(stats.disks, 'total_gb') ?? info?.stats?.disk_total_gb ?? null;
      const disk = percentOf(diskUsed, diskTotal);
      statGrid(body, [
        {
          label: 'CPU',
          value: cpu === null ? '—' : `${Math.round(cpu)}%`,
          sub: `load ${formatNumber(stats.load_average?.one, 2)} / ${formatNumber(stats.load_average?.five, 2)} / ${formatNumber(stats.load_average?.fifteen, 2)}`,
          tone: toneForPercent(cpu),
        },
        {
          label: 'Memory',
          value: memory === null ? '—' : `${Math.round(memory)}%`,
          sub: formatUsage(stats.mem_used_gb, stats.mem_total_gb),
          tone: toneForPercent(memory),
        },
        {
          label: 'Disk',
          value: disk === null ? '—' : `${Math.round(disk)}%`,
          sub: formatUsage(diskUsed, diskTotal),
          tone: toneForPercent(disk),
        },
      ]);
      detailSlot?.add(
        mountProgress(body, {
          value: cpu ?? 0,
          tone: toneForPercent(cpu),
          label: 'CPU',
        }),
      );
      detailSlot?.add(
        mountProgress(body, {
          value: memory ?? 0,
          tone: toneForPercent(memory),
          label: `Memory ${formatUsage(stats.mem_used_gb, stats.mem_total_gb)}`,
        }),
      );
      detailSlot?.add(
        mountProgress(body, {
          value: disk ?? 0,
          tone: toneForPercent(disk),
          label: `Disk ${formatUsage(diskUsed, diskTotal)}`,
        }),
      );
      if (Array.isArray(stats.disks) && stats.disks.length > 0) {
        kvList(
          body,
          stats.disks.map((diskRow) => ({
            key: diskRow.mount || '?',
            value: `${formatUsage(diskRow.used_gb, diskRow.total_gb)} · ${diskRow.file_system || 'unknown fs'}`,
            mono: true,
          })),
        );
      }
      void head;
    }
  }

  {
    const { body, head } = sectionCard(parent, 'Trends', 'Bucket size for the historical samples Komodo keeps.');
    const granRow = element('div', 'komodo-inline-select');
    body.append(granRow);
    detailSlot?.add(
      mountSelect(granRow, {
        value: detail.granularity,
        options: HISTORY_GRANULARITIES.map((entry) => ({ id: entry.id, label: entry.label })),
        onChange: (id) => {
          const currentState = tabState.servers;
          const current = currentState.detail;
          if (current?.tab !== 'servers') return;
          current.granularity = id as Timelength;
          current.history = null;
          current.historyError = null;
          paintDetail();
          void loadDetail('servers');
        },
      }),
    );
    void head;

    if (detail.historyError) {
      detailSlot?.add(
        mountBanner(body, {
          tone: 'warning',
          title: 'History unavailable',
          body: detail.historyError,
        }),
      );
    } else if (!detail.history) {
      skeleton(body, 0, 2);
      detailSlot?.add(mountSpinner(body, { label: 'Loading history…' }));
    } else {
      const cpu = sparklineSeries(detail.history, (sample) => sample.cpu_perc);
      const memory = sparklineSeries(detail.history, (sample) => percentOf(sample.mem_used_gb, sample.mem_total_gb));
      const disk = sparklineSeries(detail.history, (sample) => percentOf(sample.disk_used_gb, sample.disk_total_gb));
      if (cpu.length === 0) {
        body.append(element('p', 'komodo-muted', 'Komodo has no historical samples for this server yet.'));
      } else {
        const charts = element('div', 'komodo-trends');
        body.append(charts);
        renderSparkline(charts, 'CPU', cpu);
        renderSparkline(charts, 'Memory', memory);
        renderSparkline(charts, 'Disk', disk);
      }
    }
  }

  {
    const summary = summarizeContainers(detail.containers);
    const { body } = sectionCard(
      parent,
      `Containers (${summary.total})`,
      `${summary.running} running · ${summary.stopped} stopped · ${summary.unhealthy} unhealthy`,
    );
    if (detail.containersError) {
      body.append(element('p', 'komodo-muted', `Server container list unavailable: ${detail.containersError}`));
    } else if (!detail.containers) {
      skeleton(body, 3);
      detailSlot?.add(mountSpinner(body, { label: 'Loading containers…' }));
    } else if (detail.containers.length === 0) {
      body.append(element('p', 'komodo-muted', 'No containers on this server.'));
    } else {
      const sorted = sortByHealth(
        detail.containers,
        (container) => container.state,
        (container) => container.name || container.id,
      );
      const list = element('div', 'komodo-pill-list');
      body.append(list);
      for (const container of sorted.slice(0, 60)) {
        const tone = badgeToneForState(container.state);
        const row = element('div', 'komodo-container-row');
        const dot = element('span', 'komodo-dot');
        if (tone !== 'neutral') dot.dataset.tone = tone;
        row.append(dot);
        const main = element('div', 'komodo-item-main');
        main.append(element('div', 'komodo-container-name', container.name || container.id || 'container'));
        if (container.image) main.append(element('div', 'komodo-container-sub', container.image));
        row.append(main);
        detailSlot?.add(mountBadge(row, { label: container.state || 'unknown', tone }));
        list.append(row);
      }
      if (sorted.length > 60) {
        body.append(element('p', 'komodo-muted', `Showing 60 of ${sorted.length} containers.`));
      }
    }
  }
};

const renderDeploymentRow = (parent: HTMLElement, deployment: DeploymentListItem): void => {
  const row = element('div', 'komodo-item-row');
  const main = element('div', 'komodo-item-main');
  main.append(element('div', 'komodo-item-title', deployment.info?.custom_name || deployment.name));
  const sub = joinParts([deployment.info?.server_name, deployment.info?.image]);
  if (sub) main.append(element('div', 'komodo-muted', sub));
  row.append(main);
  detailSlot?.add(
    mountBadge(row, {
      label: deployment.info?.state || 'unknown',
      tone: badgeToneForState(deployment.info?.state),
    }),
  );
  detailSlot?.add(
    mountButton(row, {
      label: 'Attach',
      variant: 'ghost',
      size: 'xs',
      onClick: () =>
        void attachResource(
          'deployments',
          deployment.id,
          deployment.name,
          deployment.info?.custom_name || deployment.name,
        ),
    }),
  );
  parent.append(row);
};

const pollTone = (poll: PollState): BannerTone => {
  if (poll.error) return 'error';
  if (poll.status === 'Complete') return poll.success ? 'success' : 'error';
  if (poll.status === 'Timed out') return 'warning';
  return 'info';
};

const pollProps = (poll: PollState): BannerProps => {
  const props: BannerProps = {
    tone: pollTone(poll),
    title: poll.status + (poll.id ? ` · update ${poll.id}` : ''),
    body:
      poll.error ??
      (poll.status === 'Complete'
        ? poll.success
          ? 'Update finished successfully.'
          : 'Update finished with errors. Check the logs below.'
        : 'Waiting for Komodo to finish…'),
  };
  if (poll.status === 'Timed out') {
    props.action = { label: 'Refresh', onClick: () => void refreshCurrentTab() };
  }
  return props;
};

const renderPollStatus = (
  parent: HTMLElement,
  state: TabState,
  name: string,
  kind: KomodoResourceKind,
): void => {
  const poll = state.poll;
  if (!poll) return;
  const live = poll.status !== 'Complete' && poll.status !== 'Timed out' && !poll.error;
  const holder = element('div');
  parent.append(holder);
  if (live) {
    const pulse = element('div', 'komodo-poll-live');
    pulse.append(element('span', 'komodo-pulse'));
    holder.append(pulse);
    detailSlot?.add(mountBanner(pulse, pollProps(poll)));
  } else {
    detailSlot?.add(mountBanner(holder, pollProps(poll)));
  }

  if (poll.status === 'Complete' && poll.success === false) {
    const row = buttonRow(parent);
    detailSlot?.add(
      mountButton(row, {
        label: 'Send failure to agent',
        variant: 'ghost',
        size: 'xs',
        onClick: () =>
          void sendTextToAgent(
            buildAgentReport({
              kind,
              name,
              url: resourceUrl(status?.baseUrl, kind, name),
              updateId: poll.id,
              operation: poll.update?.operation ?? null,
              success: false,
              logText: updateLogText(poll.update ?? null),
            }),
          ),
      }),
    );
  }
};

const renderStackDetail = (parent: HTMLElement, detail: StackDetail, state: TabState): void => {
  const info = detail.info;
  const subtitle =
    joinParts([
      info?.server_name,
      info?.repo ? `${info.repo}${info.branch ? ` · ${info.branch}` : ''}` : null,
      info?.status,
    ]) || 'Stack';
  const safeActions = STACK_ACTIONS.filter((action) => action.rpc !== 'DestroyStack');
  const dangerActions = STACK_ACTIONS.filter((action) => action.rpc === 'DestroyStack');
  heroHeader(parent, {
    kicker: 'Stack',
    title: detail.stack.name,
    subtitle,
    state: info?.state,
    updatedAt: state.detailLoadedAt,
    refreshing: state.detailLoading,
    onRefresh: () => void loadDetail('stacks'),
    primary: [
      ...safeActions.map((action) => ({
        label: action.label,
        variant: action.variant ?? ('secondary' as ButtonVariant),
        disabled: state.actionBusy,
        onClick: () => void runAction('stacks', action, detail.id, detail.stack.name),
      })),
      {
        label: 'Attach',
        variant: 'outline' as ButtonVariant,
        onClick: () => void attachResource('stacks', detail.id, detail.stack.name),
      },
    ],
    secondary: [
      ...dangerActions.map((action) => ({
        label: action.label,
        variant: action.variant ?? ('destructive' as ButtonVariant),
        disabled: state.actionBusy,
        onClick: () => void runAction('stacks', action, detail.id, detail.stack.name),
      })),
      pinHeroAction('stacks', detail.id, detail.stack.name),
      {
        label: 'Send to agent',
        variant: 'ghost' as ButtonVariant,
        onClick: () =>
          void sendTextToAgent(
            buildAgentReport({
              kind: 'stacks',
              name: detail.stack.name,
              state: info?.state,
              url: resourceUrl(status?.baseUrl, 'stacks', detail.stack.name),
              logText: detail.log,
            }),
          ),
      },
    ],
  });

  if (info) {
    statGrid(parent, [
      { label: 'Server', value: info.server_name || '—' },
      { label: 'Repo', value: info.repo || '—', sub: info.branch || undefined },
      { label: 'Status', value: info.status || info.state || '—', tone: badgeToneForState(info.state) },
    ]);
  }

  if (state.poll) renderPollStatus(parent, state, detail.stack.name, 'stacks');

  {
    const { body } = sectionCard(parent, `Deployments (${detail.deployments.length})`);
    if (detail.deploymentsError) {
      body.append(element('p', 'komodo-muted', `Deployments unavailable: ${detail.deploymentsError}`));
    } else if (detail.deployments.length === 0) {
      body.append(
        element('p', 'komodo-muted', 'No deployment in the first 100 matched this stack name.'),
      );
    } else {
      for (const deployment of detail.deployments) renderDeploymentRow(body, deployment);
    }
  }

  const logService = stackLogService(state, info);
  const logServices = info?.swarm_id
    ? (info.services ?? [])
        .map((service) => ({ id: service.service, label: service.service }))
        .filter((service) => typeof service.id === 'string' && service.id.length > 0)
    : [];

  renderLogs(parent, {
    title: logService
      ? `Logs · ${logService} (last ${state.logTail} lines)`
      : `Logs (last ${state.logTail} lines)`,
    text: detail.log,
    error: detail.logError,
    truncated: detail.logTruncated,
    state,
    services: logServices,
    service: logService,
    onServiceChange: (service) => {
      state.logService = service;
      paintDetail();
      void loadDetail('stacks');
    },
    onTailChange: (tail) => {
      state.logTail = tail;
      paintDetail();
      void loadDetail('stacks');
    },
    onSendToAgent: () =>
      void sendTextToAgent(
        buildAgentReport({
          kind: 'stacks',
          name: detail.stack.name,
          state: info?.state,
          url: resourceUrl(status?.baseUrl, 'stacks', detail.stack.name),
          logText: detail.log,
        }),
      ),
  });
};

const renderRecentRuns = (
  parent: HTMLElement,
  updates: UpdateListItem[],
  error: string | null,
  state: TabState,
  tab: TabId,
  name: string,
  kind: KomodoResourceKind,
): void => {
  sectionTitle(parent, 'Recent runs');
  if (error) {
    footnote(parent, `Update history unavailable: ${error}`);
  } else if (updates.length === 0) {
    footnote(parent, 'No runs recorded yet.');
  } else {
    const box = element('div', 'komodo-runs');
    parent.append(box);
    detailSlot?.add(
      mountList(box, {
        ariaLabel: 'Recent runs',
        items: updates.map((update) => ({
          id: update.id,
          title: update.operation || 'Update',
          subtitle: joinParts([formatTimestamp(update.start_ts), typeof update.success === 'boolean' ? (update.success ? 'succeeded' : 'failed') : null]) || 'Update',
          leading: DOT,
          badge: { label: update.status, tone: updateTone(update) },
        })),
        selectedId: state.updateView?.id ?? null,
        onSelect: (id) => void loadUpdate(tab, id),
      }),
    );
  }

  const opened = state.updateView;
  if (!opened) return;
  if (opened.loading) {
    skeleton(parent, 0, 1);
    detailSlot?.add(mountSpinner(parent, { label: 'Loading update…' }));
    return;
  }
  if (opened.error) {
    detailSlot?.add(
      mountBanner(parent, {
        tone: 'error',
        title: 'Could not load update',
        body: opened.error,
        action: { label: 'Retry', onClick: () => void loadUpdate(tab, opened.id) },
      }),
    );
    return;
  }
  const update = opened.update;
  if (!update) return;

  {
    const { body } = sectionCard(parent, `Update ${opened.id.slice(0, 8)}`);
    kvList(body, [
      { key: 'Operation', value: update.operation || 'Update' },
      { key: 'Status', value: joinParts([update.status, typeof update.success === 'boolean' ? (update.success ? 'success' : 'failed') : null]) },
      { key: 'Started', value: formatTimestamp(update.start_ts) },
    ]);
  }
  renderLogs(parent, {
    title: 'Update logs',
    text: updateLogText(update),
    truncated: opened.truncated === true,
  });

  if (update.success === false) {
    const row = buttonRow(parent);
    detailSlot?.add(
      mountButton(row, {
        label: 'Send failure to agent',
        variant: 'ghost',
        size: 'xs',
        onClick: () =>
          void sendTextToAgent(
            buildAgentReport({
              kind,
              name,
              url: resourceUrl(status?.baseUrl, kind, name),
              updateId: opened.id,
              operation: update.operation ?? null,
              success: false,
              logText: updateLogText(update),
            }),
          ),
      }),
    );
  }
};

const renderBuildDetail = (parent: HTMLElement, detail: BuildDetail, state: TabState): void => {
  const info = detail.info;
  const subtitle =
    joinParts([
      info?.version ? `v${formatVersion(info.version)}` : null,
      info?.repo ? `${info.repo}${info.branch ? ` · ${info.branch}` : ''}` : null,
      info?.last_built_at ? `last built ${formatTimestamp(info.last_built_at)}` : null,
    ]) || 'Build';
  heroHeader(parent, {
    kicker: 'Build',
    title: detail.build.name,
    subtitle,
    state: info?.state,
    updatedAt: state.detailLoadedAt,
    refreshing: state.detailLoading,
    onRefresh: () => void loadDetail('builds'),
    primary: [
      {
        label: RUN_BUILD.label,
        variant: 'default',
        disabled: state.actionBusy,
        onClick: () => void runAction('builds', RUN_BUILD, detail.id, detail.build.name),
      },
      {
        label: 'Attach',
        variant: 'outline',
        onClick: () => void attachResource('builds', detail.id, detail.build.name),
      },
    ],
    secondary: [
      pinHeroAction('builds', detail.id, detail.build.name),
      {
        label: 'Send to agent',
        variant: 'ghost',
        onClick: () =>
          void sendTextToAgent(
            buildAgentReport({
              kind: 'builds',
              name: detail.build.name,
              state: info?.state,
              url: resourceUrl(status?.baseUrl, 'builds', detail.build.name),
            }),
          ),
      },
    ],
  });

  statGrid(parent, [
    { label: 'Version', value: info?.version ? `v${formatVersion(info.version)}` : '—' },
    { label: 'Branch', value: info?.branch || '—' },
    { label: 'Last built', value: info?.last_built_at ? formatTimestamp(info.last_built_at) : 'never' },
  ]);

  if (state.poll) renderPollStatus(parent, state, detail.build.name, 'builds');

  {
    const { body } = sectionCard(
      parent,
      'Activity',
      detail.monthly
        ? `${detail.monthly.total_count} builds · ${formatNumber(detail.monthly.total_time * 60, 0)} min total`
        : undefined,
    );
    if (detail.monthlyError) {
      body.append(element('p', 'komodo-muted', `Build activity unavailable: ${detail.monthlyError}`));
    } else if (!detail.monthly) {
      skeleton(body, 0, 1);
      detailSlot?.add(mountSpinner(body, { label: 'Loading build activity…' }));
    } else {
      renderDailyBars(body, detail.monthly.days);
    }
  }

  renderRecentRuns(parent, detail.updates, detail.updatesError, state, 'builds', detail.build.name, 'builds');
};

const renderDeploymentDetail = (
  parent: HTMLElement,
  detail: DeploymentDetail,
  state: TabState,
): void => {
  const info = detail.info;
  const name = info?.custom_name || detail.deployment.name;
  const subtitle =
    joinParts([info?.server_name, info?.image, info?.status]) || 'Deployment';
  const safeActions = DEPLOYMENT_ACTIONS.filter((action) => action.rpc !== 'DestroyDeployment');
  const dangerActions = DEPLOYMENT_ACTIONS.filter((action) => action.rpc === 'DestroyDeployment');
  heroHeader(parent, {
    kicker: 'Deployment',
    title: name,
    subtitle,
    state: info?.state,
    updatedAt: state.detailLoadedAt,
    refreshing: state.detailLoading,
    onRefresh: () => void loadDetail('deployments'),
    primary: [
      ...safeActions.map((action) => ({
        label: action.label,
        variant: action.variant ?? ('secondary' as ButtonVariant),
        disabled: state.actionBusy,
        onClick: () => void runAction('deployments', action, detail.id, detail.deployment.name),
      })),
      {
        label: 'Attach',
        variant: 'outline' as ButtonVariant,
        onClick: () => void attachResource('deployments', detail.id, detail.deployment.name, name),
      },
    ],
    secondary: [
      ...dangerActions.map((action) => ({
        label: action.label,
        variant: action.variant ?? ('destructive' as ButtonVariant),
        disabled: state.actionBusy,
        onClick: () => void runAction('deployments', action, detail.id, detail.deployment.name),
      })),
      pinHeroAction('deployments', detail.id, detail.deployment.name),
      {
        label: 'Send to agent',
        variant: 'ghost' as ButtonVariant,
        onClick: () =>
          void sendTextToAgent(
            buildAgentReport({
              kind: 'deployments',
              name,
              state: info?.state,
              url: resourceUrl(status?.baseUrl, 'deployments', detail.deployment.name),
              logText: detail.log,
            }),
          ),
      },
    ],
  });

  if (info?.image) {
    kvList(parent, [
      { key: 'Image', value: info.image, mono: true },
      ...(info.server_name ? [{ key: 'Server', value: info.server_name }] : []),
    ]);
  }

  if (state.poll) renderPollStatus(parent, state, detail.deployment.name, 'deployments');

  {
    const { body } = sectionCard(parent, 'Container stats');
    if (detail.statsError) {
      body.append(element('p', 'komodo-muted', `Container stats unavailable: ${detail.statsError}`));
    } else if (!detail.stats) {
      skeleton(body, 0, 2);
      detailSlot?.add(mountSpinner(body, { label: 'Loading container stats…' }));
    } else {
      const stats = detail.stats;
      const cpu = parsePercentText(stats.cpu_perc);
      const mem = parsePercentText(stats.mem_perc);
      statGrid(body, [
        { label: 'CPU', value: stats.cpu_perc || '—', tone: toneForPercent(cpu) },
        { label: 'Memory', value: stats.mem_usage || stats.mem_perc || '—', tone: toneForPercent(mem) },
        ...(stats.pids ? [{ label: 'PIDs', value: stats.pids }] : []),
      ]);
      detailSlot?.add(
        mountProgress(body, {
          value: cpu ?? 0,
          tone: toneForPercent(cpu),
          label: `CPU ${stats.cpu_perc || '—'}`,
        }),
      );
      detailSlot?.add(
        mountProgress(body, {
          value: mem ?? 0,
          tone: toneForPercent(mem),
          label: `Memory ${stats.mem_usage || stats.mem_perc || '—'}`,
        }),
      );
      body.append(
        element(
          'p',
          'komodo-muted',
          joinParts([
            stats.net_io ? `Net ${stats.net_io}` : null,
            stats.block_io ? `Block ${stats.block_io}` : null,
            stats.pids ? `PIDs ${stats.pids}` : null,
          ]) || 'No further container stats reported.',
        ),
      );
    }
  }

  renderLogs(parent, {
    title: `Logs (last ${state.logTail} lines)`,
    text: detail.log,
    error: detail.logError,
    truncated: detail.logTruncated,
    state,
    onTailChange: (tail) => {
      state.logTail = tail;
      paintDetail();
      void loadDetail('deployments');
    },
    onSendToAgent: () =>
      void sendTextToAgent(
        buildAgentReport({
          kind: 'deployments',
          name,
          state: info?.state,
          url: resourceUrl(status?.baseUrl, 'deployments', detail.deployment.name),
          logText: detail.log,
        }),
      ),
  });

  renderRecentRuns(
    parent,
    detail.updates,
    detail.updatesError,
    state,
    'deployments',
    name,
    'deployments',
  );
};

const renderRepoDetail = (parent: HTMLElement, detail: RepoDetail, state: TabState): void => {
  const info = detail.info;
  const subtitle =
    joinParts([
      info?.repo ? `${info.repo}${info.branch ? ` · ${info.branch}` : ''}` : null,
      info?.server_name,
    ]) || 'Repo';
  heroHeader(parent, {
    kicker: 'Repo',
    title: detail.repo.name,
    subtitle,
    state: info?.state,
    updatedAt: state.detailLoadedAt,
    refreshing: state.detailLoading,
    onRefresh: () => void loadDetail('repos'),
    primary: [
      ...REPO_ACTIONS.map((action) => ({
        label: action.label,
        variant: 'secondary' as ButtonVariant,
        disabled: state.actionBusy,
        onClick: () => void runAction('repos', action, detail.id, detail.repo.name),
      })),
      {
        label: 'Attach',
        variant: 'outline' as ButtonVariant,
        onClick: () => void attachResource('repos', detail.id, detail.repo.name),
      },
    ],
    secondary: [
      pinHeroAction('repos', detail.id, detail.repo.name),
      {
        label: 'Send to agent',
        variant: 'ghost' as ButtonVariant,
        onClick: () =>
          void sendTextToAgent(
            buildAgentReport({
              kind: 'repos',
              name: detail.repo.name,
              state: info?.state,
              url: resourceUrl(status?.baseUrl, 'repos', detail.repo.name),
            }),
          ),
      },
    ],
  });

  if (state.poll) renderPollStatus(parent, state, detail.repo.name, 'repos');

  {
    const { body } = sectionCard(parent, 'Working copy');
    kvList(body, [
      { key: 'Provider', value: info?.git_provider || '—' },
      ...(info?.repo_link ? [{ key: 'Remote', value: info.repo_link, mono: true as const }] : []),
      {
        key: 'Cloned',
        value: info?.cloned_hash
          ? `${info.cloned_hash.slice(0, 8)}${info.cloned_message ? ` — ${info.cloned_message}` : ''}`
          : 'never',
        mono: true,
      },
      { key: 'Built', value: info?.built_hash ? info.built_hash.slice(0, 8) : 'never', mono: true },
      ...(info?.latest_hash ? [{ key: 'Latest', value: info.latest_hash.slice(0, 8), mono: true as const }] : []),
      ...(info?.last_pulled_at ? [{ key: 'Pulled', value: formatTimestamp(info.last_pulled_at) }] : []),
      ...(info?.last_built_at ? [{ key: 'Last built', value: formatTimestamp(info.last_built_at) }] : []),
    ]);
  }

  renderRecentRuns(parent, detail.updates, detail.updatesError, state, 'repos', detail.repo.name, 'repos');
};

const renderProcedureDetail = (
  parent: HTMLElement,
  detail: ProcedureDetail,
  state: TabState,
): void => {
  const info = detail.info;
  const subtitle =
    joinParts([
      info?.last_run_at ? `Last run ${formatTimestamp(info.last_run_at)}` : null,
      info?.next_scheduled_run ? `Next ${formatTimestamp(info.next_scheduled_run)}` : null,
      typeof info?.stages === 'number' ? `${info.stages} stages` : null,
      info?.schedule_error ? `Schedule error: ${info.schedule_error}` : null,
    ]) || 'Procedure';
  heroHeader(parent, {
    kicker: 'Procedure',
    title: detail.procedure.name,
    subtitle,
    state: info?.state,
    updatedAt: state.detailLoadedAt,
    refreshing: state.detailLoading,
    onRefresh: () => void loadDetail('procedures'),
    primary: [
      {
        label: RUN_PROCEDURE.label,
        variant: 'default',
        disabled: state.actionBusy,
        onClick: () =>
          void runAction('procedures', RUN_PROCEDURE, detail.id, detail.procedure.name),
      },
      {
        label: 'Attach',
        variant: 'outline',
        onClick: () => void attachResource('procedures', detail.id, detail.procedure.name),
      },
    ],
    secondary: [
      {
        label: 'Send to agent',
        variant: 'ghost',
        onClick: () =>
          void sendTextToAgent(
            buildAgentReport({
              kind: 'procedures',
              name: detail.procedure.name,
              state: info?.state,
              url: resourceUrl(status?.baseUrl, 'procedures', detail.procedure.name),
            }),
          ),
      },
    ],
  });

  statGrid(parent, [
    { label: 'Last run', value: info?.last_run_at ? formatTimestamp(info.last_run_at) : 'never' },
    { label: 'Next run', value: info?.next_scheduled_run ? formatTimestamp(info.next_scheduled_run) : '—' },
    ...(typeof info?.stages === 'number' ? [{ label: 'Stages', value: String(info.stages) }] : []),
  ]);
  if (info?.schedule_error) {
    detailSlot?.add(
      mountBanner(parent, { tone: 'warning', title: 'Schedule error', body: info.schedule_error }),
    );
  }

  if (state.poll) renderPollStatus(parent, state, detail.procedure.name, 'procedures');
  renderRecentRuns(
    parent,
    detail.updates,
    detail.updatesError,
    state,
    'procedures',
    detail.procedure.name,
    'procedures',
  );
};

const renderActionDetail = (parent: HTMLElement, detail: ActionDetail, state: TabState): void => {
  const info = detail.info;
  const subtitle =
    joinParts([
      info?.last_run_at ? `Last run ${formatTimestamp(info.last_run_at)}` : null,
      info?.next_scheduled_run ? `Next ${formatTimestamp(info.next_scheduled_run)}` : null,
      info?.schedule_error ? `Schedule error: ${info.schedule_error}` : null,
    ]) || 'Action';
  heroHeader(parent, {
    kicker: 'Action',
    title: detail.action.name,
    subtitle,
    state: info?.state,
    updatedAt: state.detailLoadedAt,
    refreshing: state.detailLoading,
    onRefresh: () => void loadDetail('actions'),
    primary: [
      {
        label: RUN_ACTION.label,
        variant: 'default',
        disabled: state.actionBusy,
        onClick: () => void runAction('actions', RUN_ACTION, detail.id, detail.action.name),
      },
      {
        label: 'Attach',
        variant: 'outline',
        onClick: () => void attachResource('actions', detail.id, detail.action.name),
      },
    ],
    secondary: [
      {
        label: 'Send to agent',
        variant: 'ghost',
        onClick: () =>
          void sendTextToAgent(
            buildAgentReport({
              kind: 'actions',
              name: detail.action.name,
              state: info?.state,
              url: resourceUrl(status?.baseUrl, 'actions', detail.action.name),
            }),
          ),
      },
    ],
  });

  statGrid(parent, [
    { label: 'Last run', value: info?.last_run_at ? formatTimestamp(info.last_run_at) : 'never' },
    { label: 'Next run', value: info?.next_scheduled_run ? formatTimestamp(info.next_scheduled_run) : '—' },
  ]);
  if (info?.schedule_error) {
    detailSlot?.add(
      mountBanner(parent, { tone: 'warning', title: 'Schedule error', body: info.schedule_error }),
    );
  }

  if (state.poll) renderPollStatus(parent, state, detail.action.name, 'actions');
  renderRecentRuns(parent, detail.updates, detail.updatesError, state, 'actions', detail.action.name, 'actions');
};

// ---- Data loading ---------------------------------------------------------

const settledValue = <T>(result: PromiseSettledResult<T>): T | null =>
  result.status === 'fulfilled' ? result.value : null;

const settledError = (result: PromiseSettledResult<unknown>): string | null =>
  result.status === 'rejected' ? describeError(result.reason) : null;

const findItem = (state: TabState, id: string): unknown | null => {
  if (!state.items) return null;
  return state.items.find((item) => isRecord(item) && item.id === id) ?? null;
};

/**
 * The list-item info for a selected resource. Komodo's `Get*` RPCs carry a
 * different `info` shape (or none at all), so details render state from here.
 */
const listInfoOf = <T>(state: TabState, id: string): T | null => {
  const item = findItem(state, id) as { info?: T } | null;
  return item?.info ?? null;
};

/**
 * The service a Swarm stack's log call must name. Core rejects an empty
 * `services` list for Swarm mode; Server mode uses the whole stack.
 */
const stackLogService = (state: TabState, info: StackListItemInfo | null): string | null => {
  if (!info?.swarm_id) return null;
  const names = Array.isArray(info.services)
    ? info.services
        .map((service) => service?.service)
        .filter((name): name is string => typeof name === 'string' && name.length > 0)
    : [];
  if (names.length === 0) return null;
  const selected = state.logService;
  return selected && names.includes(selected) ? selected : names[0] ?? null;
};

const loadList = async (tab: TabId, options: { force?: boolean; more?: boolean } = {}): Promise<void> => {
  const state = tabState[tab];
  if (state.loading || state.loadingMore) return;
  if (state.items !== null && !options.force && !options.more) return;

  const token = ++listToken[tab];
  const page = options.more ? state.page + 1 : 0;
  if (options.more) state.loadingMore = true;
  else state.loading = true;
  state.error = null;
  if (tab === activeTab) paintList();

  try {
    const { data, truncated } = await service.read<unknown>(LIST_RPC[tab], {
      limit: LIST_PAGE_SIZE,
      page,
    });
    if (token !== listToken[tab]) return;
    if (truncated && !Array.isArray(data)) {
      state.error = 'The Komodo response was too large for the extension transport. Try again.';
      return;
    }
    const rows = Array.isArray(data) ? data : [];
    const existing = (state.items ?? []) as Array<{ id?: string }>;
    if (options.more) {
      // Page N: append, keeping the copy already on screen.
      state.items = mergeById(existing, rows as Array<{ id?: string }>);
      state.page = page;
    } else if (options.force === true && state.page > 0) {
      // Page 0 refresh with later pages on screen: fresh rows win, the rest of
      // the loaded pages stay so the selection and scroll position survive.
      const fresh = new Set(
        rows.map((row) => (isRecord(row) && typeof row.id === 'string' ? row.id : '')),
      );
      state.items = [
        ...rows,
        ...existing.filter((row) => typeof row.id !== 'string' || !fresh.has(row.id)),
      ];
    } else {
      state.items = rows;
      state.page = 0;
    }
    state.hasMore = rows.length >= LIST_PAGE_SIZE;
  } catch (error) {
    if (token !== listToken[tab]) return;
    state.error = describeError(error);
  } finally {
    if (token === listToken[tab]) {
      state.loading = false;
      state.loadingMore = false;
    }
    // List-only repaint: the detail keeps its loaded snapshot until the user
    // presses its Refresh button (or an action finishes).
    if (tab === activeTab) paintList();
  }
};

const fetchServerDetail = async (state: TabState, id: string): Promise<ServerDetail> => {
  const server = findItem(state, id) as ServerListItem | null;
  if (!server) {
    throw new PanelError('not-found', 'That server is no longer in the list. Refresh and try again.');
  }
  const previous = state.detail?.tab === 'servers' ? state.detail : null;
  const granularity: Timelength = previous?.granularity ?? '1-hr';

  const [statsResult, historyResult, containersResult] = await Promise.allSettled([
    service.read<SystemStats>('GetSystemStats', { server: id }),
    service.read<HistoricalServerStats>('GetHistoricalServerStats', { server: id, granularity }),
    service.read<ContainerListItem[]>('ListContainers', { server: id }),
  ]);

  const stats = settledValue(statsResult);
  const history = settledValue(historyResult);
  const containers = settledValue(containersResult);
  const containersError =
    settledError(containersResult) ??
    (containers?.truncated === true && !Array.isArray(containers.data)
      ? 'Komodo returned more containers than the service can forward.'
      : null);

  return {
    tab: 'servers',
    server,
    stats: stats?.data ?? null,
    statsError: settledError(statsResult),
    containers: Array.isArray(containers?.data) ? containers.data : null,
    containersError,
    history: history?.data ?? null,
    historyError: settledError(historyResult),
    granularity,
  };
};

const filterUpdates = (
  data: ListUpdatesResponse | null | undefined,
  type: string | null,
  id: string,
): UpdateListItem[] => {
  if (!type) return [];
  const updates = Array.isArray(data?.updates) ? data.updates : [];
  return updates.filter((update) => update?.target?.type === type && update.target?.id === id);
};

/**
 * Recent runs for one target. `ListUpdates` is fleet-wide and capped at 100 per
 * page, so ask Core to filter on the target instead of sifting page 0. Older
 * Core builds reject the raw query; the unfiltered page is the fallback.
 */
const readUpdates = async (type: string, id: string) => {
  try {
    return await service.read<ListUpdatesResponse>('ListUpdates', {
      query: { 'target.type': type, 'target.id': id },
      page: 0,
    });
  } catch {
    return service.read<ListUpdatesResponse>('ListUpdates', { page: 0 });
  }
};

const fetchStackDetail = async (id: string, state: TabState): Promise<StackDetail> => {
  const info = listInfoOf<StackListItemInfo>(state, id);
  const logService = stackLogService(state, info);
  const [stackResult, logResult, deploymentsResult] = await Promise.allSettled([
    service.read<Stack>('GetStack', { stack: id }),
    // Core requires `services`; Swarm mode requires exactly one, Server mode
    // accepts an empty list (= every service).
    service.read<unknown>('GetStackLog', {
      stack: id,
      services: logService ? [logService] : [],
      tail: state.logTail,
    }),
    service.read<DeploymentListItem[]>('ListDeployments', { limit: LIST_PAGE_SIZE }),
  ]);

  if (stackResult.status === 'rejected') throw stackResult.reason;
  const stack = stackResult.value.data;
  if (!stack) throw new PanelError('not-found', 'Komodo returned no data for that stack.');

  const logResultValue = settledValue(logResult);
  const deploymentsValue = settledValue(deploymentsResult);
  const allDeployments = Array.isArray(deploymentsValue?.data) ? deploymentsValue.data : [];

  return {
    tab: 'stacks',
    id,
    stack,
    info: listInfoOf<StackListItemInfo>(state, id),
    log: logResponseText(logResultValue?.data),
    logError: settledError(logResult),
    logTruncated: logResultValue?.truncated === true,
    // Heuristic: Komodo deployments carry no stack id, so match the generated
    // `<stack>-<service>` name (see matchDeploymentToStack). Best effort only.
    deployments: allDeployments.filter((deployment) => matchDeploymentToStack(deployment, stack.name)),
    deploymentsError: settledError(deploymentsResult),
  };
};

const fetchDeploymentDetail = async (id: string, state: TabState): Promise<DeploymentDetail> => {
  const [deploymentResult, statsResult, logResult, updatesResult] = await Promise.allSettled([
    service.read<Deployment>('GetDeployment', { deployment: id }),
    service.read<ContainerStats>('GetDeploymentStats', { deployment: id }),
    service.read<unknown>('GetDeploymentLog', { deployment: id, tail: state.logTail }),
    readUpdates('Deployment', id),
  ]);
  if (deploymentResult.status === 'rejected') throw deploymentResult.reason;
  const deployment = deploymentResult.value.data;
  if (!deployment) throw new PanelError('not-found', 'Komodo returned no data for that deployment.');

  const stats = settledValue(statsResult);
  const logValue = settledValue(logResult);
  const updatesValue = settledValue(updatesResult);

  return {
    tab: 'deployments',
    id,
    deployment,
    info: listInfoOf<DeploymentListItemInfo>(state, id),
    stats: stats?.data ?? null,
    statsError: settledError(statsResult),
    log: logResponseText(logValue?.data),
    logError: settledError(logResult),
    logTruncated: logValue?.truncated === true,
    updates: filterUpdates(updatesValue?.data, 'Deployment', id),
    updatesError: settledError(updatesResult),
  };
};

const fetchBuildDetail = async (id: string, state: TabState): Promise<BuildDetail> => {
  const [buildResult, updatesResult, monthlyResult] = await Promise.allSettled([
    service.read<Build>('GetBuild', { build: id }),
    readUpdates('Build', id),
    service.read<BuildMonthlyStats>('GetBuildMonthlyStats', { page: 0 }),
  ]);
  if (buildResult.status === 'rejected') throw buildResult.reason;
  const build = buildResult.value.data;
  if (!build) throw new PanelError('not-found', 'Komodo returned no data for that build.');
  const updatesValue = settledValue(updatesResult);
  const monthly = settledValue(monthlyResult);

  return {
    tab: 'builds',
    id,
    build,
    info: listInfoOf<BuildListItemInfo>(state, id),
    updates: filterUpdates(updatesValue?.data, 'Build', id),
    updatesError: settledError(updatesResult),
    monthly: monthly?.data ?? null,
    monthlyError: settledError(monthlyResult),
  };
};

const fetchRepoDetail = async (id: string, state: TabState): Promise<RepoDetail> => {
  const [repoResult, updatesResult] = await Promise.allSettled([
    service.read<Repo>('GetRepo', { repo: id }),
    readUpdates('Repo', id),
  ]);
  if (repoResult.status === 'rejected') throw repoResult.reason;
  const repo = repoResult.value.data;
  if (!repo) throw new PanelError('not-found', 'Komodo returned no data for that repo.');
  const updatesValue = settledValue(updatesResult);

  return {
    tab: 'repos',
    id,
    repo,
    info: listInfoOf<RepoListItemInfo>(state, id),
    updates: filterUpdates(updatesValue?.data, 'Repo', id),
    updatesError: settledError(updatesResult),
  };
};

const fetchProcedureDetail = async (id: string, state: TabState): Promise<ProcedureDetail> => {
  const [procedureResult, updatesResult] = await Promise.allSettled([
    service.read<Procedure>('GetProcedure', { procedure: id }),
    readUpdates('Procedure', id),
  ]);
  if (procedureResult.status === 'rejected') throw procedureResult.reason;
  const procedure = procedureResult.value.data;
  if (!procedure) throw new PanelError('not-found', 'Komodo returned no data for that procedure.');
  const updatesValue = settledValue(updatesResult);

  return {
    tab: 'procedures',
    id,
    procedure,
    info: listInfoOf<ProcedureListItemInfo>(state, id),
    updates: filterUpdates(updatesValue?.data, 'Procedure', id),
    updatesError: settledError(updatesResult),
  };
};

const fetchActionDetail = async (id: string, state: TabState): Promise<ActionDetail> => {
  const [actionResult, updatesResult] = await Promise.allSettled([
    service.read<Action>('GetAction', { action: id }),
    readUpdates('Action', id),
  ]);
  if (actionResult.status === 'rejected') throw actionResult.reason;
  const action = actionResult.value.data;
  if (!action) throw new PanelError('not-found', 'Komodo returned no data for that action.');
  const updatesValue = settledValue(updatesResult);

  return {
    tab: 'actions',
    id,
    action,
    info: listInfoOf<ActionListItemInfo>(state, id),
    updates: filterUpdates(updatesValue?.data, 'Action', id),
    updatesError: settledError(updatesResult),
  };
};

const fetchDetail = async (tab: TabId, state: TabState, id: string): Promise<DetailData> => {
  switch (tab) {
    case 'servers':
      return fetchServerDetail(state, id);
    case 'stacks':
      return fetchStackDetail(id, state);
    case 'deployments':
      return fetchDeploymentDetail(id, state);
    case 'builds':
      return fetchBuildDetail(id, state);
    case 'repos':
      return fetchRepoDetail(id, state);
    case 'procedures':
      return fetchProcedureDetail(id, state);
    case 'actions':
      return fetchActionDetail(id, state);
  }
};

const loadDetail = async (tab: TabId): Promise<void> => {
  const state = tabState[tab];
  const id = state.selectedId;
  if (!id) return;

  const token = ++detailToken[tab];
  state.detailLoading = true;
  state.detailError = null;
  if (tab === activeTab) paintDetail();

  try {
    const detail = await fetchDetail(tab, state, id);
    if (token !== detailToken[tab] || state.selectedId !== id) return;
    state.detail = detail;
    state.detailLoadedAt = Date.now();
  } catch (error) {
    if (token !== detailToken[tab] || state.selectedId !== id) return;
    state.detailError = describeError(error);
  } finally {
    if (token === detailToken[tab]) state.detailLoading = false;
    if (tab === activeTab) paintDetail();
  }
};

const loadUpdate = async (tab: TabId, id: string): Promise<void> => {
  const state = tabState[tab];
  state.updateView = { id, loading: true, error: null, update: null };
  if (tab === activeTab) paintDetail();

  try {
    const { data, truncated } = await service.read<Update>('GetUpdate', { id });
    if (state.updateView?.id !== id) return;
    state.updateView = { id, loading: false, error: null, update: data ?? null, truncated };
  } catch (error) {
    if (state.updateView?.id !== id) return;
    state.updateView = { id, loading: false, error: describeError(error), update: null };
  }
  if (tab === activeTab) paintDetail();
};

const refreshCurrentTab = async (): Promise<void> => {
  const tab = activeTab;
  await loadList(tab, { force: true });
  if (tabState[tab].selectedId) await loadDetail(tab);
};

// ---- Actions and polling --------------------------------------------------

const actionParams = (tab: TabId, id: string): Record<string, unknown> => {
  switch (tab) {
    case 'stacks':
      return { stack: id };
    case 'deployments':
      return { deployment: id };
    case 'builds':
      return { build: id };
    case 'repos':
      return { repo: id };
    case 'actions':
      return { action: id };
    default:
      return { procedure: id };
  }
};

const cancelPoll = (): void => {
  pollToken += 1;
};

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    window.setTimeout(resolve, ms);
  });

const startPoll = async (tab: TabId, updateId: string, label: string): Promise<void> => {
  cancelPoll();
  const token = pollToken;
  const state = tabState[tab];
  const deadline = Date.now() + POLL_TIMEOUT_MS;
  state.poll = { id: updateId, status: 'Queued', success: null, error: null };
  if (tab === activeTab) paintDetail();

  while (Date.now() < deadline && token === pollToken) {
    await sleep(POLL_INTERVAL_MS);
    if (token !== pollToken) return;

    let update: Update | null = null;
    let truncated = false;
    try {
      const result = await service.read<Update>('GetUpdate', { id: updateId });
      update = result.data ?? null;
      truncated = result.truncated;
    } catch (error) {
      if (token !== pollToken) return;
      state.poll = {
        id: updateId,
        status: 'Failed to read update',
        success: null,
        error: describeError(error),
      };
      if (tab === activeTab) paintDetail();
      return;
    }

    if (token !== pollToken) return;
    state.poll = {
      id: updateId,
      status: update?.status ?? 'Unknown',
      success: typeof update?.success === 'boolean' ? update.success : null,
      error: null,
      truncated,
      ...(update ? { update } : {}),
    };
    if (tab === activeTab) paintDetail();

    if (update?.status === 'Complete') {
      state.updateView = { id: updateId, loading: false, error: null, update, truncated };
      await toast(
        update.success === false ? 'error' : 'success',
        `${label} ${update.success === false ? 'failed' : 'complete'}`,
      );
      await loadList(tab, { force: true });
      if (tabState[tab].selectedId) await loadDetail(tab);
      if (tab === activeTab) paintDetail();
      return;
    }
  }

  if (token === pollToken && state.poll) {
    state.poll = { ...state.poll, status: 'Timed out' };
    if (tab === activeTab) paintDetail();
  }
};

const runAction = async (
  tab: TabId,
  action: ActionSpec,
  id: string,
  name: string,
): Promise<void> => {
  const state = tabState[tab];
  if (state.actionBusy) return;

  const confirmed = await confirmAction(panelRoot ?? document.body, {
    title: action.label,
    body: `Run ${action.label} on ${name}?`,
    consequence: action.consequence,
    confirmLabel: action.label,
    destructive: action.variant === 'destructive',
    requireText: action.requireText ? name : undefined,
  });
  if (!confirmed) return;

  cancelPoll();
  state.actionBusy = true;
  state.poll = null;
  if (tab === activeTab) paintDetail();

  try {
    const { data } = await service.execute<Update>(action.rpc, actionParams(tab, id));
    const updateId = updateIdOf(data);
    if (!updateId) {
      await toast('error', `${action.label} started but Komodo returned no update id.`);
      return;
    }
    await toast('info', `${action.label} queued`);
    void startPoll(tab, updateId, action.label);
  } catch (error) {
    state.poll = { id: '', status: 'Failed', success: false, error: describeError(error) };
    await toast('error', `${action.label} failed: ${describeError(error)}`);
  } finally {
    state.actionBusy = false;
    if (tab === activeTab) paintDetail();
  }
};

// ---- Attach ---------------------------------------------------------------

const resourceStateOf = (kind: KomodoResourceKind, id: string): string | undefined => {
  const state = tabState[kind];
  const detail = state.detail;
  if (!detail) return undefined;
  switch (detail.tab) {
    case 'servers':
      return detail.server.id === id ? detail.server.info?.state : undefined;
    case 'stacks':
      return detail.id === id ? detail.info?.state : undefined;
    case 'deployments':
      return detail.id === id ? detail.info?.state : undefined;
    case 'builds':
      return detail.id === id ? detail.info?.state : undefined;
    case 'repos':
      return detail.id === id ? detail.info?.state : undefined;
    case 'procedures':
      return detail.id === id ? detail.info?.state : undefined;
    case 'actions':
      return detail.id === id ? detail.info?.state : undefined;
  }
};

const attachResource = async (
  kind: KomodoResourceKind,
  id: string,
  name: string,
  title?: string,
): Promise<void> => {
  if (!id) return;
  const display = title || name || id;
  const url = resourceUrl(status?.baseUrl, kind, name);
  try {
    await host.attach({
      providerId: PROVIDER_ID,
      id,
      title: display,
      url,
      text: buildAgentReport({
        kind,
        name,
        state: resourceStateOf(kind, id),
        url,
      }),
    });
    await toast('success', `Attached ${display}.`);
  } catch (error) {
    await toast('error', `Could not attach: ${describeError(error)}`);
  }
};

const kindFromUrl = (url: string): KomodoResourceKind | null => {
  if (!url) return null;
  try {
    const segments = new URL(url).pathname.split('/').filter(Boolean);
    const segment = segments.length >= 2 ? segments[segments.length - 2] : undefined;
    if (segment && (RESOURCE_KINDS as readonly string[]).includes(segment)) {
      return segment as KomodoResourceKind;
    }
  } catch {
    // Chips made by hand may carry a relative URL; just ignore it.
  }
  return null;
};

const reveal = (tab: TabId, id: string): void => {
  activeTab = tab;
  tabsHandle?.update({ activeId: tab });
  const state = tabState[tab];
  cancelPoll();
  state.selectedId = id;
  state.detail = null;
  state.detailError = null;
  state.detailLoadedAt = null;
  state.logQuery = '';
  state.logService = null;
  state.updateView = null;
  state.poll = null;
  repaintTab();
  void loadDetail(tab);
};

const selectFromItem = async (item: AttachIssueRequest): Promise<void> => {
  const wanted = kindFromUrl(item.url);
  const order: TabId[] = wanted
    ? [wanted, ...TABS.map((tab) => tab.id).filter((id) => id !== wanted)]
    : TABS.map((tab) => tab.id);

  for (const tab of order) {
    await loadList(tab);
    const rows = tabState[tab].items as Array<{ id: string; name: string }> | null;
    if (!rows) continue;
    const byId = rows.find((row) => row.id === item.id) ?? null;
    if (byId) {
      reveal(tab, byId.id);
      return;
    }
    const byName = resolveByName(rows, item.title);
    if (byName?.id) {
      reveal(tab, byName.id);
      return;
    }
  }
};

const enterPanel = async (item: AttachIssueRequest | null): Promise<void> => {
  showPanel();
  await loadList(activeTab, { force: true });
  const pending = item ?? initialItem;
  initialItem = null;
  if (pending) await selectFromItem(pending);
};

// ---- Auto refresh ---------------------------------------------------------

const startAutoRefresh = (): void => {
  if (autoRefresh !== undefined) return;
  autoRefresh = window.setInterval(() => {
    if (document.visibilityState !== 'visible') return;
    if (view !== 'panel') return;
    const state = tabState[activeTab];
    if (state.loading || state.detailLoading || state.actionBusy) return;
    // Lists only: the detail pane has its own Refresh and may hold a log tail.
    void loadList(activeTab, { force: true });
    void refreshPins();
  }, AUTO_REFRESH_MS);
};

const stopAutoRefresh = (): void => {
  if (autoRefresh === undefined) return;
  window.clearInterval(autoRefresh);
  autoRefresh = undefined;
};

// ---- Bootstrap ------------------------------------------------------------

const bootstrap = async (item: AttachIssueRequest | null): Promise<void> => {
  showLoadingView();
  setStatusBadge({ label: 'connecting…', tone: 'neutral' });

  let probed: ServiceStatus | null = null;
  let probeError: PanelError | null = null;
  try {
    probed = await service.status();
  } catch (error) {
    probeError = toPanelError(error);
  }
  status = probed;

  // The user may have opened the settings view while the probe was in flight.
  if (view !== 'loading') return;

  // Never dead-end: any failure falls through to the reachable setup form with
  // a cause-specific banner (see `decideBootstrap`).
  const decision = decideBootstrap({
    status: probed,
    error: probeError ? { code: probeError.code, message: probeError.message } : null,
  });

  if (decision.view === 'setup') {
    await openSetup(decision.banner);
    return;
  }

  await enterPanel(item);
};

const attachItemFromContext = (context: HostReadyContext): AttachIssueRequest | null => {
  const item = context.item;
  if (item && 'providerId' in item && item.providerId === PROVIDER_ID) return item;
  return null;
};

// ---- Host callbacks -------------------------------------------------------

host.onReady((context) => {
  applyHostReady(context, document.documentElement);
  if (mounted) return;
  mounted = true;
  initialItem = attachItemFromContext(context);
  buildShell();
  // Pins tint the list and the detail hero; resolve them in parallel with the
  // connection probe and repaint if the panel is already up.
  void loadProject(context.directory).then(() => {
    if (view === 'panel') {
      paintList();
      paintDetail();
    }
  });
  void bootstrap(initialItem);
});

// Switching project re-keys the pins. The panel stays mounted across a switch,
// so the repaint is what makes the new project's pins visible.
host.onDirectory((directory) => {
  if (!mounted) return;
  void loadProject(directory).then(() => {
    if (view === 'panel') {
      paintList();
      paintDetail();
    }
  });
});

// A chip clicked while the panel is already open re-targets the selection.
host.onItem((item) => {
  if (!mounted) return;
  if (!item || !('providerId' in item) || item.providerId !== PROVIDER_ID) return;
  // Remember the chip across the loading/setup views; the next panel entry
  // lands on it.
  if (view !== 'panel') {
    initialItem = item;
    return;
  }
  void selectFromItem(item);
});

// Slash commands are resolved by `background/main.ts`, so this visible panel
// boots only when the user opens it.

window.addEventListener('pagehide', () => {
  cancelPoll();
  stopAutoRefresh();
  projectLoadToken += 1;
  host.dispose();
});
