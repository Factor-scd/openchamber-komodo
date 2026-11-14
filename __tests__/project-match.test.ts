import { describe, expect, it } from 'bun:test';
import {
  matchProjectResources,
  normalizeRepoKey,
  parseRemoteUrl,
  projectKeyOf,
  projectNameCandidates,
  projectRemotes,
  projectRepoLine,
  repoBasename,
  scoreRepoPath,
} from '../lib/project-match.ts';
import type {
  BuildListItem,
  DeploymentListItem,
  ProjectDetection,
  RepoListItem,
  StackListItem,
} from '../lib/types.ts';

const detection = (over: Partial<ProjectDetection> = {}): ProjectDetection => ({
  directory: '/work/astrolabe',
  isGit: true,
  root: '/work/astrolabe',
  commonDir: '/work/astrolabe/.git',
  branch: 'main',
  remotes: [{ name: 'origin', url: 'git@giteassh.buzzbee.dev:BuzzbeeSCD/astrolabe.git' }],
  ...over,
});

const stack = (name: string, repo = '', extra: Record<string, unknown> = {}): StackListItem => ({
  id: `stack-${name}`,
  type: 'Stack',
  name,
  template: false,
  tags: [],
  info: { state: 'running', services: [], repo, ...extra } as StackListItem['info'],
});

const build = (name: string, repo = '', extra: Record<string, unknown> = {}): BuildListItem => ({
  id: `build-${name}`,
  type: 'Build',
  name,
  template: false,
  tags: [],
  info: {
    state: 'Ok',
    version: { major: 1, minor: 2, patch: 3 },
    last_built_at: 0,
    repo,
    branch: 'main',
    repo_link: '',
    ...extra,
  } as BuildListItem['info'],
});

const repoItem = (name: string, repo = '', extra: Record<string, unknown> = {}): RepoListItem => ({
  id: `repo-${name}`,
  type: 'Repo',
  name,
  template: false,
  tags: [],
  info: {
    state: 'Ok',
    server_id: 's1',
    builder_id: 'b1',
    last_pulled_at: 0,
    last_built_at: 0,
    git_provider: 'git.buzzbee.dev',
    repo,
    branch: 'main',
    repo_link: '',
    ...extra,
  } as RepoListItem['info'],
});

const deployment = (
  name: string,
  extra: Record<string, unknown> = {},
): DeploymentListItem => ({
  id: `deploy-${name}`,
  type: 'Deployment',
  name,
  template: false,
  tags: [],
  info: {
    state: 'running',
    custom_name: name,
    image: 'example/image:1',
    update_available: false,
    server_id: 's1',
    swarm_id: '',
    ...extra,
  } as DeploymentListItem['info'],
});

describe('parseRemoteUrl', () => {
  it('parses scp-style remotes', () => {
    expect(parseRemoteUrl('git@giteassh.buzzbee.dev:BuzzbeeSCD/openchamber-extensions.git')).toEqual({
      host: 'giteassh.buzzbee.dev',
      path: 'buzzbeescd/openchamber-extensions',
      displayPath: 'BuzzbeeSCD/openchamber-extensions',
    });
  });

  it('parses https remotes and drops .git', () => {
    expect(parseRemoteUrl('https://git.buzzbee.dev/BuzzbeeSCD/astrolabe.git')).toEqual({
      host: 'git.buzzbee.dev',
      path: 'buzzbeescd/astrolabe',
      displayPath: 'BuzzbeeSCD/astrolabe',
    });
  });

  it('parses ssh:// remotes with a port and user', () => {
    expect(parseRemoteUrl('ssh://git@example.com:2222/group/sub/repo.git')).toEqual({
      host: 'example.com',
      path: 'group/sub/repo',
      displayPath: 'group/sub/repo',
    });
  });

  it('ignores credentials, query strings and trailing slashes', () => {
    expect(parseRemoteUrl('https://user:token@example.com/o/r.git/?ref=x')).toEqual({
      host: 'example.com',
      path: 'o/r',
      displayPath: 'o/r',
    });
  });

  it('returns null for local paths and junk', () => {
    expect(parseRemoteUrl('/home/matt/repo')).toBeNull();
    expect(parseRemoteUrl('C:\\repo')).toBeNull();
    expect(parseRemoteUrl('not a url')).toBeNull();
    expect(parseRemoteUrl('')).toBeNull();
    expect(parseRemoteUrl(null)).toBeNull();
  });
});

