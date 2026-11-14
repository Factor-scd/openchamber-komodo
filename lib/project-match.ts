// Project → Komodo resource matching.
//
// Pure and DOM-free so the panel, the status frame and `bun test` can all use
// it. The only runtime import is `matchDeploymentToStack` from `panel-logic`
// (Komodo gives a deployment no stack id, so the name prefix is the only
// signal); everything else is local.
//
// Evidence, weakest to strongest:
//   name     — the resource is called the repo or the checkout folder
//   relation — a deployment of a matched stack, or of a matched build
//   repo     — the resource's `repo` path equals a git remote's `owner/repo`
//   pin      — the user said so
//
// Host names are compared only as a confidence bonus: a Gitea instance is
// routinely reachable as `git.example.com` over HTTPS and `gitssh.example.com`
// over SSH, and Komodo stores the former while the checkout uses the latter.

import { matchDeploymentToStack } from './panel-logic.ts';
import type { PinKind, ProjectPin } from './pins.ts';
import type {
  BuildListItem,
  DeploymentListItem,
  ProjectDetection,
  RepoListItem,
  StackListItem,
} from './types.ts';

const PIN_KINDS: readonly PinKind[] = ['stacks', 'builds', 'repos', 'deployments'];

const isPinKind = (value: unknown): value is PinKind =>
  typeof value === 'string' && (PIN_KINDS as readonly string[]).includes(value);

export type ParsedRemote = {
  host: string;
  /** Lower-case `owner/repo`, used for comparison. */
  path: string;
  /** The path as written, for display. */
  displayPath: string;
};

export type ProjectRemoteRef = ParsedRemote & {
  name: string;
  url: string;
  origin: boolean;
};

/** Where a row's evidence came from. */
export type ProjectMatchSource = 'pin' | 'repo' | 'relation' | 'name';

/** One resource belonging to the project. */
export type ProjectRow = {
  kind: PinKind;
  id: string;
  name: string;
  source: ProjectMatchSource;
  pinned: boolean;
  /** Higher wins; pin order is encoded so pins keep their order. */
  score: number;
};

export type ProjectMatchInput = {
  detection?: ProjectDetection | null;
  directory?: string | null;
  pins?: readonly ProjectPin[] | null;
  stacks?: readonly StackListItem[] | null;
  builds?: readonly BuildListItem[] | null;
  repos?: readonly RepoListItem[] | null;
  deployments?: readonly DeploymentListItem[] | null;
};

const REPO_MATCH = 100;
const HOST_BONUS = 10;
const ORIGIN_BONUS = 5;
const RELATION_MATCH = 50;
const BUILD_RELATION_MATCH = 55;
const NAME_MATCH = 40;
const PIN_BASE = 10_000;

const KIND_ORDER: Record<PinKind, number> = { stacks: 0, builds: 1, deployments: 2, repos: 3 };

const trimSlashes = (value: string): string => value.replace(/^\/+/, '').replace(/\/+$/, '');

/** `owner/repo` as written, without `.git`, query or hash. */
const cleanRemotePath = (value: string): string => {
  let path = value.trim();
  const cut = path.search(/[?#]/);
  if (cut >= 0) path = path.slice(0, cut);
  path = trimSlashes(path);
  path = path.replace(/\.git$/i, '');
  return trimSlashes(path);
};

/** `owner/repo`, lower-case, without `.git`, query or hash. */
export const normalizeRepoKey = (value: string | null | undefined): string => {
  if (typeof value !== 'string') return '';
  return cleanRemotePath(value).toLowerCase();
};

/** Last path segment of an `owner/repo` value. */
export const repoBasename = (value: string | null | undefined): string => {
  const key = normalizeRepoKey(value);
  if (!key) return '';
  const parts = key.split('/');
  return parts[parts.length - 1] ?? '';
};

/**
 * Parse a git remote URL into `{ host, path }`. Handles `https://`, `ssh://`
 * (with a port) and the scp-like `user@host:owner/repo` form. Returns `null`
 * for local paths and anything unrecognisable.
 */
export const parseRemoteUrl = (raw: string | null | undefined): ParsedRemote | null => {
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  if (!value) return null;
  // Windows paths and stray backslashes are never git remotes we can use.
  if (value.includes('\\')) return null;

  if (value.includes('://')) {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      return null;
    }
    const host = url.hostname.toLowerCase();
    const displayPath = cleanRemotePath(url.pathname);
    if (!host || !displayPath) return null;
    return { host, displayPath, path: displayPath.toLowerCase() };
  }

  // scp-like: [user@]host:path. A single-character host is a Windows drive.
  const match = /^(?:[^@/\s]+@)?([^:/\s]+):(.+)$/.exec(value);
  if (!match) return null;
  const host = (match[1] ?? '').toLowerCase();
  const displayPath = cleanRemotePath(match[2] ?? '');
  if (host.length < 2 || !displayPath) return null;
  return { host, displayPath, path: displayPath.toLowerCase() };
};

/** Parsed remotes for a detection, dropping URLs git accepts but we cannot read. */
export const projectRemotes = (detection: ProjectDetection | null | undefined): ProjectRemoteRef[] => {
  if (!detection || !Array.isArray(detection.remotes)) return [];
  const remotes: ProjectRemoteRef[] = [];
  for (const remote of detection.remotes) {
    if (!remote || typeof remote.name !== 'string' || typeof remote.url !== 'string') continue;
    const parsed = parseRemoteUrl(remote.url);
    if (!parsed) continue;
    remotes.push({
      name: remote.name,
      url: remote.url,
      host: parsed.host,
      path: parsed.path,
      displayPath: parsed.displayPath,
      origin: remote.name === 'origin',
    });
  }
  return remotes;
};

/**
 * Directory the extension keys a project by: the shared git common dir (so a
 * worktree and its main checkout share pins), then the repo root, then the
 * directory the host handed us.
 */
export const projectKeyOf = (input: {
  detection?: ProjectDetection | null;
  directory?: string | null;
}): string | null => {
  const detection = input.detection ?? null;
  const candidates = [
    detection?.commonDir,
    detection?.root,
    detection?.directory,
    input.directory,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) {
      return candidate.trim().replace(/\\/g, '/').replace(/\/+$/, '');
    }
  }
  return null;
};

