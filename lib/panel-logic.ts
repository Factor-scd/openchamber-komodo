// Pure, DOM-free helpers shared by the Komodo panel and its tests.
//
// Nothing here imports the SDK, Node built-ins or the DOM: the panel bundles
// one IIFE and these helpers also run under `bun test` without a browser. The
// only import is a type-only pull from `./types.ts`.

import type { ServiceStatus } from './types.ts';

/** Attach-chip provider id shared by the panel and the background resolver. */
export const PROVIDER_ID = 'komodo';

/** Badge tones the UI kit understands. Duplicated to keep this module dependency-free. */
export type PanelTone = 'neutral' | 'primary' | 'success' | 'warning' | 'error' | 'info';

/**
 * Komodo resource states, lower-cased and stripped of separators, mapped to a
 * badge tone. Unknown states fall through to `neutral`.
 */
const STATE_TONES: Record<string, PanelTone> = {
  // success — a resource doing what it should
  running: 'success',
  ok: 'success',
  complete: 'success',
  completed: 'success',
  healthy: 'success',
  up: 'success',
  // info — a resource mid-transition
  deploying: 'info',
  building: 'info',
  starting: 'info',
  stopping: 'info',
  queued: 'info',
  inprogress: 'info',
  pulling: 'info',
  restarting: 'info',
  updating: 'info',
  pending: 'info',
  removing: 'info',
  // warning — reachable but not fully healthy
  down: 'warning',
  degraded: 'warning',
  warning: 'warning',
  paused: 'warning',
  // error — needs attention
  unhealthy: 'error',
  failed: 'error',
  failure: 'error',
  error: 'error',
  crashed: 'error',
  exited: 'error',
  notok: 'error',
  // neutral — inert or unknown
  stopped: 'neutral',
  unknown: 'neutral',
  notdeployed: 'neutral',
  disabled: 'neutral',
  never: 'neutral',
};

const normalizeState = (state: unknown): string =>
  typeof state === 'string' ? state.trim().toLowerCase().replace(/[^a-z0-9]/g, '') : '';

/** Map a Komodo state string to a badge tone. `null`/missing/unknown → `neutral`. */
export const badgeToneForState = (state: string | null | undefined): PanelTone =>
  STATE_TONES[normalizeState(state)] ?? 'neutral';

const isFiniteNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

/**
 * Percentage of `total` used by `used`, clamped to 0–100. Returns `null` when
 * either value is missing, non-finite, negative, or `total` is zero (Komodo
 * reports `0` totals for servers that have not reported stats yet).
 */
export const percentOf = (
  used: number | null | undefined,
  total: number | null | undefined,
): number | null => {
  if (!isFiniteNumber(used) || !isFiniteNumber(total)) return null;
  if (used < 0 || total <= 0) return null;
  return Math.min(100, Math.max(0, (used / total) * 100));
};

/** Format a number with fixed decimals; `null`/NaN/Infinity → `—`. */
export const formatNumber = (value: number | null | undefined, digits = 1): string => {
  if (!isFiniteNumber(value)) return '—';
  return value.toFixed(Math.max(0, Math.min(6, digits)));
};

/** `42%` for a computable ratio, `—` otherwise. */
export const formatPercent = (
  used: number | null | undefined,
  total: number | null | undefined,
): string => {
  const percent = percentOf(used, total);
  return percent === null ? '—' : `${Math.round(percent)}%`;
};

/** `3.2 / 15.6 GB`; either side missing → `—`. */
export const formatUsage = (
  used: number | null | undefined,
  total: number | null | undefined,
  unit = 'GB',
): string => {
  if (!isFiniteNumber(used) || !isFiniteNumber(total)) return '—';
  return `${formatNumber(used)} / ${formatNumber(total)} ${unit}`;
};

/**
 * Format a Komodo unix timestamp (seconds, occasionally milliseconds) as
 * `YYYY-MM-DD HH:MM` in the viewer's local time. Zero, negative, missing and
 * invalid values render `—` (Komodo uses `0` for "never").
 */
export const formatTimestamp = (ts: number | string | null | undefined): string => {
  if (ts === null || ts === undefined) return '—';
  const value = typeof ts === 'string' ? Number(ts) : ts;
  if (!isFiniteNumber(value) || value <= 0) return '—';
  // Anything past 2001-09-09 in milliseconds is >= 1e12; seconds stay below
  // that until the year 33658, so the split is safe for Komodo's lifetime.
  const date = new Date(value >= 1e12 ? value : value * 1000);
  if (Number.isNaN(date.getTime())) return '—';
  const pad = (part: number): string => String(part).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
};

