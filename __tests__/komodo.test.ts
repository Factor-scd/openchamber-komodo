import { beforeEach, describe, expect, it, mock } from 'bun:test';
import { clampResponse, createKomodoClient, KomodoError, trimLogs, trimStack } from '../lib/komodo.ts';
import type { Log } from '../lib/types.ts';

const mockFetch = mock();
globalThis.fetch = mockFetch as unknown as typeof fetch;

const response = (status: number, body?: unknown): Response =>
  ({
    status,
    ok: status >= 200 && status < 300,
    text: () =>
      Promise.resolve(body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body)),
  }) as unknown as Response;

const baseUrl = 'https://komodo.example.com';

const makeClient = () => createKomodoClient({ baseUrl, apiKey: 'key', apiSecret: 'secret' });

const firstCall = (): [string, RequestInit] => mockFetch.mock.calls[0] as [string, RequestInit];

beforeEach(() => {
  mockFetch.mockClear();
});

describe('createKomodoClient', () => {
  it('posts reads to {baseUrl}/read/{name} with auth headers and a JSON body', async () => {
    mockFetch.mockResolvedValueOnce(response(200, []));

    const client = makeClient();
    await client.read('ListStacks');

    const [url, init] = firstCall();
    expect(url).toBe(`${baseUrl}/read/ListStacks`);
    expect(init.method).toBe('POST');
    expect(init.headers).toMatchObject({
      'content-type': 'application/json',
      'X-Api-Key': 'key',
      'X-Api-Secret': 'secret',
    });
    expect(init.body).toBe('{}');
  });

  it('posts executes to {baseUrl}/execute/{name}', async () => {
    mockFetch.mockResolvedValueOnce(response(200, { ok: true }));

    const client = makeClient();
    await client.execute('DeployStack', { stack: 'rallypoint' });

    const [url, init] = firstCall();
    expect(url).toBe(`${baseUrl}/execute/DeployStack`);
    expect(JSON.parse(init.body as string)).toEqual({ stack: 'rallypoint' });
  });

  it('returns a bare array for list RPCs', async () => {
    mockFetch.mockResolvedValueOnce(response(200, [{ name: 'a' }]));
    await expect(makeClient().read('ListStacks')).resolves.toEqual([{ name: 'a' }]);
  });

  it('returns null for an empty 200 body', async () => {
    mockFetch.mockResolvedValueOnce(response(200));
    await expect(makeClient().read('GetVersion')).resolves.toBeNull();
  });

  it('throws KomodoError carrying the body error message', async () => {
    mockFetch.mockResolvedValueOnce(response(500, { error: 'boom' }));

    try {
      await makeClient().read('ListStacks');
      throw new Error('expected client to throw');
    } catch (error) {
      expect(error).toBeInstanceOf(KomodoError);
      expect((error as KomodoError).status).toBe(500);
      expect((error as KomodoError).message).toBe('boom');
      expect((error as KomodoError).body).toEqual({ error: 'boom' });
    }
  });

  it('surfaces an aborted request as an error', async () => {
    mockFetch.mockRejectedValueOnce(new DOMException('The operation was aborted.', 'AbortError'));

    let threw = false;
    try {
      await makeClient().read('ListStacks');
    } catch {
      threw = true;
    }
    expect(threw).toBe(true);
  });
});

describe('clampResponse', () => {
  it('leaves small payloads untouched', () => {
    const result = clampResponse({ name: 'stack' });
    expect(result.truncated).toBe(false);
    expect(result.data).toEqual({ name: 'stack' });
  });

  it('strips config and deployed_contents via trimStack', () => {
    const stack = {
      name: 'rallypoint',
      config: { contents: 'x' },
      deployed_contents: 'y',
      remote_contents: 'z',
      info: { state: 'Running' },
    };
    const trimmed = trimStack(stack) as Record<string, unknown>;
    expect(trimmed.config).toBeUndefined();
    expect(trimmed.deployed_contents).toBeUndefined();
    expect(trimmed.remote_contents).toBeUndefined();
    expect(trimmed.name).toBe('rallypoint');
    expect(trimmed.info).toEqual({ state: 'Running' });
  });

  it('clamps a stack payload by stripping huge keys', () => {
    const stack = {
      name: 'rallypoint',
      config: { deployed_contents: 'x'.repeat(500) },
      deployed_contents: 'y'.repeat(500),
      info: { state: 'Running' },
    };
    const result = clampResponse(stack, 50);
    expect(result.truncated).toBe(true);
    expect((result.data as Record<string, unknown>).config).toBeUndefined();
    expect((result.data as Record<string, unknown>).deployed_contents).toBeUndefined();
  });

  it('trims a 250 000-char log line to the marker length', () => {
    const log: Log = {
      stage: 'deploy',
      command: 'docker compose up',
      stdout: 'x'.repeat(250_000),
      stderr: '',
      success: true,
      start_ts: 0,
      end_ts: 0,
    };

    const direct = trimLogs([log])?.[0];
    expect(direct?.stdout.length).toBeLessThanOrEqual(200_000 + '…[truncated]'.length);
    expect(direct?.stdout.startsWith('…[truncated]')).toBe(true);

    const result = clampResponse({ logs: [log] }, 220_000);
    expect(result.truncated).toBe(true);
    const clampedLog = (result.data as { logs: Log[] }).logs[0];
    expect(clampedLog?.stdout.length).toBeLessThanOrEqual(200_000 + '…[truncated]'.length);
  });

  it('clips a huge stdout/stderr log result instead of discarding it', () => {
    const logResult = {
      stage: 'Get Stack Log',
      command: 'docker compose logs --tail 2000',
      stdout: 'a'.repeat(300_000),
      stderr: 'b'.repeat(250_000),
    };

    const trimmed = trimStack(logResult) as Record<string, unknown>;
    expect((trimmed.stdout as string).startsWith('…[truncated]')).toBe(true);
    expect((trimmed.stderr as string).startsWith('…[truncated]')).toBe(true);
    expect(trimmed.stage).toBe('Get Stack Log');

    const result = clampResponse(logResult);
    expect(result.truncated).toBe(true);
    expect(JSON.stringify(result.data).length).toBeLessThanOrEqual(500_000);
    expect((result.data as Record<string, unknown>).stdout).toBeDefined();
  });

  it('keeps the update envelope when logs push the payload over the ceiling', () => {
    const update = {
      _id: { $oid: 'u1' },
      operation: 'RunBuild',
      status: 'InProgress',
      success: false,
      logs: Array.from({ length: 8 }, (_, index) => ({
        stage: `stage-${index}`,
        command: 'npm run build',
        stdout: 'x'.repeat(300_000),
        stderr: '',
        success: true,
        start_ts: 0,
        end_ts: 0,
      })),
    };

    const result = clampResponse(update);
    expect(result.truncated).toBe(true);
    const data = result.data as Record<string, unknown>;
    expect(data.status).toBe('InProgress');
    expect(data.operation).toBe('RunBuild');
    const logs = data.logs as Array<{ stdout: string }>;
    expect(logs.length).toBe(8);
    expect(logs[0]?.stdout.length).toBeLessThan(300_000);
    expect(JSON.stringify(data).length).toBeLessThanOrEqual(500_000);
  });

  it('replaces a payload that cannot be trimmed below the ceiling', () => {
    const result = clampResponse({ blob: 'z'.repeat(500_000) });
    expect(result.truncated).toBe(true);
    expect(JSON.stringify(result.data).length).toBeLessThanOrEqual(500_000);
    expect(result.data).toEqual({
      truncated: true,
      note: 'response too large for the extension transport',
    });
  });
});
