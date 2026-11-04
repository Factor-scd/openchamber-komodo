import type { Log } from './types.ts';

/** Error thrown for any non-200 Komodo response. */
export class KomodoError extends Error {
  readonly status: number;
  readonly body: unknown;

  constructor(status: number, body: unknown, message?: string) {
    super(message ?? `Komodo HTTP ${status}`);
    this.name = 'KomodoError';
    this.status = status;
    this.body = body;
  }
}

export type KomodoClientOptions = {
  baseUrl: string;
  apiKey: string;
  apiSecret: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
};

export type KomodoClient = {
  read: <T = unknown>(name: string, params?: Record<string, unknown>) => Promise<T>;
  execute: <T = unknown>(name: string, params?: Record<string, unknown>) => Promise<T>;
};

/**
 * Minimal Komodo RPC client over plain `fetch`.
 *
 * Komodo's RPC surface is `POST {baseUrl}/{bucket}/{name}` with a flat JSON
 * params object and `X-Api-Key` / `X-Api-Secret` auth headers. List RPCs
 * answer a bare array; an empty body decodes to `null`.
 */
export const createKomodoClient = ({
  baseUrl,
  apiKey,
  apiSecret,
  fetchImpl = fetch,
  timeoutMs = 15_000,
}: KomodoClientOptions): KomodoClient => {
  const request = async (bucket: string, name: string, params: Record<string, unknown>): Promise<unknown> => {
    const response = await fetchImpl(`${baseUrl}/${bucket}/${name}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'X-Api-Key': apiKey,
        'X-Api-Secret': apiSecret,
      },
      body: JSON.stringify(params),
      signal: AbortSignal.timeout(timeoutMs),
    });

    const text = await response.text();
    let body: unknown = null;
    if (text.trim().length > 0) {
      try {
        body = JSON.parse(text);
      } catch {
        body = text;
      }
    }

    if (response.status === 200) {
      return body;
    }

    const errorBody = body && typeof body === 'object' ? (body as Record<string, unknown>) : undefined;
    const message = typeof errorBody?.error === 'string' ? errorBody.error : `Komodo HTTP ${response.status}`;
    throw new KomodoError(response.status, body, message);
  };

  return {
    read: <T = unknown>(name: string, params: Record<string, unknown> = {}) => request('read', name, params) as Promise<T>,
    execute: <T = unknown>(name: string, params: Record<string, unknown> = {}) => request('execute', name, params) as Promise<T>,
  };
};

// ---- Response clamping -----------------------------------------------------

const MAX_LOG_CHARS = 200_000;
const TRUNCATION_MARKER = '…[truncated]';
/** Keys that can dominate a payload and carry no value for the panel. */
const HUGE_KEYS = new Set(['config', 'deployed_contents', 'remote_contents']);

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const clip = (text: unknown, maxChars: number): unknown => {
  if (typeof text !== 'string' || text.length <= maxChars) return text;
  // Keep the tail: log RPCs return the newest lines, and the failure or final
  // state is at the end. A head slice would hide exactly what matters.
  return TRUNCATION_MARKER + text.slice(-maxChars);
};

/** Trim `logs[].stdout` / `logs[].stderr` to `maxChars` chars each. Pure. */
export const trimLogs = (logs: Log[] | undefined, maxChars = MAX_LOG_CHARS): Log[] | undefined => {
  if (!logs) return logs;
  return logs.map((log) => ({
    ...log,
    stdout: clip(log.stdout, maxChars) as string,
    stderr: clip(log.stderr, maxChars) as string,
  }));
};

/**
 * Drop known-huge keys (`config`, `deployed_contents`, `remote_contents`), trim
 * any `logs` array found along the way, and clip long `stdout` / `stderr`
 * strings (the shape of a log RPC result). Pure; returns a new structure.
 * `maxChars` bounds each individual string, so the caller can tighten it when
 * the whole payload does not fit.
 */
export const trimStack = (stack: unknown, maxChars = MAX_LOG_CHARS): unknown => {
  if (Array.isArray(stack)) return stack.map((entry) => trimStack(entry, maxChars));
  if (!isPlainObject(stack)) return stack;

  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(stack)) {
    if (HUGE_KEYS.has(key)) continue;
    if (key === 'logs' && Array.isArray(value)) {
      out.logs = trimLogs(value as Log[], maxChars);
      continue;
    }
    // Log RPCs (`GetStackLog`, `GetDeploymentLog`) answer a single `Log` object
    // whose `stdout` / `stderr` can each run to hundreds of KB.
    if ((key === 'stdout' || key === 'stderr') && typeof value === 'string') {
      out[key] = clip(value, maxChars);
      continue;
    }
    out[key] = trimStack(value, maxChars);
  }
  return out;
};

const stringify = (value: unknown): string => {
  try {
    return JSON.stringify(value) ?? '';
  } catch {
    return '';
  }
};

const fits = (value: unknown, maxChars: number): boolean => stringify(value).length <= maxChars;

/**
 * Clamp a Komodo response to the extension transport budget.
 *
 * SDK 2.3 and later allow a `serviceRequest` answer of 8 000 000 bytes; older
 * hosts dropped anything over 256 000. A 500 000-character ceiling leaves room
 * for a full 2 000-line log tail while staying far below either limit. Strategy:
 * pass small payloads through untouched; otherwise strip huge keys and trim
 * logs; if it still does not fit, replace with a tiny summary object. The JSON
 * string of the returned data never exceeds `maxChars`.
 */
export const clampResponse = (
  value: unknown,
  maxChars = 500_000,
): { data: unknown; truncated: boolean } => {
  if (fits(value, maxChars)) {
    return { data: value, truncated: false };
  }

  // Tighten the per-string cap in steps. Preserving the envelope (status,
  // operation, update id) matters more than any one log block: the panel polls
  // `GetUpdate` for `status`, and a bare summary would never finish.
  for (const cap of [MAX_LOG_CHARS, 50_000, 20_000, 8_000, 2_000, 500]) {
    const trimmed = trimStack(value, cap);
    if (fits(trimmed, maxChars)) {
      return { data: trimmed, truncated: true };
    }
  }

  return {
    data: { truncated: true, note: 'response too large for the extension transport' },
    truncated: true,
  };
};