/** `1.2.3` from a Komodo version triple; missing/invalid → `—`. */
export const formatVersion = (
  version: { major?: number | null; minor?: number | null; patch?: number | null } | null | undefined,
): string => {
  if (!version || typeof version !== 'object') return '—';
  const parts = [version.major, version.minor, version.patch].map((part) =>
    isFiniteNumber(part) ? String(Math.trunc(part)) : '0',
  );
  if (!isFiniteNumber(version.major) && !isFiniteNumber(version.minor) && !isFiniteNumber(version.patch)) {
    return '—';
  }
  return parts.join('.');
};

/** One `Log` entry (update stage output) or a single log RPC result. */
export type LogLike = {
  stage?: string | null;
  command?: string | null;
  stdout?: string | null;
  stderr?: string | null;
};

const isRecordLike = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const logEntryText = (log: LogLike): string => {
  const stage = typeof log?.stage === 'string' && log.stage ? `[${log.stage}]` : '';
  const command = typeof log?.command === 'string' ? log.command : '';
  const head = [stage, command].filter((part) => part.length > 0).join(' ');
  const parts = [log?.stdout, log?.stderr].filter(
    (part): part is string => typeof part === 'string' && part.trim().length > 0,
  );
  if (parts.length === 0) return head;
  return head ? `${head}\n${parts.join('\n')}` : parts.join('\n');
};

/**
 * Flatten a log RPC result into display text.
 *
 * Core's `GetStackLog` / `GetDeploymentLog` answer a single `Log` object
 * (`stage`, `command`, `stdout`, `stderr`), not a string, so a naive
 * stringify would show raw JSON in the panel. Older/newer shapes accepted
 * here: a plain string, `{ logs: string }`, a single log entry, or an array of
 * log entries.
 */
export const logResponseText = (value: unknown): string => {
  if (typeof value === 'string') return value.trimEnd();
  if (Array.isArray(value)) {
    return value
      .map((entry) => (isRecordLike(entry) ? logEntryText(entry as LogLike) : String(entry ?? '')))
      .filter((text) => text.length > 0)
      .join('\n\n')
      .trimEnd();
  }
  if (isRecordLike(value)) {
    if (typeof value.logs === 'string') return value.logs.trimEnd();
    if (typeof value.stdout === 'string' || typeof value.stderr === 'string') {
      return logEntryText(value as LogLike).trimEnd();
    }
  }
  if (value === null || value === undefined) return '';
  try {
    return (JSON.stringify(value, null, 2) ?? '').trimEnd();
  } catch {
    return '';
  }
};

/** The parts of a deployment this module needs to match one to a stack. */
export type DeploymentLike = {
  name?: string | null;
  info?: { custom_name?: string | null } | null;
};

/**
 * Best-effort deployment → stack match.
 *
 * Komodo's `DeploymentListItemInfo` has no `stack_id`, so the only signal is
 * the generated name: a stack's deployments are named `<stack>-<service>`
 * (and often carry `<stack>-<service>` as `custom_name`). We require the
 * stack name followed by a separator or an exact match, so a stack called
 * `rally` does not swallow `rallypoint-web`.
 */
export const matchDeploymentToStack = (
  deployment: DeploymentLike | null | undefined,
  stackName: string | null | undefined,
): boolean => {
  const stack = typeof stackName === 'string' ? stackName.trim().toLowerCase() : '';
  if (!stack) return false;
  const candidates = [deployment?.name, deployment?.info?.custom_name];
  for (const candidate of candidates) {
    if (typeof candidate !== 'string') continue;
    const name = candidate.trim().toLowerCase();
    if (!name) continue;
    if (name === stack) return true;
    if (name.startsWith(`${stack}-`) || name.startsWith(`${stack}_`) || name.startsWith(`${stack}.`)) {
      return true;
    }
  }
  return false;
};

/** Minimal shape `resolveByName` needs. */
export type NamedItem = { id?: string | null; name?: string | null };

/**
 * Find an item by id or name, case-insensitively. Exact id/name matches win;
 * otherwise a unique prefix match, then a unique substring match is used so
 * `/stack rally` finds `rallypoint`. Returns `null` for empty queries, empty
 * lists, or an ambiguous match.
 */
