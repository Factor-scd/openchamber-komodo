import { promises as fs } from 'node:fs';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import type { ConfigErrorCode, KomodoConfig, KomodoConfigPatch } from './types.ts';

/** Typed error thrown by {@link loadConfig} and {@link mergeConfig}. */
export class ConfigError extends Error {
  readonly code: ConfigErrorCode;

  constructor(code: ConfigErrorCode, message: string) {
    super(message);
    this.name = 'ConfigError';
    this.code = code;
  }
}

/**
 * Absolute path to the config file. `OPENCHAMBER_KOMODO_CONFIG` overrides the
 * default location (used by tests and by operators who keep the file elsewhere).
 */
export const configPath = (): string => {
  const override = process.env.OPENCHAMBER_KOMODO_CONFIG?.trim();
  if (override) return override;
  return path.join(os.homedir(), '.config', 'openchamber-komodo', 'config.json');
};

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0;

/** Validate a parsed config object; throws {@link ConfigError} `config-invalid`. */
export const validateConfig = (value: unknown): KomodoConfig => {
  if (typeof value !== 'object' || value === null) {
    throw new ConfigError('config-invalid', 'config must be a JSON object');
  }

  const { baseUrl, apiKey, apiSecret } = value as Record<string, unknown>;

  if (!isNonEmptyString(baseUrl)) {
    throw new ConfigError('config-invalid', 'baseUrl must be a non-empty string');
  }
  const url = baseUrl.trim();
  if (url.endsWith('/')) {
    throw new ConfigError('config-invalid', 'baseUrl must not end with a trailing slash');
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new ConfigError('config-invalid', `baseUrl is not a valid URL: ${url}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ConfigError('config-invalid', `baseUrl must use http or https, got ${parsed.protocol}`);
  }

  if (!isNonEmptyString(apiKey)) {
    throw new ConfigError('config-invalid', 'apiKey must be a non-empty string');
  }
  if (!isNonEmptyString(apiSecret)) {
    throw new ConfigError('config-invalid', 'apiSecret must be a non-empty string');
  }

  return { baseUrl: url, apiKey: apiKey.trim(), apiSecret: apiSecret.trim() };
};

/**
 * Merge a submitted patch over the stored config. Blank or absent fields keep
 * the stored value, so the settings form can rotate one half of the key pair
 * without the panel ever reading the other half.
 */
export const mergeConfig = (
  existing: KomodoConfig | null,
  patch: KomodoConfigPatch,
): KomodoConfig =>
  validateConfig({
    baseUrl: isNonEmptyString(patch.baseUrl) ? patch.baseUrl : existing?.baseUrl,
    apiKey: isNonEmptyString(patch.apiKey) ? patch.apiKey : existing?.apiKey,
    apiSecret: isNonEmptyString(patch.apiSecret) ? patch.apiSecret : existing?.apiSecret,
  });

/** Read, parse and validate the config file. */
export const loadConfig = async (): Promise<KomodoConfig> => {
  const file = configPath();

  let raw: string;
  try {
    raw = await fs.readFile(file, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') {
      throw new ConfigError('config-missing', `No Komodo config at ${file}`);
    }
    throw new ConfigError('config-unreadable', `Could not read Komodo config at ${file}: ${String(error)}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new ConfigError('config-parse', `Komodo config at ${file} is not valid JSON: ${String(error)}`);
  }

  return validateConfig(parsed);
};

/**
 * Write the config atomically, creating the parent directory, and keep it
 * `0600`. The service owns this file; the panel never reads or writes it.
 */
export const writeConfig = async (config: KomodoConfig): Promise<void> => {
  const file = configPath();
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.tmp-${process.pid}-${randomUUID()}`;
  try {
    await fs.writeFile(temporary, `${JSON.stringify(config, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    await fs.chmod(temporary, 0o600).catch(() => {
      // Filesystems without POSIX modes still get the write.
    });
    await fs.rename(temporary, file);
  } finally {
    await fs.rm(temporary, { force: true }).catch(() => {
      // Already renamed on success.
    });
  }
};
