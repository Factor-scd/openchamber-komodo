import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ConfigError,
  configPath,
  loadConfig,
  mergeConfig,
  validateConfig,
  writeConfig,
} from '../lib/config.ts';

let dir: string;
let file: string;

const writeRawConfig = async (contents: string): Promise<void> => {
  await fs.writeFile(file, contents, 'utf8');
};

beforeAll(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'komodo-config-'));
  file = path.join(dir, 'config.json');
  process.env.OPENCHAMBER_KOMODO_CONFIG = file;
});

afterAll(async () => {
  delete process.env.OPENCHAMBER_KOMODO_CONFIG;
  await fs.rm(dir, { recursive: true, force: true });
});

beforeEach(async () => {
  await fs.rm(file, { force: true });
});

describe('configPath', () => {
  it('honours OPENCHAMBER_KOMODO_CONFIG', () => {
    expect(configPath()).toBe(file);
  });

  it('defaults to ~/.config/openchamber-komodo/config.json', () => {
    const saved = process.env.OPENCHAMBER_KOMODO_CONFIG;
    delete process.env.OPENCHAMBER_KOMODO_CONFIG;
    expect(configPath()).toBe(path.join(os.homedir(), '.config', 'openchamber-komodo', 'config.json'));
    process.env.OPENCHAMBER_KOMODO_CONFIG = saved;
  });
});

describe('loadConfig', () => {
  it('reports a missing file as config-missing', async () => {
    await expect(loadConfig()).rejects.toMatchObject({ code: 'config-missing' });
    await expect(loadConfig()).rejects.toBeInstanceOf(ConfigError);
  });

  it('reports malformed JSON as config-parse', async () => {
    await writeRawConfig('{ "baseUrl": ');
    await expect(loadConfig()).rejects.toMatchObject({ code: 'config-parse' });
  });

  it('reports an unreadable path as config-unreadable', async () => {
    process.env.OPENCHAMBER_KOMODO_CONFIG = dir;
    try {
      await expect(loadConfig()).rejects.toMatchObject({ code: 'config-unreadable' });
    } finally {
      process.env.OPENCHAMBER_KOMODO_CONFIG = file;
    }
  });

  it('rejects missing fields as config-invalid', async () => {
    await writeRawConfig(JSON.stringify({ baseUrl: 'https://komodo.example.com' }));
    await expect(loadConfig()).rejects.toMatchObject({ code: 'config-invalid' });
  });

  it('rejects empty fields as config-invalid', async () => {
    await writeRawConfig(JSON.stringify({ baseUrl: 'https://komodo.example.com', apiKey: '', apiSecret: 'secret' }));
    await expect(loadConfig()).rejects.toMatchObject({ code: 'config-invalid' });
  });

  it('rejects a non-http baseUrl as config-invalid', async () => {
    await writeRawConfig(JSON.stringify({ baseUrl: 'ftp://komodo.example.com', apiKey: 'key', apiSecret: 'secret' }));
    await expect(loadConfig()).rejects.toMatchObject({ code: 'config-invalid' });
  });

  it('rejects a trailing-slash baseUrl as config-invalid', async () => {
    await writeRawConfig(JSON.stringify({ baseUrl: 'https://komodo.example.com/', apiKey: 'key', apiSecret: 'secret' }));
    await expect(loadConfig()).rejects.toMatchObject({ code: 'config-invalid' });
  });

  it('returns a parsed config for a valid file', async () => {
    await writeRawConfig(JSON.stringify({ baseUrl: 'https://komodo.example.com', apiKey: 'key-1234', apiSecret: 'secret-5678' }));
    await expect(loadConfig()).resolves.toEqual({
      baseUrl: 'https://komodo.example.com',
      apiKey: 'key-1234',
      apiSecret: 'secret-5678',
    });
  });
});

describe('validateConfig', () => {
  it('trims whitespace from URLs and keys', () => {
    expect(
      validateConfig({
        baseUrl: '  https://komodo.example.com  ',
        apiKey: '  key-1234  ',
        apiSecret: '  secret-5678  ',
      }),
    ).toEqual({
      baseUrl: 'https://komodo.example.com',
      apiKey: 'key-1234',
      apiSecret: 'secret-5678',
    });
  });
});

describe('mergeConfig', () => {
  const existing = {
    baseUrl: 'https://komodo.example.com',
    apiKey: 'key-1234',
    apiSecret: 'secret-5678',
  };

  it('keeps stored credentials when the patch leaves them blank', () => {
    expect(mergeConfig(existing, { baseUrl: 'http://new-host:9120' })).toEqual({
      baseUrl: 'http://new-host:9120',
      apiKey: 'key-1234',
      apiSecret: 'secret-5678',
    });
  });

  it('rotates one half of the pair without touching the other', () => {
    expect(mergeConfig(existing, { apiKey: 'key-new' })).toEqual({
      baseUrl: 'https://komodo.example.com',
      apiKey: 'key-new',
      apiSecret: 'secret-5678',
    });
  });

  it('requires a full pair on a first save', () => {
    expect(() => mergeConfig(null, { baseUrl: 'https://komodo.example.com' })).toThrow(ConfigError);
  });
});

describe('writeConfig', () => {
  it('writes a pretty-printed file and tightens it to 0600', async () => {
    await writeConfig({
      baseUrl: 'https://komodo.example.com',
      apiKey: 'key-1234',
      apiSecret: 'secret-5678',
    });

    const raw = await fs.readFile(file, 'utf8');
    expect(raw.endsWith('\n')).toBe(true);
    expect(JSON.parse(raw)).toEqual({
      baseUrl: 'https://komodo.example.com',
      apiKey: 'key-1234',
      apiSecret: 'secret-5678',
    });
    const stat = await fs.stat(file);
    expect(stat.mode & 0o777).toBe(0o600);
  });

  it('creates the parent directory', async () => {
    const nested = path.join(dir, 'nested', 'config.json');
    process.env.OPENCHAMBER_KOMODO_CONFIG = nested;
    try {
      await writeConfig({
        baseUrl: 'https://komodo.example.com',
        apiKey: 'key',
        apiSecret: 'secret',
      });
      expect((await fs.stat(path.dirname(nested))).isDirectory()).toBe(true);
      expect((await loadConfig()).baseUrl).toBe('https://komodo.example.com');
    } finally {
      process.env.OPENCHAMBER_KOMODO_CONFIG = file;
    }
  });

  it('leaves no temporary file behind', async () => {
    await writeConfig({
      baseUrl: 'https://komodo.example.com',
      apiKey: 'key',
      apiSecret: 'secret',
    });
    const entries = await fs.readdir(dir);
    expect(entries.filter((entry) => entry.includes('.tmp-'))).toEqual([]);
  });
});