export const resolveByName = <T extends NamedItem>(
  items: readonly T[] | null | undefined,
  query: string | null | undefined,
): T | null => {
  if (!Array.isArray(items) || items.length === 0) return null;
  const needle = typeof query === 'string' ? query.trim().toLowerCase() : '';
  if (!needle) return null;

  const fields = (item: T): string[] =>
    [item?.id, item?.name]
      .filter((value): value is string => typeof value === 'string')
      .map((value) => value.trim().toLowerCase())
      .filter(Boolean);

  for (const item of items) {
    if (fields(item).includes(needle)) return item;
  }

  const prefix = items.filter((item) => fields(item).some((value) => value.startsWith(needle)));
  if (prefix.length === 1) return prefix[0] ?? null;

  const partial = items.filter((item) => fields(item).some((value) => value.includes(needle)));
  if (partial.length === 1) return partial[0] ?? null;

  return null;
};

/**
 * Update id from a Komodo `Update`. Handles `_id` as `{ $oid }`, `_id` as a
 * bare string, and the `id` some response shapes use. Returns `null` when none
 * is present.
 */
export const updateIdOf = (update: unknown): string | null => {
  if (!update || typeof update !== 'object') return null;
  const record = update as { _id?: unknown; id?: unknown };
  const raw = record._id;
  if (typeof raw === 'string' && raw.trim()) return raw.trim();
  if (raw && typeof raw === 'object') {
    const oid = (raw as { $oid?: unknown }).$oid;
    if (typeof oid === 'string' && oid.trim()) return oid.trim();
  }
  if (typeof record.id === 'string' && record.id.trim()) return record.id.trim();
  return null;
};

/** Kind of Komodo resource a chip links to (the URL path segment). */
export type KomodoResourceKind =
  | 'servers'
  | 'stacks'
  | 'deployments'
  | 'builds'
  | 'repos'
  | 'procedures'
  | 'actions';

/** All chip kinds, in the order the panel's tabs show them. */
export const RESOURCE_KINDS: readonly KomodoResourceKind[] = [
  'servers',
  'stacks',
  'deployments',
  'builds',
  'repos',
  'procedures',
  'actions',
];

/**
 * `<baseUrl>/<kind>/<name>` for an attach chip, or `''` when the base URL is
 * not known yet. A trailing slash on `baseUrl` is tolerated.
 */
export const resourceUrl = (
  baseUrl: string | null | undefined,
  kind: KomodoResourceKind,
  name: string | null | undefined,
): string => {
  const base = typeof baseUrl === 'string' ? baseUrl.trim().replace(/\/+$/, '') : '';
  const resource = typeof name === 'string' ? name.trim() : '';
  if (!base || !resource) return '';
  return `${base}/${kind}/${encodeURIComponent(resource)}`;
};

// ---- Search / pagination / insight helpers ---------------------------------

/** Case-insensitive substring match against any of `values`. Empty query matches. */
export const matchesSearch = (
  query: string | null | undefined,
  ...values: Array<string | number | null | undefined>
): boolean => {
  const needle = typeof query === 'string' ? query.trim().toLowerCase() : '';
  if (!needle) return true;
  return values.some((value) => {
    if (value === null || value === undefined) return false;
    return String(value).toLowerCase().includes(needle);
  });
};

/** Filter items by a free-text query. `toValues` decides what is searchable. */
export const filterItems = <T>(
  items: readonly T[] | null | undefined,
  query: string,
  toValues: (item: T) => Array<string | number | null | undefined>,
): T[] => {
  if (!Array.isArray(items)) return [];
  return items.filter((item) => matchesSearch(query, ...toValues(item)));
};

/** Append `incoming` to `existing`, dropping duplicate ids and keeping order. */
export const mergeById = <T extends { id?: string | null }>(
  existing: readonly T[],
  incoming: readonly T[],
): T[] => {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const item of [...existing, ...incoming]) {
    const id = typeof item?.id === 'string' ? item.id : '';
    if (id) {
      if (seen.has(id)) continue;
      seen.add(id);
    }
    out.push(item);
  }
  return out;
};

/**
 * `just now`, `12s ago`, `4m ago`, `3h ago`, `2d ago`. Used for the
 * "updated" label so the panel never claims a stale view is current.
 */
export const formatRelativeTime = (
  ts: number | null | undefined,
  now: number = Date.now(),
): string => {
  if (!isFiniteNumber(ts) || ts <= 0) return 'never';
  const delta = Math.max(0, now - ts);
  const seconds = Math.floor(delta / 1000);
  if (seconds < 5) return 'just now';
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
};

