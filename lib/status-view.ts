// View models for the Komodo Work Status section.
//
// Pure: takes the list items and the ranked project rows, returns what the
// frame should draw. Kept out of `status/main.ts` so the verdict, the row
// detail lines and the agent summary can be tested without a DOM.

import { PROJECT_ACTIONS, type ActionSpec } from './actions.ts';
import {
  badgeToneForState,
  formatRelativeTime,
  formatVersion,
  resourceUrl,
  type PanelTone,
} from './panel-logic.ts';
import type { ProjectRow, ProjectMatchSource } from './project-match.ts';
import type { PinKind } from './pins.ts';
import type {
  BuildListItem,
  DeploymentListItem,
  RepoListItem,
  StackListItem,
} from './types.ts';

/** How many rows the section draws before folding the rest behind "+N more". */
export const VISIBLE_ROWS = 4;

export type ProjectLists = {
  stacks?: readonly StackListItem[] | null;
  builds?: readonly BuildListItem[] | null;
  repos?: readonly RepoListItem[] | null;
  deployments?: readonly DeploymentListItem[] | null;
};

export type StatusRowView = {
  kind: PinKind;
  id: string;
  name: string;
  /** Fixed label for the kind, e.g. `stack`. */
  kindLabel: string;
  state: string;
  tone: PanelTone;
  /** The one relevance line under the name. */
  detail: string;
  url: string;
  pinned: boolean;
  source: ProjectMatchSource;
  /** Pinned, but the resource is gone from Komodo (or from this page of it). */
  stale: boolean;
  /** An image / commit update is waiting. */
  updateAvailable: boolean;
  /** Forward-only actions, primary first. Empty for stale rows. */
  actions: readonly ActionSpec[];
};

const KIND_LABEL: Record<PinKind, string> = {
  stacks: 'stack',
  builds: 'build',
  repos: 'repo',
  deployments: 'deployment',
};

/** Komodo timestamps are seconds; `formatRelativeTime` wants milliseconds. */
const toMillis = (ts: number | null | undefined): number =>
  typeof ts === 'number' && Number.isFinite(ts) && ts > 0 ? (ts >= 1e12 ? ts : ts * 1000) : 0;

const relative = (ts: number | null | undefined): string => {
  const value = toMillis(ts);
  return value > 0 ? formatRelativeTime(value) : 'never';
};

const join = (parts: Array<string | null | undefined>): string =>
  parts.filter((part): part is string => typeof part === 'string' && part.trim().length > 0).join(' · ');

const hasNewCommits = (cloned: string | null | undefined, latest: string | null | undefined): boolean =>
  typeof cloned === 'string' && typeof latest === 'string' && cloned.length > 0 && latest.length > 0 && cloned !== latest;

/** Detail line + update flag for one matched resource. */
const describe = (
  row: ProjectRow,
  lists: ProjectLists,
): { state: string; detail: string; updateAvailable: boolean; stale: boolean } => {
  switch (row.kind) {
    case 'stacks': {
      if (lists.stacks === null) {
        return { state: '', detail: 'Could not read stacks', updateAvailable: false, stale: false };
      }
      const item = (lists.stacks ?? []).find((entry) => entry.id === row.id);
      if (!item) return { state: '', detail: 'No longer in Komodo', updateAvailable: false, stale: true };
      const info = item.info;
      const updates = (info?.services ?? []).filter((service) => service.update_available).length;
      return {
        state: info?.state ?? 'unknown',
        detail:
          join([
            info?.server_name ?? info?.swarm_name ?? null,
            `${info?.services?.length ?? 0} services`,
            updates > 0 ? `${updates} image update${updates === 1 ? '' : 's'}` : null,
          ]) || 'No server reported',
        updateAvailable: updates > 0,
        stale: false,
      };
    }
    case 'builds': {
      if (lists.builds === null) {
        return { state: '', detail: 'Could not read builds', updateAvailable: false, stale: false };
      }
      const item = (lists.builds ?? []).find((entry) => entry.id === row.id);
      if (!item) return { state: '', detail: 'No longer in Komodo', updateAvailable: false, stale: true };
      const info = item.info;
      const behind = hasNewCommits(info?.built_hash, info?.latest_hash);
      return {
        state: info?.state ?? 'unknown',
        detail:
          join([
            info?.version ? `v${formatVersion(info.version)}` : null,
            info?.last_built_at ? `built ${relative(info.last_built_at)}` : 'never built',
            behind ? 'new commits' : null,
          ]) || 'No build reported',
        updateAvailable: behind,
        stale: false,
      };
    }
    case 'repos': {
      if (lists.repos === null) {
        return { state: '', detail: 'Could not read repos', updateAvailable: false, stale: false };
      }
      const item = (lists.repos ?? []).find((entry) => entry.id === row.id);
      if (!item) return { state: '', detail: 'No longer in Komodo', updateAvailable: false, stale: true };
      const info = item.info;
      const behind = hasNewCommits(info?.cloned_hash, info?.latest_hash);
      return {
        state: info?.state ?? 'unknown',
        detail:
          join([
            info?.server_name ?? null,
            info?.last_pulled_at ? `pulled ${relative(info.last_pulled_at)}` : 'never pulled',
            behind ? 'new commits' : null,
          ]) || 'No working copy reported',
        updateAvailable: behind,
        stale: false,
      };
    }
    case 'deployments': {
      if (lists.deployments === null) {
        return { state: '', detail: 'Could not read deployments', updateAvailable: false, stale: false };
      }
      const item = (lists.deployments ?? []).find((entry) => entry.id === row.id);
      if (!item) return { state: '', detail: 'No longer in Komodo', updateAvailable: false, stale: true };
      const info = item.info;
      return {
        state: info?.state ?? 'unknown',
        detail: join([info?.server_name ?? null, info?.image ?? null]) || 'No server reported',
        updateAvailable: info?.update_available === true,
        stale: false,
      };
    }
  }
};

