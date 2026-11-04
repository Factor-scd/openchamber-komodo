// Komodo slash-command resolver.
//
// The host loads this hidden frame for `/stack`, `/build`, `/deploy`, `/repo`
// and `/procedure`. It resolves a name through the local service and answers
// with an attach chip; no panel is mounted and no API key reaches this frame.

import { connectHost } from '@openchamber/sdk';
import {
  buildAgentReport,
  PROVIDER_ID,
  resolveByName,
  resourceUrl,
  type KomodoResourceKind,
} from '../lib/panel-logic.ts';
import { createService, describeError } from '../panel/service.ts';
import type { ServiceStatus } from '../lib/types.ts';

const RESOLVE_TARGETS: Record<string, { kind: KomodoResourceKind; rpc: string }> = {
  stack: { kind: 'stacks', rpc: 'ListStacks' },
  build: { kind: 'builds', rpc: 'ListBuilds' },
  deploy: { kind: 'deployments', rpc: 'ListDeployments' },
  repo: { kind: 'repos', rpc: 'ListRepos' },
  procedure: { kind: 'procedures', rpc: 'ListProcedures' },
};

const host = connectHost();
const service = createService(host);

host.onResolve(async ({ command, args }) => {
  const target = RESOLVE_TARGETS[command];
  if (!target) return null;
  const query = args.trim();
  if (!query) return null;

  let status: ServiceStatus;
  try {
    status = await service.status();
  } catch (error) {
    throw new Error(`Could not reach the Komodo service: ${describeError(error)}`);
  }
  if (!status.configured) {
    throw new Error('Komodo is not configured. Open the Komodo panel and add credentials.');
  }

  const { data } = await service.read<Array<{ id?: string; name?: string }>>(target.rpc, { limit: 100 });
  const match = resolveByName(Array.isArray(data) ? data : [], query);
  if (!match || typeof match.id !== 'string') {
    throw new Error(`No Komodo ${target.kind.replace(/s$/, '')} matches “${query}”.`);
  }

  const name = typeof match.name === 'string' && match.name ? match.name : match.id;
  const url = resourceUrl(status.baseUrl, target.kind, name);
  return {
    providerId: PROVIDER_ID,
    id: match.id,
    title: name,
    url,
    text: buildAgentReport({ kind: target.kind, name, url }),
  };
});

window.addEventListener('pagehide', () => {
  host.dispose();
});