describe('repo path helpers', () => {
  it('normalises owner/repo keys', () => {
    expect(normalizeRepoKey('/BuzzbeeSCD/ProjectE.git/')).toBe('buzzbeescd/projecte');
    expect(repoBasename('BuzzbeeSCD/ProjectE')).toBe('projecte');
    expect(repoBasename('')).toBe('');
  });

  it('scores a path match even when the remote host differs', () => {
    const remotes = projectRemotes(detection());
    const score = scoreRepoPath('BuzzbeeSCD/astrolabe', 'git.buzzbee.dev', remotes);
    expect(score).not.toBeNull();
    // Path match (100) + origin (5), no host bonus because the Gitea SSH host differs.
    expect(score).toBe(105);
  });

  it('adds a host bonus when the provider matches the remote host', () => {
    const remotes = projectRemotes(detection());
    expect(scoreRepoPath('BuzzbeeSCD/astrolabe', 'giteassh.buzzbee.dev', remotes)).toBe(115);
  });

  it('does not match a different repository', () => {
    const remotes = projectRemotes(detection());
    expect(scoreRepoPath('BuzzbeeSCD/cart-watch', 'git.buzzbee.dev', remotes)).toBeNull();
  });
});

describe('project identity', () => {
  it('keys a project by the shared git common dir', () => {
    expect(projectKeyOf({ detection: detection(), directory: '/work/astrolabe' })).toBe(
      '/work/astrolabe/.git',
    );
  });

  it('falls back to the directory when git is unavailable', () => {
    expect(projectKeyOf({ detection: null, directory: '/work/scratch/' })).toBe('/work/scratch');
  });

  it('collects the folder and remote basenames', () => {
    const names = projectNameCandidates(detection(), '/work/astrolabe');
    expect(names.has('astrolabe')).toBe(true);
  });

  it('describes the project line from origin', () => {
    expect(projectRepoLine(detection(), '/work/astrolabe')).toEqual({
      label: 'BuzzbeeSCD/astrolabe',
      branch: 'main',
      host: 'giteassh.buzzbee.dev',
      url: 'git@giteassh.buzzbee.dev:BuzzbeeSCD/astrolabe.git',
    });
  });

  it('falls back to the folder name without a usable remote', () => {
    const line = projectRepoLine({ directory: '/work/scratch', isGit: false, remotes: [] }, '/work/scratch');
    expect(line.label).toBe('scratch');
    expect(line.branch).toBeNull();
  });
});