/** Turn ranked rows into drawable rows, in ranked order. */
export const buildStatusRows = (
  rows: readonly ProjectRow[],
  lists: ProjectLists,
  baseUrl: string | null | undefined,
): StatusRowView[] =>
  rows.map((row) => {
    const described = describe(row, lists);
    return {
      kind: row.kind,
      id: row.id,
      name: row.name,
      kindLabel: KIND_LABEL[row.kind],
      state: described.state,
      tone: described.stale ? 'warning' : badgeToneForState(described.state),
      detail: described.detail,
      url: resourceUrl(baseUrl, row.kind, row.name),
      pinned: row.pinned,
      source: row.source,
      stale: described.stale,
      updateAvailable: described.updateAvailable,
      actions: described.stale ? [] : PROJECT_ACTIONS[row.kind],
    };
  });

export type ProjectVerdict = { text: string; tone: PanelTone };

/** One sentence for the state of the project's resources. */
export const projectVerdict = (
  rows: readonly StatusRowView[],
  options: { incomplete?: boolean } = {},
): ProjectVerdict => {
  if (rows.length === 0) {
    return options.incomplete
      ? { text: 'Komodo data could not be read, so nothing could be matched.', tone: 'warning' }
      : { text: 'No Komodo resource is linked to this project yet.', tone: 'neutral' };
  }

  const stale = rows.find((row) => row.stale);
  if (stale) return { text: `${stale.name} is pinned but no longer in Komodo.`, tone: 'warning' };

  const failed = rows.find((row) => row.tone === 'error');
  if (failed) return { text: `${failed.name} is ${failed.state || 'failing'}.`, tone: 'error' };

  const warning = rows.find((row) => row.tone === 'warning');
  if (warning) return { text: `${warning.name} needs attention (${warning.state}).`, tone: 'warning' };

  if (options.incomplete) {
    return { text: 'Some Komodo data could not be read; the picture is incomplete.', tone: 'warning' };
  }

  const updates = rows.filter((row) => row.updateAvailable);
  if (updates.length === 1) return { text: `An update is waiting for ${updates[0]!.name}.`, tone: 'info' };
  if (updates.length > 1) return { text: `${updates.length} resources have updates waiting.`, tone: 'info' };

  return { text: 'Project resources look healthy.', tone: 'success' };
};

/** Short tag for how the project's resources were found. */
export const projectSourceTag = (
  rows: readonly StatusRowView[],
  hasGit: boolean,
): { label: string; tone: PanelTone } => {
  if (rows.some((row) => row.pinned)) return { label: 'pinned', tone: 'primary' };
  if (rows.some((row) => row.source === 'repo')) return { label: 'repo match', tone: 'success' };
  if (rows.some((row) => row.source === 'name')) return { label: 'name match', tone: 'warning' };
  return { label: hasGit ? 'no match' : 'no git', tone: 'neutral' };
};

/** Plain-text project summary for the chat composer. */
export const projectSummaryText = (input: {
  label: string;
  branch: string | null;
  rows: readonly StatusRowView[];
  verdict: ProjectVerdict;
}): string => {
  const lines: string[] = [`Komodo project: ${input.label}${input.branch ? ` (branch ${input.branch})` : ''}`];
  if (input.rows.length === 0) {
    lines.push('No Komodo resource is linked to this project.');
    return lines.join('\n');
  }
  lines.push(`Linked resources: ${input.rows.length}`);
  for (const row of input.rows) {
    const state = row.stale ? 'missing' : row.state || 'unknown';
    lines.push(`${row.kindLabel} ${row.name} — ${state} — ${row.detail}`);
  }
  lines.push(`Verdict: ${input.verdict.text}`);
  return lines.join('\n');
};
