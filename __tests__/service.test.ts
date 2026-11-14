import { afterAll, beforeAll, beforeEach, describe, expect, it, mock } from 'bun:test';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const mockServer = { listen: mock() };
let capturedHandler: ((req: unknown, res: unknown) => Promise<void>) | undefined;

const mockCreateServer = mock((handler: (req: unknown, res: unknown) => Promise<void>) => {
  capturedHandler = handler;
  return mockServer;
});

mock.module('node:http', () => ({
  default: { createServer: mockCreateServer },
  createServer: mockCreateServer,
}));

const mockFetch = mock();
globalThis.fetch = mockFetch as unknown as typeof fetch;

const response = (status: number, body?: unknown): Response =>
  ({
    status,
    ok: status >= 200 && status < 300,
    text: () =>
      Promise.resolve(body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body)),
  }) as unknown as Response;

type MockReqOptions = {
  headers?: Record<string, string>;
  url: string;
  method?: string;
  body?: string;
};

const makeReq = (options: MockReqOptions) => {
  const handlers: Record<string, Array<(arg?: unknown) => void>> = {};
  const req = {
    headers: options.headers ?? {},
    url: options.url,
    method: options.method ?? 'GET',
    setEncoding: mock(() => req),
    on(event: string, callback: (arg?: unknown) => void) {
      (handlers[event] ??= []).push(callback);
      if (event === 'end') {
        setImmediate(() => {
          if (options.body !== undefined) {
            for (const handler of handlers.data ?? []) handler(options.body);
          }
          for (const handler of handlers.end ?? []) handler();
        });
      }
      return req;
    },
  };
  return req;
};

type MockRes = {
  status: number;
  body: string;
  writeHead: ReturnType<typeof mock>;
  end: ReturnType<typeof mock>;
};

const makeRes = (): MockRes => {
  const res: MockRes = {
    status: 0,
    body: '',
    writeHead: mock((status: number) => {
      res.status = status;
    }),
    end: mock((body: string) => {
      res.body = body;
    }),
  };
  return res;
};

const authHeaders = { authorization: 'Bearer test-token' };

/**
 * Evaluated at module load: `it.skipIf` decides at registration time, before
 * `beforeAll` runs, so the git probe cannot live there.
 */
const HAS_GIT = Bun.spawnSync(['git', '--version']).exitCode === 0;

let dir: string;
let validConfigFile: string;
let missingConfigFile: string;
let saveConfigFile: string;
let invalidSaveConfigFile: string;
let plainProjectDir: string;
let gitRepoDir: string;
let gitRepoRoot: string;
let normalizeParams: (name: string, params?: Record<string, unknown>) => Record<string, unknown>;

const call = async (reqOptions: MockReqOptions): Promise<MockRes> => {
  const res = makeRes();
  await capturedHandler!(makeReq(reqOptions), res);
  return res;
};

const rpc = (bucket: string, name: string, params?: Record<string, unknown>): MockReqOptions => ({
  headers: authHeaders,
  url: '/rpc',
  method: 'POST',
  body: JSON.stringify({ bucket, name, params }),
});

beforeAll(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'komodo-service-'));
  validConfigFile = path.join(dir, 'config.json');
  missingConfigFile = path.join(dir, 'does-not-exist.json');
  saveConfigFile = path.join(dir, 'saved-config.json');
  invalidSaveConfigFile = path.join(dir, 'invalid-config.json');
  await fs.writeFile(
    validConfigFile,
    JSON.stringify({ baseUrl: 'https://komodo.example.com', apiKey: 'key-1234', apiSecret: 'secret-5678' }),
    'utf8',
  );

  plainProjectDir = path.join(dir, 'plain-project');
  await fs.mkdir(plainProjectDir);

  gitRepoDir = path.join(dir, 'git-project');
  await fs.mkdir(gitRepoDir);
  Bun.spawnSync(['git', 'init', '-q', gitRepoDir]);
  Bun.spawnSync([
    'git',
    '-C',
    gitRepoDir,
    'remote',
    'add',
    'origin',
    'git@giteassh.buzzbee.dev:BuzzbeeSCD/astrolabe.git',
  ]);
  gitRepoRoot = await fs.realpath(gitRepoDir);

  process.env.OPENCHAMBER_SERVICE_PORT = '12345';
  process.env.OPENCHAMBER_SERVICE_TOKEN = 'test-token';
  const serviceModule = await import('../service/main.ts');
  normalizeParams = serviceModule.normalizeParams;
});