describe('matchProjectResources', () => {
  it('matches builds and repos by repository path', () => {
    const rows = matchProjectResources({
      detection: detection(),
      directory: '/work/astrolabe',
      builds: [build('astrolabe-api', 'BuzzbeeSCD/astrolabe'), build('other', 'BuzzbeeSCD/other')],
      repos: [repoItem('astrolabe', 'BuzzbeeSCD/astrolabe')],
    });
    expect(rows.map((row) => `${row.kind}:${row.name}`)).toEqual([
      'builds:astrolabe-api',
      'repos:astrolabe',
    ]);
    expect(rows.every((row) => row.source === 'repo')).toBe(true);
  });

  it('matches a stack by its folder name', () => {
    const rows = matchProjectResources({
      detection: detection(),
      directory: '/work/astrolabe',
      stacks: [stack('astrolabe'), stack('unrelated')],
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: 'stacks', name: 'astrolabe', source: 'name', pinned: false });
  });

  it('follows a linked repo id for a stack with no repo config', () => {
    const rows = matchProjectResources({
      detection: detection(),
      directory: '/work/astrolabe',
      repos: [repoItem('astrolabe', 'BuzzbeeSCD/astrolabe')],
      stacks: [stack('services', '', { linked_repo: 'repo-astrolabe' })],
    });
    expect(rows.some((row) => row.kind === 'stacks' && row.source === 'repo')).toBe(true);
  });

  it('derives deployments from a matched build', () => {
    const rows = matchProjectResources({
      detection: detection(),
      directory: '/work/astrolabe',
      builds: [build('astrolabe-api', 'BuzzbeeSCD/astrolabe')],
      deployments: [deployment('astrolabe-api', { build_id: 'build-astrolabe-api' })],
    });
    expect(rows.find((row) => row.kind === 'deployments')).toMatchObject({
      source: 'relation',
      name: 'astrolabe-api',
    });
  });

  it('derives deployments from a matched stack name', () => {
    const rows = matchProjectResources({
      detection: detection(),
      directory: '/work/astrolabe',
      stacks: [stack('astrolabe')],
      deployments: [deployment('astrolabe-api'), deployment('other-api')],
    });
    const deployments = rows.filter((row) => row.kind === 'deployments');
    expect(deployments.map((row) => row.name)).toEqual(['astrolabe-api']);
  });

  it('matches every remote but prefers origin', () => {
    const rows = matchProjectResources({
      detection: detection({
        remotes: [
          { name: 'github', url: 'https://github.com/fork/astrolabe.git' },
          { name: 'origin', url: 'git@example.com:BuzzbeeSCD/astrolabe.git' },
        ],
      }),
      directory: '/work/astrolabe',
      repos: [repoItem('forked', 'fork/astrolabe'), repoItem('upstream', 'BuzzbeeSCD/astrolabe')],
    });
    expect(rows.map((row) => row.name)).toEqual(['upstream', 'forked']);
    expect(rows[0]?.score).toBeGreaterThan(rows[1]?.score ?? 0);
  });

  it('keeps a pin first and keeps it when the resource is gone', () => {
    const rows = matchProjectResources({
      detection: detection(),
      directory: '/work/astrolabe',
      pins: [{ kind: 'stacks', id: 'stack-gone', name: 'gone' }],
      builds: [build('astrolabe-api', 'BuzzbeeSCD/astrolabe')],
    });
    expect(rows[0]).toMatchObject({ kind: 'stacks', name: 'gone', pinned: true, source: 'pin' });
    expect(rows[1]?.kind).toBe('builds');
  });

  it('merges a pin with its automatic match', () => {
    const rows = matchProjectResources({
      detection: detection(),
      directory: '/work/astrolabe',
      pins: [{ kind: 'builds', id: 'build-astrolabe-api', name: 'old-name' }],
      builds: [build('astrolabe-api', 'BuzzbeeSCD/astrolabe')],
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ pinned: true, source: 'pin', name: 'astrolabe-api' });
  });

  it('marks name matches as weaker than repo matches', () => {
    const rows = matchProjectResources({
      detection: detection(),
      directory: '/work/astrolabe',
      stacks: [stack('astrolabe')],
      builds: [build('build-x', 'BuzzbeeSCD/astrolabe')],
    });
    const buildRow = rows.find((row) => row.kind === 'builds');
    const named = rows.find((row) => row.kind === 'stacks');
    expect(buildRow?.score).toBeGreaterThan(named?.score ?? 0);
  });

  it('returns nothing for a non-git project with no name match', () => {
    const rows = matchProjectResources({
      detection: { directory: '/work/scratch', isGit: false, remotes: [] },
      directory: '/work/scratch',
      stacks: [stack('astrolabe')],
      builds: [build('api', 'BuzzbeeSCD/astrolabe')],
    });
    expect(rows).toEqual([]);
  });

  it('tolerates missing lists', () => {
    expect(matchProjectResources({ detection: null, directory: null })).toEqual([]);
  });
});
