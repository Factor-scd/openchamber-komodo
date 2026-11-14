import http from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { ConfigError, configPath, loadConfig, mergeConfig, writeConfig } from '../lib/config.ts';
import { detectProject, ProjectPathError } from '../lib/git-project.ts';
import { clampResponse, createKomodoClient, KomodoError } from '../lib/komodo.ts';
import { EXECUTE_WHITELIST, READ_WHITELIST } from '../lib/rpc.ts';
import type { KomodoConfig, KomodoConfigPatch, RpcRequest, ServiceStatus } from '../lib/types.ts';

const port = Number(process.env.OPENCHAMBER_SERVICE_PORT);
const token = process.env.OPENCHAMBER_SERVICE_TOKEN ?? '';
if (!port || !token) {
  console.error('OPENCHAMBER_SERVICE_PORT and OPENCHAMBER_SERVICE_TOKEN are required');
  process.exit(1);
}

// Re-exported for tests and for anyone reading the service entry alone.
export { EXECUTE_WHITELIST, READ_WHITELIST };

const LOG_TAIL_DEFAULT = 200;
const LOG_TAIL_MAX = 2000;
/** The host caps a service request body at 64 000 chars; match it here. */
const MAX_BODY_BYTES = 64_000;

class BodyTooLargeError extends Error {
  constructor() {
    super(`request body exceeds ${MAX_BODY_BYTES} bytes`);
    this.name = 'BodyTooLargeError';
  }
}

const json = (res: http.ServerResponse, status: number, body: unknown): void => {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(body));
};

const readBody = (req: http.IncomingMessage): Promise<string> =>
  new Promise((resolve, reject) => {
    let body = '';
    let bytes = 0;
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => {
      bytes += Buffer.byteLength(chunk);
      if (bytes > MAX_BODY_BYTES) {
        reject(new BodyTooLargeError());
        return;
      }
      body += chunk;
    });
    req.on('end', () => resolve(body));
    req.on('error', reject);
  });