/**
 * Keep only log lines that match `query` (case-insensitive). An empty query
 * returns the text unchanged; no matches returns an empty string.
 */
export const filterLogLines = (text: string | null | undefined, query: string): string => {
  const body = typeof text === 'string' ? text : '';
  const needle = query.trim().toLowerCase();
  if (!needle) return body;
  return body
    .split('\n')
    .filter((line) => line.toLowerCase().includes(needle))
    .join('\n');
};

/** `"12.3%"` / `"0.05"` → number; anything unparseable → null. */
export const parsePercentText = (value: string | number | null | undefined): number | null => {
  if (isFiniteNumber(value)) return value;
  if (typeof value !== 'string') return null;
  const match = value.match(/-?\d+(?:\.\d+)?/);
  if (!match) return null;
  const parsed = Number(match[0]);
  return Number.isFinite(parsed) ? parsed : null;
};

/** Container counts for a server's own containers (not Core-wide). */
export const summarizeContainers = (
  containers: readonly { state?: string | null }[] | null | undefined,
): { total: number; running: number; stopped: number; unhealthy: number } => {
  const list = Array.isArray(containers) ? containers : [];
  let running = 0;
  let stopped = 0;
  let unhealthy = 0;
  for (const container of list) {
    const state = normalizeState(container?.state);
    if (state === 'running') running += 1;
    else if (state === 'exited' || state === 'created' || state === 'paused') stopped += 1;
    else if (state === 'dead' || state === 'restarting' || state === 'removing') unhealthy += 1;
  }
  return { total: list.length, running, stopped, unhealthy };
};

/** Severity rank for health-first sorting: lower sorts first (needs attention first). */
export const healthSeverity = (tone: PanelTone | string | null | undefined): number => {
  switch (tone) {
    case 'error':
      return 0;
    case 'warning':
      return 1;
    case 'info':
      return 2;
    case 'success':
    case 'primary':
      return 3;
    default:
      return 4;
  }
};

/**
 * Stable health-first sort: items whose `stateOf` maps (via `badgeToneForState`)
 * to error/warning sort before info/success, neutrals last; ties break by
 * case-insensitive name, then original order. Pure — safe for list rows and
 * container tables.
 */
export const sortByHealth = <T>(
  items: readonly T[],
  stateOf: (item: T) => string | null | undefined,
  nameOf: (item: T) => string | null | undefined = () => null,
): T[] => {
  const decorated = items.map((item, index) => {
    const tone = badgeToneForState(stateOf(item));
    const name = (nameOf(item) ?? '').toLowerCase();
    return { item, index, rank: healthSeverity(tone), name };
  });
  decorated.sort((a, b) => {
    if (a.rank !== b.rank) return a.rank - b.rank;
    if (a.name !== b.name) return a.name < b.name ? -1 : 1;
    return a.index - b.index;
  });
  return decorated.map((entry) => entry.item);
};

/** Line severity for log tinting: `error` > `warn` > `info`. */
export type LogLineTone = 'error' | 'warn' | 'info';

const LOG_ERROR_PATTERN = /\b(error|failed|failure|fatal|exception|panic|traceback|denied|refused|timed?\s?out|crash(?:ed|ing)?|unhealthy|killed|abort)\b/i;
const LOG_WARN_PATTERN = /\b(warn(?:ing)?|deprecated|retry(?:ing)?|slow|degraded|paused|restarting|backoff|conflict)\b/i;

/** Classify one log line for tinting. Case-insensitive keyword scan; unknown → `info`. */
export const classifyLogLine = (line: string | null | undefined): LogLineTone => {
  if (typeof line !== 'string' || line.length === 0) return 'info';
  if (LOG_ERROR_PATTERN.test(line)) return 'error';
  if (LOG_WARN_PATTERN.test(line)) return 'warn';
  return 'info';
};

/** Count non-empty-trailing-newline lines in a log blob. */
export const countLogLines = (text: string | null | undefined): number => {
  if (typeof text !== 'string' || text.length === 0) return 0;
  return text.split('\n').length;
};

export type TrendSummary = {
  min: number | null;
  max: number | null;
  last: number | null;
  first: number | null;
  delta: number | null;
  count: number;
};

/**
 * Min/max/first/last/delta for a trend card footer. Non-finite samples are
 * ignored; empty input yields all-nulls with count 0.
 */
