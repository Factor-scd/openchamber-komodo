// Project pins: the Komodo resources a user attaches to one project.
//
// A pin lives in `host.storage` (no capability needed), keyed by the project's
// shared git common dir so every worktree of a repository sees the same pins.
// Nothing here touches the SDK: the panel and the status frame both import
// these helpers, and `bun test` runs them without a browser.

import { projectKeyOf } from './project-match.ts';
import type { ProjectDetection } from './types.ts';

/** Resource kinds a project can pin. Procedures and actions are shared. */
export type PinKind = 'stacks' | 'builds' | 'repos' | 'deployments';

export const PINNABLE_KINDS: readonly PinKind[] = ['stacks', 'builds', 'repos', 'deployments'];

/** One resource pinned to a project. */
export type ProjectPin = {
  kind: PinKind;
  id: string;
  name: string;
};

/** Storage shape. `key` lets a hash collision be detected and ignored. */
export type PinsRecord = {
  v: 1;
  key: string;
  pins: ProjectPin[];
};

/** Beyond this a project is not a project, it is a dashboard. */
export const MAX_PINS = 20;

const KEY_PREFIX = 'project/';

export const isPinKind = (value: unknown): value is PinKind =>
  typeof value === 'string' && (PINNABLE_KINDS as readonly string[]).includes(value);

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0;

/** FNV-1a, 32-bit. Stable across bundles and cheap enough for a storage key. */
const fnv1a = (value: string): string => {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
};

/**
 * Storage key for a project. Hashed because a path routinely exceeds the
 * 128-character key limit; the record keeps the raw key for collision checks.
 */
export const pinKey = (projectKey: string): string =>
  `${KEY_PREFIX}${fnv1a(projectKey)}-${projectKey.length.toString(36)}`;

/** Storage key for the project a detection (or bare directory) describes. */
export const pinKeyForProject = (input: {
  detection?: ProjectDetection | null;
  directory?: string | null;
}): string | null => {
  const key = projectKeyOf(input);
  return key ? pinKey(key) : null;
};

/** Read a stored pin list, dropping anything malformed. Never throws. */
export const parsePins = (value: unknown): ProjectPin[] => {
  if (!value || typeof value !== 'object') return [];
  const record = value as Partial<PinsRecord>;
  if (record.v !== 1 || !Array.isArray(record.pins)) return [];

  const seen = new Set<string>();
  const pins: ProjectPin[] = [];
  for (const entry of record.pins) {
    if (!entry || typeof entry !== 'object') continue;
    const candidate = entry as Partial<ProjectPin>;
    if (!isPinKind(candidate.kind) || !isNonEmptyString(candidate.id) || !isNonEmptyString(candidate.name)) {
      continue;
    }
    const identity = `${candidate.kind}:${candidate.id}`;
    if (seen.has(identity)) continue;
    seen.add(identity);
    pins.push({ kind: candidate.kind, id: candidate.id.trim(), name: candidate.name.trim() });
    if (pins.length >= MAX_PINS) break;
  }
  return pins;
};

/** Read a stored record for a specific project, ignoring another key's pins. */
export const parsePinsForProject = (value: unknown, projectKey: string): ProjectPin[] => {
  if (!value || typeof value !== 'object') return [];
  const record = value as Partial<PinsRecord>;
  if (record.key !== projectKey) return [];
  return parsePins(value);
};

export const serializePins = (projectKey: string, pins: ProjectPin[]): PinsRecord => ({
  v: 1,
  key: projectKey,
  pins: pins.slice(0, MAX_PINS),
});

export const pinIdentity = (kind: PinKind, id: string): string => `${kind}:${id}`;

export const hasPin = (
  pins: readonly ProjectPin[],
  kind: PinKind,
  id: string,
): boolean => pins.some((pin) => pin.kind === kind && pin.id === id);

/** Add the pin (at the end) or remove it. Returns a new list. */
export const togglePin = (pins: readonly ProjectPin[], pin: ProjectPin): ProjectPin[] => {
  const identity = pinIdentity(pin.kind, pin.id);
  const next = pins.filter((entry) => pinIdentity(entry.kind, entry.id) !== identity);
  if (next.length === pins.length) {
    next.push({ kind: pin.kind, id: pin.id.trim(), name: pin.name.trim() });
  }
  return next.slice(-MAX_PINS);
};

/** Pinned ids for one kind, as a set the list panes can test cheaply. */
export const pinnedIdsFor = (pins: readonly ProjectPin[], kind: PinKind): Set<string> =>
  new Set(pins.filter((pin) => pin.kind === kind).map((pin) => pin.id));