const errorMessage = (error: unknown): string => {
  if (error instanceof KomodoError) {
    if (error.status === 401 || error.status === 403) {
      return `Komodo rejected the API key (HTTP ${error.status})`;
    }
    return error.message;
  }
  if (error instanceof Error) {
    if (error.name === 'TimeoutError' || error.name === 'AbortError') {
      return 'Komodo did not answer in time';
    }
    // Node's fetch reports connection failures as a bare "fetch failed"; the
    // cause carries the useful ECONNREFUSED / TLS detail.
    if (error.message === 'fetch failed') {
      const cause = (error as { cause?: unknown }).cause;
      const detail = cause instanceof Error ? cause.message : null;
      return detail ? `Could not reach Komodo: ${detail}` : 'Could not reach Komodo';
    }
    return error.message;
  }
  return String(error);
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Best-effort tighten of the config file's permissions on each request. */
const ensureConfigPerms = async (): Promise<void> => {
  try {
    const file = configPath();
    const stat = await fs.stat(file);
    if ((stat.mode & 0o077) !== 0) {
      await fs.chmod(file, 0o600);
    }
  } catch {
    // The file may not exist or be unreadable — that is handled by loadConfig.
  }
};

const sameToken = (header: string | undefined): boolean => {
  if (!header) return false;
  const expected = Buffer.from(`Bearer ${token}`);
  const actual = Buffer.from(header);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
};

/** Apply default/cap hygiene to params before they reach Komodo. */
export const normalizeParams = (name: string, params: Record<string, unknown> = {}): Record<string, unknown> => {
  const next = { ...params };
  if (name.startsWith('List') && next.limit === undefined) {
    next.limit = 100;
  }
  // `GetContainerLog` also has a 5000-line Core ceiling; the panel's own cap is
  // lower so one container cannot blow the transport budget.
  if (name === 'GetStackLog' || name === 'GetDeploymentLog' || name === 'GetContainerLog') {
    const requested = typeof next.tail === 'number' ? next.tail : LOG_TAIL_DEFAULT;
    next.tail = Math.min(Math.max(1, requested), LOG_TAIL_MAX);
  }
  // Core rejects `GetStackLog` without `services` ("missing field `services`").
  // An empty list means "every service in the stack" (Server mode).
  if (name === 'GetStackLog' && !Array.isArray(next.services)) {
    next.services = [];
  }
  // Historical stats need a granularity; default to one hour and the most
  // recent page. `page` is also an explicit page selector for the chart.
  if (name === 'GetHistoricalServerStats') {
    if (typeof next.granularity !== 'string') next.granularity = '1-hr';
    if (next.page === undefined) next.page = 0;
  }
  if (name === 'GetUpdate' && typeof next.id !== 'string' && typeof next.update_id === 'string') {
    next.id = next.update_id;
  }
  // `ListUpdates` is the only list RPC that takes a raw Mongo query. Narrow it
  // to the one shape the panel sends so the service cannot be used as a
  // general query proxy.
  if (name === 'ListUpdates') {
    const query = next.query;
    const type = isRecord(query) ? query['target.type'] : undefined;
    const id = isRecord(query) ? query['target.id'] : undefined;
    if (typeof type === 'string' && type.length <= 64 && typeof id === 'string' && id.length <= 256) {
      next.query = { 'target.type': type, 'target.id': id };
    } else {
      delete next.query;
    }
    if (typeof next.page !== 'number' || !Number.isInteger(next.page) || next.page < 0) {
      next.page = 0;
    }
  }
  return next;
};

const handleStatus = async (res: http.ServerResponse): Promise<void> => {
  let config: KomodoConfig;
  try {
    config = await loadConfig();
  } catch (error) {
    const body: ServiceStatus = {
      configured: false,
      configPath: configPath(),
      ...(error instanceof ConfigError ? { code: error.code } : {}),
      error: errorMessage(error),
    };
    json(res, 200, body);
    return;
  }

  try {
    const client = createKomodoClient({
      baseUrl: config.baseUrl,
      apiKey: config.apiKey,
      apiSecret: config.apiSecret,
    });
    const data = await client.read<{ version?: string }>('GetVersion');
    json(res, 200, {
      configured: true,
      baseUrl: config.baseUrl,
      configPath: configPath(),
      coreVersion: data?.version,
    });
  } catch (error) {
    json(res, 200, {
      configured: true,
      baseUrl: config.baseUrl,
      configPath: configPath(),
      error: errorMessage(error),
    });
  }
};

const readPatch = (body: Record<string, unknown>): KomodoConfigPatch => {
  const pick = (key: string): string | undefined => {
    const value = body[key];
    if (value === undefined || value === null) return undefined;
    if (typeof value !== 'string') {
      throw new ConfigError('config-invalid', `${key} must be a string`);
    }
    return value;
  };
  return { baseUrl: pick('baseUrl'), apiKey: pick('apiKey'), apiSecret: pick('apiSecret') };
};

/**
 * Save credentials on behalf of the panel. The panel never reads the file, so
 * the stored API secret cannot leak into the sandboxed frame.
 */
const handleSaveConfig = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
  let body: unknown;
  try {
    body = JSON.parse(await readBody(req));
  } catch (error) {
    if (error instanceof BodyTooLargeError) {
      json(res, 413, { error: error.message });
      return;
    }
    json(res, 400, { error: 'invalid-json' });
    return;
  }
  if (!isRecord(body)) {
    json(res, 400, { error: 'invalid-body' });
    return;
  }

  let existing: KomodoConfig | null = null;
  try {
    existing = await loadConfig();
  } catch (error) {
    // A malformed file is replaced by the submitted values; a missing one is
    // the normal first run. Both leave `existing` null.
    if (!(error instanceof ConfigError)) {
      json(res, 500, { error: errorMessage(error) });
      return;
    }
  }

  try {
    const next = mergeConfig(existing, readPatch(body));
    await writeConfig(next);
    json(res, 200, { ok: true, baseUrl: next.baseUrl });
  } catch (error) {
    json(res, error instanceof ConfigError ? 400 : 500, { error: errorMessage(error) });
  }
};

/**
 * Read-only git facts for the open project. The panel and the status frame both
 * pass the directory the host gave them; the directory is validated and resolved
 * before git runs, and only remote URLs, the root, the common dir and the branch
 * come back.
 */
