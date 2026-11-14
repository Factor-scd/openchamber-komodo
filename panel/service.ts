// Panel-side wrapper around `host.serviceRequest`.
//
// Every call goes through one place so the views see typed `PanelError`s
// instead of raw `HostRequestError`s or unparsed HTTP bodies. The host attaches
// the bearer token; this module never sees the Komodo API key.

import { HostRequestError, type HostClient } from '@openchamber/sdk';
import { HOST_REJECTED_MESSAGE } from '../lib/panel-logic.ts';
import type { KomodoConfigPatch, ProjectDetection, ServiceStatus } from '../lib/types.ts';

/** A service call failure the panel can render (and branch on by `code`). */
export class PanelError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'PanelError';
    this.code = code;
  }
}

/** Human-readable text for the host error codes a panel can realistically hit. */
const CODE_MESSAGES: Readonly<Record<string, string>> = {
  NO_SERVICE: 'Approve the local Komodo service in Settings → Extensions, then reopen this panel.',
  NOT_GRANTED: 'This panel is missing a permission. Re-approve the extension in Settings → Extensions.',
  BAD_PATH: 'The config path is not allowed by the extension manifest.',
  HOST_TIMEOUT: 'The OpenChamber host did not answer in time. Try again.',
  HOST_UNAVAILABLE: 'OpenChamber is not reachable. Reopen the panel.',
  HOST_REJECTED: HOST_REJECTED_MESSAGE,
  DISCONNECTED: 'The OpenChamber connection dropped. Reopen the panel.',
  DISABLED: 'This extension is disabled. Enable it in Settings → Extensions.',
  SERVICE_FAILED: 'The local Komodo service failed to start. Check Settings → Extensions.',
  DENIED: 'The host denied that request.',
  UNSUPPORTED: 'This OpenChamber build does not support that request.',
};

/** Turn any thrown value into a `PanelError` with a readable message. */
export const toPanelError = (error: unknown): PanelError => {
  if (error instanceof PanelError) return error;
  if (error instanceof HostRequestError) {
    return new PanelError(error.code, CODE_MESSAGES[error.code] ?? error.message);
  }
  return new PanelError('unknown', error instanceof Error ? error.message : String(error));
};

/** Text for a banner or a toast; never empty. */
export const describeError = (error: unknown): string =>
  error instanceof PanelError ? error.message : toPanelError(error).message;

export type RpcResult<T> = { data: T; truncated: boolean };

export type ServiceApi = {
  status: () => Promise<ServiceStatus>;
  read: <T = unknown>(name: string, params?: Record<string, unknown>) => Promise<RpcResult<T>>;
  execute: <T = unknown>(name: string, params?: Record<string, unknown>) => Promise<RpcResult<T>>;
  /** Read-only git facts for a project directory (see the service's `/project`). */
  project: (directory: string) => Promise<ProjectDetection>;
  /** Save credentials through the service; blank fields keep the stored value. */
  saveConfig: (patch: KomodoConfigPatch) => Promise<{ baseUrl: string }>;
};

const parseBody = (body: string): unknown => {
  if (!body.trim()) return null;
  try {
    return JSON.parse(body) as unknown;
  } catch {
    throw new PanelError('bad-response', 'The Komodo service returned a non-JSON response.');
  }
};

const errorFromBody = (body: unknown, status: number): string => {
  if (body && typeof body === 'object') {
    const message = (body as { error?: unknown }).error;
    if (typeof message === 'string' && message.trim()) return message;
  }
  return `Komodo service error (HTTP ${status}).`;
};

export const createService = (host: HostClient): ServiceApi => {
  const request = async (
    method: 'GET' | 'POST',
    path: string,
    payload?: unknown,
  ): Promise<unknown> => {
    let result: { status: number; body: string };
    try {
      result = await host.serviceRequest({
        method,
        path,
        ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
      });
    } catch (error) {
      throw toPanelError(error);
    }

    const body = parseBody(result.body);
    if (result.status >= 400) {
      throw new PanelError(`service-${result.status}`, errorFromBody(body, result.status));
    }
    return body;
  };

  const rpc = async <T>(
    bucket: 'read' | 'execute',
    name: string,
    params?: Record<string, unknown>,
  ): Promise<RpcResult<T>> => {
    const body = await request('POST', '/rpc', { bucket, name, params: params ?? {} });
    if (!body || typeof body !== 'object') {
      throw new PanelError('bad-response', `The Komodo service returned no data for ${name}.`);
    }
    const payload = body as { data?: unknown; truncated?: unknown };
    return { data: payload.data as T, truncated: payload.truncated === true };
  };

  return {
    status: async () => {
      const body = await request('GET', '/status');
      if (!body || typeof body !== 'object') {
        throw new PanelError('bad-response', 'The Komodo service returned no status.');
      }
      return body as ServiceStatus;
    },
    read: (name, params) => rpc('read', name, params),
    execute: (name, params) => rpc('execute', name, params),
    project: async (directory) => {
      const body = await request('POST', '/project', { directory });
      if (!body || typeof body !== 'object' || typeof (body as ProjectDetection).isGit !== 'boolean') {
        throw new PanelError('bad-response', 'The Komodo service returned no project details.');
      }
      return body as ProjectDetection;
    },
    saveConfig: async (patch) => {
      const body = await request('POST', '/config', patch);
      if (!body || typeof body !== 'object' || typeof (body as { baseUrl?: unknown }).baseUrl !== 'string') {
        throw new PanelError('bad-response', 'The Komodo service did not confirm the saved config.');
      }
      return { baseUrl: (body as { baseUrl: string }).baseUrl };
    },
  };
};