beforeEach(() => {
  mockFetch.mockClear();
  process.env.OPENCHAMBER_KOMODO_CONFIG = missingConfigFile;
});afterAll(async () => {
  delete process.env.OPENCHAMBER_KOMODO_CONFIG;
  await fs.rm(dir, { recursive: true, force: true });
});

describe('Komodo Service', () => {
  it('binds loopback and starts listening', () => {
    expect(mockCreateServer).toHaveBeenCalled();
    expect(mockServer.listen).toHaveBeenCalledWith(12345, '127.0.0.1');
  });

  it('rejects requests without the bearer token', async () => {
    const res = await call({ url: '/health', method: 'GET' });
    expect(res.status).toBe(401);
    expect(JSON.parse(res.body)).toEqual({ error: 'unauthorized' });
  });

  it('answers /health', async () => {
    const res = await call({ headers: authHeaders, url: '/health', method: 'GET' });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ ok: true });
  });

  it('reports configured:false when no config file exists', async () => {
    const res = await call({ headers: authHeaders, url: '/status', method: 'GET' });
    expect(res.status).toBe(200);
    const body = JSON.parse(res.body) as { configured: boolean; error?: string; code?: string; configPath?: string };
    expect(body.configured).toBe(false);
    expect(body.error).toBeDefined();
    expect(body.code).toBe('config-missing');
    expect(body.configPath).toBe(missingConfigFile);
  });

  it('reports a connection failure with the underlying cause', async () => {
    process.env.OPENCHAMBER_KOMODO_CONFIG = validConfigFile;
    const failure = new TypeError('fetch failed');
    (failure as { cause?: unknown }).cause = new Error('connect ECONNREFUSED 127.0.0.1:9120');
    mockFetch.mockRejectedValueOnce(failure);

    const res = await call({ headers: authHeaders, url: '/status', method: 'GET' });
    expect(res.status).toBe(200);
    const body = JSON.parse(res.body) as { configured: boolean; error?: string };
    expect(body.configured).toBe(true);
    expect(body.error).toBe('Could not reach Komodo: connect ECONNREFUSED 127.0.0.1:9120');
  });

  it('rejects a non-whitelisted execute RPC', async () => {
    const res = await call(rpc('execute', 'DeleteStack'));
    expect(res.status).toBe(400);
    expect(JSON.parse(res.body)).toEqual({ error: 'rpc-not-allowed: DeleteStack' });
  });

  it('rejects a non-whitelisted read RPC', async () => {
    const res = await call(rpc('read', 'ListUsers'));
    expect(res.status).toBe(400);
    expect(JSON.parse(res.body)).toEqual({ error: 'rpc-not-allowed: ListUsers' });
  });

  it('rejects the write bucket', async () => {
    const res = await call(rpc('write', 'UpdateStack'));
    expect(res.status).toBe(400);
  });

  it('allows a whitelisted read RPC', async () => {
    process.env.OPENCHAMBER_KOMODO_CONFIG = validConfigFile;
    mockFetch.mockResolvedValueOnce(response(200, [{ id: '1', name: 'rallypoint' }]));

    const res = await call(rpc('read', 'ListStacks'));
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ data: [{ id: '1', name: 'rallypoint' }] });
  });

  it('adds a default limit to List RPCs', async () => {
    process.env.OPENCHAMBER_KOMODO_CONFIG = validConfigFile;
    mockFetch.mockResolvedValueOnce(response(200, []));

    await call(rpc('read', 'ListStacks'));

    const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://komodo.example.com/read/ListStacks');
    expect(JSON.parse(init.body as string)).toEqual({ limit: 100 });
  });

  it('sends the services list Core requires for GetStackLog and caps tail', async () => {
    process.env.OPENCHAMBER_KOMODO_CONFIG = validConfigFile;
    mockFetch.mockResolvedValueOnce(response(200, { stdout: 'ok' }));

    const res = await call(rpc('read', 'GetStackLog', { stack: 'astrolabe', tail: 9999 }));

    expect(res.status).toBe(200);
    const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://komodo.example.com/read/GetStackLog');
    expect(JSON.parse(init.body as string)).toEqual({ stack: 'astrolabe', tail: 2000, services: [] });
  });

  it('keeps an explicit services list for GetStackLog', async () => {
    process.env.OPENCHAMBER_KOMODO_CONFIG = validConfigFile;
    mockFetch.mockResolvedValueOnce(response(200, { stdout: 'ok' }));

    await call(rpc('read', 'GetStackLog', { stack: 'astrolabe', services: ['api'], tail: 50 }));

    const [, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(init.body as string)).toEqual({ stack: 'astrolabe', services: ['api'], tail: 50 });
  });

  it('defaults historical server stats to an hourly page', async () => {
    process.env.OPENCHAMBER_KOMODO_CONFIG = validConfigFile;
    mockFetch.mockResolvedValueOnce(response(200, { stats: [] }));

    const res = await call(rpc('read', 'GetHistoricalServerStats', { server: 'astrolabe' }));

    expect(res.status).toBe(200);
    const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://komodo.example.com/read/GetHistoricalServerStats');
    expect(JSON.parse(init.body as string)).toEqual({
      server: 'astrolabe',
      granularity: '1-hr',
      page: 0,
    });
  });

  it('keeps an explicit historical granularity and page', async () => {
    process.env.OPENCHAMBER_KOMODO_CONFIG = validConfigFile;
    mockFetch.mockResolvedValueOnce(response(200, { stats: [] }));

    await call(
      rpc('read', 'GetHistoricalServerStats', { server: 'astrolabe', granularity: '1-day', page: 2 }),
    );

    const [, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(init.body as string)).toEqual({
      server: 'astrolabe',
      granularity: '1-day',
      page: 2,
    });
  });

  it('caps container log tails too', async () => {
    process.env.OPENCHAMBER_KOMODO_CONFIG = validConfigFile;
    mockFetch.mockResolvedValueOnce(response(200, { stdout: 'ok' }));

    await call(rpc('read', 'GetContainerLog', { server: 'astrolabe', container: 'api', tail: 99_999 }));

    const [, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(init.body as string)).toEqual({
      server: 'astrolabe',
      container: 'api',
      tail: 2000,
    });
  });

  it('rejects DeployDeployment, which Core does not expose', async () => {
    const res = await call(rpc('execute', 'DeployDeployment', { deployment: 'astrolabe-api' }));
    expect(res.status).toBe(400);
    expect(JSON.parse(res.body)).toEqual({ error: 'rpc-not-allowed: DeployDeployment' });
  });

  it('allows the deployment, stack, repo and action execute operations', async () => {
    process.env.OPENCHAMBER_KOMODO_CONFIG = validConfigFile;
    const operations = [
      ['Deploy', { deployment: 'astrolabe-api' }],
      ['DestroyDeployment', { deployment: 'astrolabe-api' }],
      ['DestroyStack', { stack: 'astrolabe' }],
      ['RestartStack', { stack: 'astrolabe' }],
      ['BuildRepo', { repo: 'komodo-mcp-server' }],
      ['RunAction', { action: 'backup' }],
    ] as const;

    for (const [name, params] of operations) {
      mockFetch.mockResolvedValueOnce(response(200, { _id: 'u1', status: 'Queued' }));
      const res = await call(rpc('execute', name, params));
      expect(res.status).toBe(200);
    }
  });

  it('saves credentials through POST /config', async () => {
    process.env.OPENCHAMBER_KOMODO_CONFIG = saveConfigFile;

    const res = await call({
      headers: authHeaders,
      url: '/config',
      method: 'POST',
      body: JSON.stringify({
        baseUrl: 'https://komodo.example.com',
        apiKey: 'key-1234',
        apiSecret: 'secret-5678',
      }),
    });

    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ ok: true, baseUrl: 'https://komodo.example.com' });
    const saved = JSON.parse(await fs.readFile(saveConfigFile, 'utf8'));
    expect(saved).toEqual({
      baseUrl: 'https://komodo.example.com',
      apiKey: 'key-1234',
      apiSecret: 'secret-5678',
    });
    expect((await fs.stat(saveConfigFile)).mode & 0o077).toBe(0);
  });

  it('keeps stored secrets when a patch omits them', async () => {
    process.env.OPENCHAMBER_KOMODO_CONFIG = saveConfigFile;
    await fs.writeFile(
      saveConfigFile,
      JSON.stringify({ baseUrl: 'https://komodo.example.com', apiKey: 'key-1234', apiSecret: 'secret-5678' }),
      'utf8',
    );

    const res = await call({
      headers: authHeaders,
      url: '/config',
      method: 'POST',
      body: JSON.stringify({ baseUrl: 'http://other-host:9120' }),
    });

    expect(res.status).toBe(200);
    const saved = JSON.parse(await fs.readFile(saveConfigFile, 'utf8'));
    expect(saved).toEqual({
      baseUrl: 'http://other-host:9120',
      apiKey: 'key-1234',
      apiSecret: 'secret-5678',
    });
  });

  it('rejects an invalid config patch without writing a file', async () => {
    process.env.OPENCHAMBER_KOMODO_CONFIG = invalidSaveConfigFile;

    const res = await call({
      headers: authHeaders,
      url: '/config',
      method: 'POST',
      body: JSON.stringify({ baseUrl: 'ftp://komodo.example.com', apiKey: 'k', apiSecret: 's' }),
    });

    expect(res.status).toBe(400);
    expect(JSON.parse(res.body).error).toContain('http or https');
    await expect(fs.stat(invalidSaveConfigFile)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('rejects a non-string config field', async () => {
    const res = await call({
      headers: authHeaders,
      url: '/config',
      method: 'POST',
      body: JSON.stringify({ baseUrl: 42 }),
    });
    expect(res.status).toBe(400);
    expect(JSON.parse(res.body).error).toContain('baseUrl must be a string');
  });

  it('requires the bearer token on /config', async () => {
    const res = await call({
      url: '/config',
      method: 'POST',
      body: JSON.stringify({ baseUrl: 'https://komodo.example.com' }),
    });
    expect(res.status).toBe(401);
  });

  it('rejects a non-POST /project', async () => {
    const res = await call({ headers: authHeaders, url: '/project', method: 'GET' });
    expect(res.status).toBe(405);
  });

  it('requires the bearer token on /project', async () => {
    const res = await call({
      url: '/project',
      method: 'POST',
      body: JSON.stringify({ directory: plainProjectDir }),
    });
    expect(res.status).toBe(401);
  });

  it('rejects a /project body without a directory', async () => {
    const res = await call({
      headers: authHeaders,
      url: '/project',
      method: 'POST',
      body: JSON.stringify({ nope: true }),
    });
    expect(res.status).toBe(400);
    expect(JSON.parse(res.body)).toEqual({ error: 'invalid-body' });
  });

  it('rejects a relative or missing directory', async () => {
    const relative = await call({
      headers: authHeaders,
      url: '/project',
      method: 'POST',
      body: JSON.stringify({ directory: 'relative/path' }),
    });
    expect(relative.status).toBe(400);
    expect(JSON.parse(relative.body).error).toBe('invalid-directory');

    const missing = await call({
      headers: authHeaders,
      url: '/project',
      method: 'POST',
      body: JSON.stringify({ directory: path.join(dir, 'does-not-exist') }),
    });
    expect(missing.status).toBe(400);
    expect(JSON.parse(missing.body).error).toBe('invalid-directory');
  });

  it('rejects a path that is not a directory', async () => {
    const res = await call({
      headers: authHeaders,
      url: '/project',
      method: 'POST',
      body: JSON.stringify({ directory: validConfigFile }),
    });
    expect(res.status).toBe(400);
    expect(JSON.parse(res.body).error).toBe('invalid-directory');
  });

  it('reports a non-git directory as isGit:false', async () => {
    const res = await call({
      headers: authHeaders,
      url: '/project',
      method: 'POST',
      body: JSON.stringify({ directory: plainProjectDir }),
    });
    expect(res.status).toBe(200);
    const body = JSON.parse(res.body) as { isGit: boolean; remotes: unknown[] };
    expect(body.isGit).toBe(false);
    expect(body.remotes).toEqual([]);
  });

  it.skipIf(!HAS_GIT)('reads the root, common dir, branch and remotes of a git repo', async () => {
    const res = await call({
      headers: authHeaders,
      url: '/project',
      method: 'POST',
      body: JSON.stringify({ directory: gitRepoDir }),
    });
    expect(res.status).toBe(200);
    const body = JSON.parse(res.body) as {
      isGit: boolean;
      root: string;
      commonDir: string;
      branch: string | null;
      remotes: Array<{ name: string; url: string }>;
    };
    expect(body.isGit).toBe(true);
    expect(body.root).toBe(gitRepoRoot);
    expect(path.isAbsolute(body.commonDir)).toBe(true);
    expect(body.remotes).toEqual([
      { name: 'origin', url: 'git@giteassh.buzzbee.dev:BuzzbeeSCD/astrolabe.git' },
    ]);
    // A fresh repo's branch name depends on the host's init.defaultBranch.
    expect(body.branch === null || typeof body.branch === 'string').toBe(true);
  });

  it('narrows a ListUpdates query to the target fields', () => {
    expect(
      normalizeParams('ListUpdates', {
        query: { 'target.type': 'Build', 'target.id': 'b1', $where: 'sleep(1)' },
        page: 2,
      }),
    ).toEqual({
      limit: 100,
      query: { 'target.type': 'Build', 'target.id': 'b1' },
      page: 2,
    });
  });

  it('drops a ListUpdates query without a type and id', () => {
    expect(normalizeParams('ListUpdates', { query: { $where: '1' } })).toEqual({
      limit: 100,
      page: 0,
    });
  });
});