/** Names that count as a name match: the checkout folder and each repo basename. */
export const projectNameCandidates = (
  detection: ProjectDetection | null | undefined,
  directory: string | null | undefined,
): Set<string> => {
  const names = new Set<string>();
  const folder = typeof directory === 'string' ? repoBasename(directory.replace(/\\/g, '/')) : '';
  if (folder) names.add(folder);
  for (const remote of projectRemotes(detection)) {
    const base = repoBasename(remote.path);
    if (base) names.add(base);
  }
  return names;
};

/** Score of an `owner/repo` path against the project's remotes, or `null`. */
export const scoreRepoPath = (
  repo: string | null | undefined,
  provider: string | null | undefined,
  remotes: readonly ProjectRemoteRef[],
): number | null => {
  const key = normalizeRepoKey(repo);
  if (!key || remotes.length === 0) return null;
  const host = typeof provider === 'string' ? provider.trim().toLowerCase() : '';
  let best: number | null = null;
  for (const remote of remotes) {
    if (remote.path !== key) continue;
    let score = REPO_MATCH;
    if (host && host === remote.host) score += HOST_BONUS;
    if (remote.origin) score += ORIGIN_BONUS;
    best = best === null ? score : Math.max(best, score);
  }
  return best;
};

type Candidate = {
  kind: PinKind;
  id: string;
  name: string;
  source: ProjectMatchSource;
  score: number;
};

const nameOf = (item: { name?: unknown }): string =>
  typeof item.name === 'string' ? item.name.trim() : '';

const idOf = (item: { id?: unknown }): string =>
  typeof item.id === 'string' ? item.id.trim() : '';

/**
 * Rank every Komodo resource that belongs to the project. Pinned resources are
 * always included (even if deleted from Komodo, so the user can unpin them)
 * and sort first; the rest are ordered by evidence strength, then kind, then
 * name.
 */
