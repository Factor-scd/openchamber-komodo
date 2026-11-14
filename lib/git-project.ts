// Read-only git facts for a project directory.
//
// Runs in the loopback service, never in an iframe: the panel has no filesystem
// or shell capability, and adding one for a `.git/config` read would be worse
// than this narrow, validated call. Only remote URLs, the repo root, the shared
// common dir and the checked-out branch leave this module — never file
// contents, and never anything from a directory git does not recognise.

import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { ProjectDetection, ProjectRemote } from './types.ts';

/** Invalid `directory` argument. The service maps this to HTTP 400. */
export class ProjectPathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProjectPathError';
  }
}

const GIT_TIMEOUT_MS = 2_000;
const MAX_GIT_OUTPUT = 64 * 1024;
const MAX_DIRECTORY_CHARS = 4_096;
const MAX_REMOTES = 20;
const MAX_URL_CHARS = 2_048;

const runGit = (directory: string, args: string[]): Promise<string> =>
  new Promise((resolve, reject) => {
    execFile(
      'git',
      ['-C', directory, ...args],
      {
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: MAX_GIT_OUTPUT,
        windowsHide: true,
        encoding: 'utf8',
      },
      (error, stdout) => {
        if (error) {
          reject(error);
          return;
        }
        resolve(String(stdout ?? '').trim());
      },
    );
  });

/** Resolve and validate the directory a frame asked about. */
export const resolveProjectDirectory = async (value: unknown): Promise<string> => {
  if (typeof value !== 'string') throw new ProjectPathError('directory must be a string');
  const raw = value.trim();
  if (!raw) throw new ProjectPathError('directory is required');
  if (raw.length > MAX_DIRECTORY_CHARS) throw new ProjectPathError('directory is too long');
  if (raw.includes('\0')) throw new ProjectPathError('directory contains a null byte');
  if (!path.isAbsolute(raw)) throw new ProjectPathError('directory must be an absolute path');

  let real: string;
  try {
    real = await fs.realpath(raw);
  } catch {
    throw new ProjectPathError('directory does not exist');
  }
  const stat = await fs.stat(real).catch(() => null);
  if (!stat?.isDirectory()) throw new ProjectPathError('directory is not a directory');
  return real;
};

/** `remote.<name>.url <url>` lines from `git config --get-regexp`. */
export const parseRemoteConfig = (output: string): ProjectRemote[] => {
  const remotes: ProjectRemote[] = [];
  const seen = new Set<string>();
  for (const line of output.split('\n')) {
    const match = /^remote\.(.+)\.url\s+(.+)$/.exec(line.trim());
    if (!match) continue;
    const name = (match[1] ?? '').trim();
    const url = (match[2] ?? '').trim();
    if (!name || !url || url.length > MAX_URL_CHARS) continue;
    const identity = `${name}:${url}`;
    if (seen.has(identity)) continue;
    seen.add(identity);
    remotes.push({ name, url });
    if (remotes.length >= MAX_REMOTES) break;
  }
  return remotes;
};

const absoluteFrom = (root: string, value: string): string =>
  path.isAbsolute(value) ? value : path.resolve(root, value);

/**
 * Detect what the directory is, without ever failing the request: a folder that
 * is not a git working tree (or a host without git) simply reports `isGit:
 * false`, and the caller falls back to matching on the folder name.
 */
export const detectProject = async (directory: string): Promise<ProjectDetection> => {
  const resolved = await resolveProjectDirectory(directory);
  const detection: ProjectDetection = { directory: resolved, isGit: false, remotes: [] };

  let root: string;
  try {
    root = await runGit(resolved, ['rev-parse', '--show-toplevel']);
  } catch {
    return detection;
  }
  if (!root) return detection;

  detection.isGit = true;
  detection.root = root;

  const [commonDir, branch, remoteConfig] = await Promise.allSettled([
    runGit(resolved, ['rev-parse', '--git-common-dir']),
    runGit(resolved, ['rev-parse', '--abbrev-ref', 'HEAD']),
    runGit(resolved, ['config', '--get-regexp', '^remote\\..*\\.url$']),
  ]);

  if (commonDir.status === 'fulfilled' && commonDir.value) {
    detection.commonDir = absoluteFrom(root, commonDir.value);
  }
  if (branch.status === 'fulfilled' && branch.value && branch.value !== 'HEAD') {
    detection.branch = branch.value;
  } else {
    detection.branch = null;
  }
  if (remoteConfig.status === 'fulfilled') {
    detection.remotes = parseRemoteConfig(remoteConfig.value);
  }

  return detection;
};