export const summarizeTrend = (values: readonly (number | null | undefined)[]): TrendSummary => {
  const usable = values.filter((value): value is number => typeof value === 'number' && Number.isFinite(value));
  if (usable.length === 0) return { min: null, max: null, last: null, first: null, delta: null, count: 0 };
  const first = usable[0] ?? null;
  const last = usable[usable.length - 1] ?? null;
  return {
    min: Math.min(...usable),
    max: Math.max(...usable),
    last,
    first,
    delta: first !== null && last !== null ? last - first : null,
    count: usable.length,
  };
};

export type AgentReportInput = {
  kind: KomodoResourceKind;
  name: string;
  state?: string | null;
  url?: string | null;
  operation?: string | null;
  updateId?: string | null;
  success?: boolean | null;
  logText?: string | null;
  maxLogChars?: number;
};

/**
 * Build the context text handed to the agent when the user asks it to look at
 * a Komodo resource or a failed run. Kept plain-text (no markdown tables) so it
 * is useful to any model and cheap to read. Clamped so a 16 000-char chip limit
 * is never exceeded.
 */
export const buildAgentReport = (input: AgentReportInput): string => {
  const maxLogChars = Math.min(Math.max(input.maxLogChars ?? 8_000, 200), 12_000);
  const lines: string[] = [];
  const label = input.kind.replace(/s$/, '');
  lines.push(`Komodo ${label}: ${input.name}`);
  if (input.state) lines.push(`State: ${input.state}`);
  if (input.url) lines.push(`Resource: ${input.url}`);
  if (input.updateId) {
    lines.push(
      `Update ${input.updateId}${input.operation ? ` (${input.operation})` : ''}${
        typeof input.success === 'boolean' ? (input.success ? ' succeeded' : ' failed') : ''
      }`,
    );
  }
  const logText = typeof input.logText === 'string' ? input.logText.trimEnd() : '';
  if (logText) {
    // Keep the tail so the failure at the end of the log survives the clamp.
    const clipped =
      logText.length > maxLogChars ? `…[truncated]\n${logText.slice(-maxLogChars)}` : logText;
    lines.push('', 'Logs:', clipped);
  }
  return lines.join('\n');
};

// ---- Bootstrap decision ---------------------------------------------------

/**
 * Shown when the OpenChamber host rejects the extension's bridge call — an
 * expired app session or a permission wall. Exported so `panel/service.ts` can
 * reuse the exact wording in `CODE_MESSAGES`.
 */
export const HOST_REJECTED_MESSAGE =
  'OpenChamber refused the extension’s request — the app session may have expired. Reload OpenChamber, then retry.';

/** `detail` is the service's own message (a rejected key, an unreachable Core, …). */
const credentialsRejectedBanner = (detail: string): string =>
  `Komodo could not be reached with the stored credentials (${detail}). Check the base URL and API key below, then Save & Test.`;

/** Shown when the config file exists but cannot be read, parsed or validated. */
const configProblemBanner = (detail: string): string =>
  `The stored Komodo configuration could not be used (${detail}). Fill the fields below and Save & Test.`;

export type BootstrapDecision = { view: 'panel' | 'setup'; banner: string | null };

/**
 * Decide what the panel renders after a `service.status()` probe.
 *
 * Never returns a dead end: every failure routes to the setup view with a
 * cause-specific banner, so the credentials form is always reachable. A throw
 * from `service.status()` is passed as `error` (`status` is then `null`).
 */
export const decideBootstrap = (input: {
  status: ServiceStatus | null;
  error: { code: string; message: string } | null;
}): BootstrapDecision => {
  const { status, error } = input;

  if (status) {
    // No config file yet: normal first-run setup, no banner. A different code
    // means the file exists but cannot be parsed or validated — say so.
    if (!status.configured) {
      if (status.code && status.code !== 'config-missing') {
        return {
          view: 'setup',
          banner: configProblemBanner(status.error ?? status.code),
        };
      }
      return { view: 'setup', banner: null };
    }
    // Configured, but Komodo could not be reached or refused the stored key.
    if (status.error) return { view: 'setup', banner: credentialsRejectedBanner(status.error) };
    return { view: 'panel', banner: null };
  }

  if (error) {
    // A rejected bridge call (session/auth wall) gets its own wording; every
    // other host code already carries a readable `message` (see CODE_MESSAGES).
    return {
      view: 'setup',
      banner: error.code === 'HOST_REJECTED' ? HOST_REJECTED_MESSAGE : error.message,
    };
  }

  // No status and no error is unexpected; still show the reachable setup form.
  return { view: 'setup', banner: null };
};