export const matchProjectResources = (input: ProjectMatchInput): ProjectRow[] => {
  const detection = input.detection ?? null;
  const remotes = projectRemotes(detection);
  const names = projectNameCandidates(detection, input.directory);
  const stacks = input.stacks ?? [];
  const builds = input.builds ?? [];
  const repos = input.repos ?? [];
  const deployments = input.deployments ?? [];

  const repoScoreById = new Map<string, number>();
  for (const repo of repos) {
    const id = idOf(repo);
    if (!id) continue;
    const score = scoreRepoPath(repo.info?.repo, repo.info?.git_provider, remotes);
    if (score !== null) repoScoreById.set(id, score);
  }

  const candidates: Candidate[] = [];
  const push = (candidate: Candidate): void => {
    if (!candidate.id) return;
    candidates.push(candidate);
  };

  for (const repo of repos) {
    const id = idOf(repo);
    const name = nameOf(repo);
    const direct = scoreRepoPath(repo.info?.repo, repo.info?.git_provider, remotes);
    if (direct !== null) {
      push({ kind: 'repos', id, name, source: 'repo', score: direct });
    } else if (name && names.has(name.toLowerCase())) {
      push({ kind: 'repos', id, name, source: 'name', score: NAME_MATCH });
    }
  }

  for (const build of builds) {
    const id = idOf(build);
    const name = nameOf(build);
    const direct = scoreRepoPath(build.info?.repo, build.info?.git_provider, remotes);
    const linked = typeof build.info?.linked_repo === 'string' ? build.info.linked_repo : '';
    if (direct !== null) {
      push({ kind: 'builds', id, name, source: 'repo', score: direct });
    } else if (linked && repoScoreById.has(linked)) {
      push({ kind: 'builds', id, name, source: 'repo', score: (repoScoreById.get(linked) ?? REPO_MATCH) - 1 });
    } else if (name && names.has(name.toLowerCase())) {
      push({ kind: 'builds', id, name, source: 'name', score: NAME_MATCH });
    }
  }

  for (const stack of stacks) {
    const id = idOf(stack);
    const name = nameOf(stack);
    const direct = scoreRepoPath(stack.info?.repo, stack.info?.git_provider, remotes);
    const linked = typeof stack.info?.linked_repo === 'string' ? stack.info.linked_repo : '';
    if (direct !== null) {
      push({ kind: 'stacks', id, name, source: 'repo', score: direct });
    } else if (linked && repoScoreById.has(linked)) {
      push({ kind: 'stacks', id, name, source: 'repo', score: (repoScoreById.get(linked) ?? REPO_MATCH) - 1 });
    } else if (name && names.has(name.toLowerCase())) {
      push({ kind: 'stacks', id, name, source: 'name', score: NAME_MATCH });
    }
  }

  const matchedStackNames = candidates
    .filter((candidate) => candidate.kind === 'stacks')
    .map((candidate) => candidate.name);
  const matchedBuildIds = new Set(
    candidates.filter((candidate) => candidate.kind === 'builds').map((candidate) => candidate.id),
  );

  for (const deployment of deployments) {
    const id = idOf(deployment);
    const name = nameOf(deployment);
    const buildId = typeof deployment.info?.build_id === 'string' ? deployment.info.build_id : '';
    if (buildId && matchedBuildIds.has(buildId)) {
      push({ kind: 'deployments', id, name, source: 'relation', score: BUILD_RELATION_MATCH });
      continue;
    }
    const onStack = matchedStackNames.some((stack) => matchDeploymentToStack(deployment, stack));
    if (onStack) {
      push({ kind: 'deployments', id, name, source: 'relation', score: RELATION_MATCH });
      continue;
    }
    if (name && names.has(name.toLowerCase())) {
      push({ kind: 'deployments', id, name, source: 'name', score: NAME_MATCH });
    }
  }

  const byIdentity = new Map<string, Candidate>();
  for (const candidate of candidates) {
    const identity = `${candidate.kind}:${candidate.id}`;
    const existing = byIdentity.get(identity);
    if (!existing || candidate.score > existing.score) byIdentity.set(identity, candidate);
  }

  (input.pins ?? []).forEach((pin, index) => {
    if (!isPinKind(pin.kind) || typeof pin.id !== 'string' || !pin.id.trim()) return;
    const identity = `${pin.kind}:${pin.id}`;
    const existing = byIdentity.get(identity);
    byIdentity.set(identity, {
      kind: pin.kind,
      id: pin.id.trim(),
      // A renamed resource keeps its live name; the stored name is only the
      // fallback for a pin whose resource is gone.
      name:
        existing?.name ||
        (typeof pin.name === 'string' && pin.name.trim() ? pin.name.trim() : pin.id.trim()),
      source: 'pin',
      score: PIN_BASE - index,
    });
  });

  const rows: ProjectRow[] = [...byIdentity.values()].map((candidate) => ({
    kind: candidate.kind,
    id: candidate.id,
    name: candidate.name,
    source: candidate.source,
    pinned: candidate.source === 'pin',
    score: candidate.score,
  }));

  rows.sort((left, right) => {
    if (left.pinned !== right.pinned) return left.pinned ? -1 : 1;
    if (left.score !== right.score) return right.score - left.score;
    const kind = KIND_ORDER[left.kind] - KIND_ORDER[right.kind];
    if (kind !== 0) return kind;
    return left.name.localeCompare(right.name);
  });

  return rows;
};

/**
 * The label a project line shows: `owner/repo` of `origin` (else the first
 * readable remote), plus the checked-out branch; the folder name when there is
 * no readable remote at all.
 */
export const projectRepoLine = (
  detection: ProjectDetection | null | undefined,
  directory: string | null | undefined,
): { label: string; branch: string | null; host: string | null; url: string | null } => {
  const remotes = projectRemotes(detection);
  const chosen =
    remotes.find((remote) => remote.origin) ?? remotes[0] ?? null;
  const folder =
    typeof directory === 'string'
      ? (directory.replace(/\\/g, '/').split('/').filter(Boolean).pop() ?? '')
      : '';
  if (!chosen) {
    return {
      label: folder || 'No project',
      branch: null,
      host: null,
      url: null,
    };
  }
  return {
    label: chosen.displayPath || folder || 'No project',
    branch: typeof detection?.branch === 'string' && detection.branch.trim() ? detection.branch : null,
    host: chosen.host,
    url: chosen.url,
  };
};