const handleProject = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
  let body: unknown;
  try {
    body = JSON.parse(await readBody(req));
  } catch (error) {
    if (error instanceof BodyTooLargeError) {
      json(res, 413, { error: error.message });
      return;
    }
    json(res, 400, { error: 'invalid-json' });
    return;
  }
  if (!isRecord(body) || typeof body.directory !== 'string') {
    json(res, 400, { error: 'invalid-body' });
    return;
  }

  try {
    json(res, 200, await detectProject(body.directory));
  } catch (error) {
    if (error instanceof ProjectPathError) {
      json(res, 400, { error: 'invalid-directory', message: error.message });
      return;
    }
    json(res, 500, { error: errorMessage(error) });
  }
};

const handleRpc = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
  let raw: string;
  try {
    raw = await readBody(req);
  } catch (error) {
    if (error instanceof BodyTooLargeError) {
      json(res, 413, { error: error.message });
      return;
    }
    json(res, 400, { error: 'invalid-body' });
    return;
  }

  let request: RpcRequest;
  try {
    request = JSON.parse(raw) as RpcRequest;
  } catch {
    json(res, 400, { error: 'invalid-json' });
    return;
  }
  if (!isRecord(request)) {
    json(res, 400, { error: 'invalid-body' });
    return;
  }

  const { bucket, name } = request;
  if (bucket !== 'read' && bucket !== 'execute') {
    json(res, 400, { error: `invalid-bucket: ${String(bucket)}` });
    return;
  }
  if (typeof name !== 'string' || name.length === 0) {
    json(res, 400, { error: 'invalid-name' });
    return;
  }

  const allow: ReadonlySet<string> = bucket === 'read' ? READ_WHITELIST : EXECUTE_WHITELIST;
  if (!allow.has(name)) {
    json(res, 400, { error: `rpc-not-allowed: ${name}` });
    return;
  }

  let config: KomodoConfig;
  try {
    config = await loadConfig();
  } catch (error) {
    json(res, 400, { error: errorMessage(error) });
    return;
  }

  try {
    const client = createKomodoClient({
      baseUrl: config.baseUrl,
      apiKey: config.apiKey,
      apiSecret: config.apiSecret,
    });
    const params = normalizeParams(name, isRecord(request.params) ? request.params : {});
    const result = bucket === 'read' ? await client.read(name, params) : await client.execute(name, params);
    const clamped = clampResponse(result);
    json(res, 200, clamped.truncated ? { data: clamped.data, truncated: true } : { data: clamped.data });
  } catch (error) {
    json(res, 502, { error: errorMessage(error) });
  }
};

const methodNotAllowed = (res: http.ServerResponse, allow: string): void => {
  res.writeHead(405, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    Allow: allow,
  });
  res.end(JSON.stringify({ error: 'method-not-allowed' }));
};

const route = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
  if (!sameToken(req.headers.authorization)) {
    json(res, 401, { error: 'unauthorized' });
    return;
  }

  await ensureConfigPerms();

  const url = new URL(req.url ?? '/', 'http://127.0.0.1');

  if (url.pathname === '/health') {
    if (req.method !== 'GET') return methodNotAllowed(res, 'GET');
    json(res, 200, { ok: true });
    return;
  }

  if (url.pathname === '/status') {
    if (req.method !== 'GET') return methodNotAllowed(res, 'GET');
    await handleStatus(res);
    return;
  }

  if (url.pathname === '/rpc') {
    if (req.method !== 'POST') return methodNotAllowed(res, 'POST');
    await handleRpc(req, res);
    return;
  }

  if (url.pathname === '/project') {
    if (req.method !== 'POST') return methodNotAllowed(res, 'POST');
    await handleProject(req, res);
    return;
  }

  if (url.pathname === '/config') {
    if (req.method !== 'POST') return methodNotAllowed(res, 'POST');
    await handleSaveConfig(req, res);
    return;
  }

  json(res, 404, { error: 'not-found' });
};

const server = http.createServer((req, res) =>
  route(req, res).catch((error) => {
    if (res.headersSent) {
      res.end();
      return;
    }
    json(res, 500, { error: errorMessage(error) });
  }),
);

server.listen(port, '127.0.0.1');
