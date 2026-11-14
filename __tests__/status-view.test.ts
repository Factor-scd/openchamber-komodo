import { describe, expect, it } from 'bun:test';
import type { ProjectRow } from '../lib/project-match.ts';
import {
  buildStatusRows,
  projectSourceTag,
  projectSummaryText,
  projectVerdict,
  VISIBLE_ROWS,
} from '../lib/status-view.ts';
import type {
  BuildListItem,
  DeploymentListItem,
  RepoListItem,
  StackListItem,
  Version,
} from '../lib/types.ts';

const version: Version = { major: 1, minor: 2, patch: 3 };

const stack = (extra: Record<string, unknown> = {}): StackListItem => ({
  id: 's1',
  type: 'Stack',
  name: 'astrolabe',
  template: false,
  tags: [],
  info: {
    state: 'running',
    server_name: 'docker-01',
    services: [
      { service: 'api', image: 'api:1', update_available: false },
      { service: 'web', image: 'web:1', update_available: true },
    ],
    ...extra,
  } as StackListItem['info'],
});

const build = (extra: Record<string, unknown> = {}): BuildListItem => ({
  id: 'b1',
  type: 'Build',
  name: 'astrolabe-api',
  template: false,
  tags: [],
  info: {
    state: 'Ok',
    version,
    last_built_at: Math.floor(Date.now() / 1000) - 3_600,
    repo: 'BuzzbeeSCD/astrolabe',
    branch: 'main',
    repo_link: '',
    built_hash: 'aaa',
    latest_hash: 'aaa',
    ...extra,
  } as BuildListItem['info'],
});

const repo = (extra: Record<string, unknown> = {}): RepoListItem => ({
  id: 'r1',
  type: 'Repo',
  name: 'astrolabe',
  template: false,
  tags: [],
  info: {
    state: 'Ok',
    server_id: 'srv1',
    server_name: 'docker-01',
    builder_id: 'bld1',
    last_pulled_at: 0,
    last_built_at: 0,
    git_provider: 'git.buzzbee.dev',
    repo: 'BuzzbeeSCD/astrolabe',
    branch: 'main',
    repo_link: '',
    cloned_hash: 'aaa',
    latest_hash: 'aaa',
    ...extra,
  } as RepoListItem['info'],
});

const deployment = (extra: Record<string, unknown> = {}): DeploymentListItem => ({
  id: 'd1',
  type: 'Deployment',
  name: 'astrolabe-api',
  template: false,
  tags: [],
  info: {
    state: 'running',
    custom_name: 'astrolabe-api',
    image: 'api:1',
    update_available: false,
    server_id: 'srv1',
    server_name: 'docker-01',
    swarm_id: '',
    ...extra,
  } as DeploymentListItem['info'],
});

const DISPLAY: Record<string, string> = {
  s1: 'astrolabe',
  b1: 'astrolabe-api',
  r1: 'astrolabe',
  d1: 'astrolabe-api',
};

const row = (kind: ProjectRow['kind'], id: string, over: Partial<ProjectRow> = {}): ProjectRow => ({
  kind,
  id,
  name: DISPLAY[id] ?? id,
  source: 'repo',
  pinned: false,
  score: 100,
  ...over,
});

describe('buildStatusRows', () => {
  it('summarises a stack with server, services and image updates', () => {
    const [view] = buildStatusRows([row('stacks', 's1')], { stacks: [stack()] }, 'https://komo.do');
    expect(view?.state).toBe('running');
    expect(view?.detail).toBe('docker-01 · 2 services · 1 image update');
    expect(view?.updateAvailable).toBe(true);
    expect(view?.url).toBe('https://komo.do/stacks/astrolabe');
    expect(view?.actions.map((action) => action.rpc)).toEqual(['DeployStack', 'PullStack']);
  });

  it('reports new commits for a build that is behind', () => {
    const [view] = buildStatusRows(
      [row('builds', 'b1')],
      { builds: [build({ latest_hash: 'bbb' })] },
      null,
    );
    expect(view?.updateAvailable).toBe(true);
    expect(view?.detail).toContain('v1.2.3');
    expect(view?.detail).toContain('new commits');
    expect(view?.actions.map((action) => action.rpc)).toEqual(['RunBuild']);
  });

  it('reports clone age for a repo', () => {
    const [view] = buildStatusRows([row('repos', 'r1')], { repos: [repo()] }, null);
    expect(view?.detail).toContain('never pulled');
    expect(view?.detail).toContain('docker-01');
  });

  it('reports an image update for a deployment', () => {
    const [view] = buildStatusRows(
      [row('deployments', 'd1')],
      { deployments: [deployment({ update_available: true })] },
      null,
    );
    expect(view?.updateAvailable).toBe(true);
    expect(view?.actions.map((action) => action.rpc)).toEqual([
      'Deploy',
      'PullDeployment',
      'RestartDeployment',
    ]);
  });

  it('marks a pinned resource that is gone as stale with no actions', () => {
    const [view] = buildStatusRows(
      [row('stacks', 'missing', { pinned: true, source: 'pin' })],
      { stacks: [] },
      null,
    );
    expect(view?.stale).toBe(true);
    expect(view?.tone).toBe('warning');
    expect(view?.actions).toEqual([]);
    expect(view?.detail).toBe('No longer in Komodo');
  });

  it('does not call a resource stale when its list could not be read', () => {
    const [view] = buildStatusRows(
      [row('stacks', 's1')],
      { stacks: null },
      null,
    );
    expect(view?.stale).toBe(false);
    expect(view?.detail).toBe('Could not read stacks');
    expect(view?.actions.length).toBeGreaterThan(0);
  });
});

describe('projectVerdict', () => {
  it('is neutral with no resources', () => {
    expect(projectVerdict([])).toEqual({
      text: 'No Komodo resource is linked to this project yet.',
      tone: 'neutral',
    });
  });

  it('surfaces a failed resource first', () => {
    const rows = buildStatusRows(
      [row('stacks', 's1'), row('builds', 'b1')],
      { stacks: [stack({ state: 'unhealthy' })], builds: [build()] },
      null,
    );
    expect(projectVerdict(rows).tone).toBe('error');
    expect(projectVerdict(rows).text).toContain('astrolabe');
  });

  it('warns about a stale pin', () => {
    const rows = buildStatusRows([row('stacks', 'gone', { pinned: true, source: 'pin' })], {}, null);
    expect(projectVerdict(rows).tone).toBe('warning');
  });

  it('reports a waiting update', () => {
    const rows = buildStatusRows([row('stacks', 's1')], { stacks: [stack()] }, null);
    expect(projectVerdict(rows)).toEqual({ text: 'An update is waiting for astrolabe.', tone: 'info' });
  });

  it('reports health when nothing is waiting', () => {
    const rows = buildStatusRows(
      [row('builds', 'b1')],
      { builds: [build()] },
      null,
    );
    expect(projectVerdict(rows)).toEqual({ text: 'Project resources look healthy.', tone: 'success' });
  });

  it('warns when a list could not be read', () => {
    const rows = buildStatusRows([row('builds', 'b1')], { builds: [build()] }, null);
    expect(projectVerdict(rows, { incomplete: true })).toEqual({
      text: 'Some Komodo data could not be read; the picture is incomplete.',
      tone: 'warning',
    });
    expect(projectVerdict([], { incomplete: true }).tone).toBe('warning');
  });
});

describe('projectSourceTag', () => {
  const views = (over: Partial<ProjectRow> = {}) =>
    buildStatusRows([row('builds', 'b1', over)], { builds: [build()] }, null);

  it('prefers pinned over every automatic source', () => {
    expect(projectSourceTag(views({ source: 'pin', pinned: true }), true).label).toBe('pinned');
  });

  it('labels repo and name matches', () => {
    expect(projectSourceTag(views({ source: 'repo' }), true).label).toBe('repo match');
    expect(projectSourceTag(views({ source: 'name' }), true).label).toBe('name match');
  });

  it('distinguishes no match from no git', () => {
    expect(projectSourceTag([], true).label).toBe('no match');
    expect(projectSourceTag([], false).label).toBe('no git');
  });
});

describe('projectSummaryText', () => {
  it('writes one line per resource plus a verdict', () => {
    const rows = buildStatusRows(
      [row('stacks', 's1'), row('builds', 'b1')],
      { stacks: [stack()], builds: [build()] },
      null,
    );
    const text = projectSummaryText({
      label: 'buzzbeescd/astrolabe',
      branch: 'main',
      rows,
      verdict: projectVerdict(rows),
    });
    expect(text.split('\n')[0]).toBe('Komodo project: buzzbeescd/astrolabe (branch main)');
    expect(text).toContain('stack astrolabe — running');
    expect(text).toContain('build astrolabe-api — Ok');
    expect(text).toContain('Verdict: ');
  });

  it('says so when nothing is linked', () => {
    const text = projectSummaryText({
      label: 'scratch',
      branch: null,
      rows: [],
      verdict: projectVerdict([]),
    });
    expect(text).toContain('No Komodo resource is linked to this project.');
  });
});

describe('visible row budget', () => {
  it('keeps the fold threshold small enough for a 320 px frame', () => {
    expect(VISIBLE_ROWS).toBeLessThanOrEqual(5);
  });
});
