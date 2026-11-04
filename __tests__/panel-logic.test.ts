import { describe, expect, it } from 'bun:test';
import {
  badgeToneForState,
  buildAgentReport,
  classifyLogLine,
  countLogLines,
  decideBootstrap,
  filterItems,
  filterLogLines,
  formatNumber,
  formatPercent,
  formatRelativeTime,
  formatTimestamp,
  formatUsage,
  formatVersion,
  healthSeverity,
  HOST_REJECTED_MESSAGE,
  logResponseText,
  matchesSearch,
  matchDeploymentToStack,
  mergeById,
  parsePercentText,
  percentOf,
  resolveByName,
  resourceUrl,
  sortByHealth,
  summarizeContainers,
  summarizeTrend,
  updateIdOf,
  type NamedItem,
} from '../lib/panel-logic.ts';
import type { ServiceStatus } from '../lib/types.ts';

describe('badgeToneForState', () => {
  it('maps running states to success', () => {
    expect(badgeToneForState('running')).toBe('success');
    expect(badgeToneForState('Running')).toBe('success');
    expect(badgeToneForState('OK')).toBe('success');
    expect(badgeToneForState('Complete')).toBe('success');
    expect(badgeToneForState('healthy')).toBe('success');
  });

  it('maps in-flight states to info', () => {
    expect(badgeToneForState('deploying')).toBe('info');
    expect(badgeToneForState('building')).toBe('info');
    expect(badgeToneForState('InProgress')).toBe('info');
    expect(badgeToneForState('in_progress')).toBe('info');
    expect(badgeToneForState('Queued')).toBe('info');
    expect(badgeToneForState('restarting')).toBe('info');
  });

  it('maps stopped/unknown to neutral and down to warning', () => {
    expect(badgeToneForState('stopped')).toBe('neutral');
    expect(badgeToneForState('unknown')).toBe('neutral');
    expect(badgeToneForState('not deployed')).toBe('neutral');
    expect(badgeToneForState('down')).toBe('warning');
    expect(badgeToneForState('degraded')).toBe('warning');
  });

  it('maps failures to error', () => {
    expect(badgeToneForState('unhealthy')).toBe('error');
    expect(badgeToneForState('failed')).toBe('error');
    expect(badgeToneForState('Error')).toBe('error');
    expect(badgeToneForState('crashed')).toBe('error');
    expect(badgeToneForState('NotOk')).toBe('error');
  });

  it('maps container transitions to info', () => {
    expect(badgeToneForState('stopping')).toBe('info');
    expect(badgeToneForState('removing')).toBe('info');
  });

  it('falls back to neutral for missing or weird input', () => {
    expect(badgeToneForState(undefined)).toBe('neutral');
    expect(badgeToneForState(null)).toBe('neutral');
    expect(badgeToneForState('')).toBe('neutral');
    expect(badgeToneForState('   ')).toBe('neutral');
    expect(badgeToneForState('who knows')).toBe('neutral');
    // Runtime junk despite the type.
    expect(badgeToneForState(42 as unknown as string)).toBe('neutral');
  });
});

describe('percentOf', () => {
  it('computes a clamped percentage', () => {
    expect(percentOf(50, 200)).toBe(25);
    expect(percentOf(1, 3)).toBeCloseTo(33.333, 3);
  });

  it('clamps above 100 and below 0', () => {
    expect(percentOf(200, 100)).toBe(100);
    expect(percentOf(-5, 100)).toBeNull();
  });

  it('returns null for missing, non-finite, or zero totals', () => {
    expect(percentOf(null, 100)).toBeNull();
    expect(percentOf(undefined, undefined)).toBeNull();
    expect(percentOf(5, 0)).toBeNull();
    expect(percentOf(5, -1)).toBeNull();
    expect(percentOf(Number.NaN, 100)).toBeNull();
    expect(percentOf(5, Number.POSITIVE_INFINITY)).toBeNull();
    expect(percentOf('5' as unknown as number, 100)).toBeNull();
  });
});

describe('formatPercent / formatUsage / formatNumber', () => {
  it('rounds to a whole percent and marks unknowns', () => {
    expect(formatPercent(1, 3)).toBe('33%');
    expect(formatPercent(2, 3)).toBe('67%');
    expect(formatPercent(1, 0)).toBe('—');
    expect(formatPercent(undefined, 100)).toBe('—');
  });

  it('formats usage with one decimal', () => {
    expect(formatUsage(3.25, 15.5)).toBe('3.3 / 15.5 GB');
    expect(formatUsage(0, 0)).toBe('0.0 / 0.0 GB');
    expect(formatUsage(1, 2, 'MiB')).toBe('1.0 / 2.0 MiB');
    expect(formatUsage(null, 2)).toBe('—');
    expect(formatUsage(1, undefined)).toBe('—');
  });

  it('formats numbers defensively', () => {
    expect(formatNumber(1.234, 2)).toBe('1.23');
    expect(formatNumber(0)).toBe('0.0');
    expect(formatNumber(null)).toBe('—');
    expect(formatNumber(Number.NaN)).toBe('—');
    expect(formatNumber(Number.POSITIVE_INFINITY)).toBe('—');
  });
});

describe('formatTimestamp', () => {
  it('formats second timestamps in local time', () => {
    const seconds = new Date(2026, 9, 18, 19, 56, 0).getTime() / 1000;
    expect(formatTimestamp(seconds)).toBe('2026-10-18 19:56');
  });

  it('treats millisecond timestamps as milliseconds', () => {
    const ms = new Date(2026, 0, 2, 3, 4, 0).getTime();
    expect(formatTimestamp(ms)).toBe('2026-01-02 03:04');
  });

  it('accepts numeric strings', () => {
    const seconds = new Date(2025, 4, 6, 7, 8, 0).getTime() / 1000;
    expect(formatTimestamp(String(seconds))).toBe('2025-05-06 07:08');
  });

  it('returns an em dash for never/missing/junk', () => {
    expect(formatTimestamp(0)).toBe('—');
    expect(formatTimestamp(null)).toBe('—');
    expect(formatTimestamp(undefined)).toBe('—');
    expect(formatTimestamp(-10)).toBe('—');
    expect(formatTimestamp(Number.NaN)).toBe('—');
    expect(formatTimestamp('nope')).toBe('—');
  });
});

describe('formatVersion', () => {
  it('formats a version triple', () => {
    expect(formatVersion({ major: 1, minor: 2, patch: 3 })).toBe('1.2.3');
    expect(formatVersion({ major: 1, minor: 0, patch: 0 })).toBe('1.0.0');
  });

  it('fills missing parts with zero', () => {
    expect(formatVersion({ major: 2 })).toBe('2.0.0');
    expect(formatVersion({ minor: 4 })).toBe('0.4.0');
  });

  it('returns an em dash for missing or empty input', () => {
    expect(formatVersion(undefined)).toBe('—');
    expect(formatVersion(null)).toBe('—');
    expect(formatVersion({})).toBe('—');
    expect(formatVersion({ major: Number.NaN })).toBe('—');
  });
});

describe('matchDeploymentToStack', () => {
  const deployment = (name: string, customName?: string) => ({
    name,
    info: customName === undefined ? undefined : { custom_name: customName },
  });

  it('matches an exact name', () => {
    expect(matchDeploymentToStack(deployment('rallypoint'), 'rallypoint')).toBe(true);
    expect(matchDeploymentToStack(deployment('rallypoint', 'Rallypoint'), 'rallypoint')).toBe(true);
  });

  it('matches prefixed deployment names', () => {
    expect(matchDeploymentToStack(deployment('rallypoint-web-1'), 'rallypoint')).toBe(true);
    expect(matchDeploymentToStack(deployment('other', 'rallypoint_db_1'), 'rallypoint')).toBe(true);
    expect(matchDeploymentToStack(deployment('rallypoint.api'), 'rallypoint')).toBe(true);
  });

  it('does not match a longer stack name without a separator', () => {
    expect(matchDeploymentToStack(deployment('rallypoint-web'), 'rally')).toBe(false);
    expect(matchDeploymentToStack(deployment('other'), 'rallypoint')).toBe(false);
  });

  it('is case-insensitive and trims', () => {
    expect(matchDeploymentToStack(deployment('  RallyPoint-WEB '), ' rallypoint ')).toBe(true);
  });

  it('returns false for missing parts', () => {
    expect(matchDeploymentToStack(null, 'rallypoint')).toBe(false);
    expect(matchDeploymentToStack(undefined, 'rallypoint')).toBe(false);
    expect(matchDeploymentToStack(deployment('rallypoint'), '')).toBe(false);
    expect(matchDeploymentToStack(deployment('rallypoint'), null)).toBe(false);
    expect(matchDeploymentToStack(deployment('', ''), 'rallypoint')).toBe(false);
    expect(matchDeploymentToStack({ name: null, info: null }, 'rallypoint')).toBe(false);
  });
});

describe('resolveByName', () => {
  const items: NamedItem[] = [
    { id: '65f0', name: 'rallypoint' },
    { id: '65f1', name: 'Rallypoint-Worker' },
    { id: '65f2', name: 'astrolabe' },
  ];

  it('prefers an exact id match', () => {
    expect(resolveByName(items, '65F1')?.name).toBe('Rallypoint-Worker');
  });

  it('matches an exact name case-insensitively', () => {
    expect(resolveByName(items, 'RALLYPOINT')?.id).toBe('65f0');
    expect(resolveByName(items, 'rallypoint')?.id).toBe('65f0');
    expect(resolveByName(items, '  ASTROLABE ')?.id).toBe('65f2');
  });

  it('falls back to a unique prefix', () => {
    expect(resolveByName(items, 'astro')?.id).toBe('65f2');
    expect(resolveByName(items, '65f2')?.name).toBe('astrolabe');
  });

  it('falls back to a unique substring', () => {
    expect(resolveByName(items, 'worker')?.id).toBe('65f1');
  });

  it('returns null for empty queries, empty lists and ambiguity', () => {
    expect(resolveByName(items, '')).toBeNull();
    expect(resolveByName(items, '   ')).toBeNull();
    expect(resolveByName(items, null)).toBeNull();
    expect(resolveByName([], 'rallypoint')).toBeNull();
    expect(resolveByName(null, 'rallypoint')).toBeNull();
    expect(resolveByName(undefined, 'rallypoint')).toBeNull();
    expect(resolveByName(items, 'rallypoint-')?.id).toBe('65f1');
    // Both prefix-match "al", and both contain it → ambiguous.
    const ambiguous: NamedItem[] = [{ id: 'a1', name: 'alpha' }, { id: 'a2', name: 'alpine' }];
    expect(resolveByName(ambiguous, 'al')).toBeNull();
  });

  it('tolerates objects with missing or non-string fields', () => {
    const odd = [{ id: null, name: 'one' }, { id: 'two' }, { name: 42 }, null] as unknown as NamedItem[];
    expect(resolveByName(odd, 'one')?.name).toBe('one');
    expect(resolveByName(odd, 'two')?.id).toBe('two');
    expect(resolveByName(odd, '42')).toBeNull();
  });
});

describe('updateIdOf', () => {
  it('reads a Mongo id envelope', () => {
    expect(updateIdOf({ _id: { $oid: '665f00aa' } })).toBe('665f00aa');
  });

  it('reads a plain _id string', () => {
    expect(updateIdOf({ _id: ' 665f00bb ' })).toBe('665f00bb');
  });

  it('falls back to id', () => {
    expect(updateIdOf({ id: '665f00cc' })).toBe('665f00cc');
  });

  it('returns null for missing or invalid ids', () => {
    expect(updateIdOf(null)).toBeNull();
    expect(updateIdOf(undefined)).toBeNull();
    expect(updateIdOf('nope')).toBeNull();
    expect(updateIdOf({})).toBeNull();
    expect(updateIdOf({ _id: { $oid: '' }, id: '' })).toBeNull();
    expect(updateIdOf({ _id: 42 })).toBeNull();
    expect(updateIdOf({ _id: { $oid: 42 }, id: 'fallback' })).toBe('fallback');
  });
});

describe('resourceUrl', () => {
  it('builds a chip URL', () => {
    expect(resourceUrl('http://komodo.example.com:9120', 'stacks', 'rallypoint')).toBe(
      'http://komodo.example.com:9120/stacks/rallypoint',
    );
    expect(resourceUrl('https://komodo.example.com/', 'builds', 'astro labe')).toBe(
      'https://komodo.example.com/builds/astro%20labe',
    );
  });

  it('returns empty when the base URL or name is missing', () => {
    expect(resourceUrl('', 'stacks', 'rallypoint')).toBe('');
    expect(resourceUrl(undefined, 'builds', 'astrolabe')).toBe('');
    expect(resourceUrl('http://host:9120', 'deployments', '')).toBe('');
    expect(resourceUrl('http://host:9120', 'deployments', null)).toBe('');
  });
});

describe('decideBootstrap', () => {
  const error = (code: string, message = `${code} message`) => ({ code, message });

  it('shows the panel for a healthy, configured service', () => {
    expect(decideBootstrap({ status: { configured: true, coreVersion: '2.3.3' }, error: null })).toEqual({
      view: 'panel',
      banner: null,
    });
    expect(decideBootstrap({ status: { configured: true, baseUrl: 'http://x' }, error: null }).view).toBe('panel');
  });

  it('shows the bare setup form on a first run with no config file', () => {
    expect(decideBootstrap({ status: { configured: false }, error: null })).toEqual({
      view: 'setup',
      banner: null,
    });
  });

  it('ignores a missing-file error while not configured (still no banner)', () => {
    expect(
      decideBootstrap({ status: { configured: false, error: 'ENOENT: no config' }, error: null }).banner,
    ).toBeNull();
  });

  it('explains rejected stored credentials and keeps the setup form', () => {
    const decision = decideBootstrap({ status: { configured: true, error: 'invalid key' }, error: null });
    expect(decision.view).toBe('setup');
    expect(decision.banner).toBe(
      'Komodo could not be reached with the stored credentials (invalid key). Check the base URL and API key below, then Save & Test.',
    );
  });

  it('explains an unreadable config file instead of hiding it', () => {
    const decision = decideBootstrap({
      status: { configured: false, code: 'config-parse', error: 'not valid JSON' },
      error: null,
    });
    expect(decision.view).toBe('setup');
    expect(decision.banner).toBe(
      'The stored Komodo configuration could not be used (not valid JSON). Fill the fields below and Save & Test.',
    );
  });

  it('routes a rejected host bridge call to setup with the session banner', () => {
    // The SDK collapses an unknown rejection to `HOST_REJECTED` / "Request failed."
    const decision = decideBootstrap({ status: null, error: error('HOST_REJECTED', 'Request failed.') });
    expect(decision).toEqual({ view: 'setup', banner: HOST_REJECTED_MESSAGE });
  });

  it('passes through the curated host messages with the setup form', () => {
    const cases = [
      'NO_SERVICE',
      'SERVICE_FAILED',
      'DISABLED',
      'NOT_GRANTED',
      'HOST_TIMEOUT',
      'HOST_UNAVAILABLE',
      'BAD_PATH',
    ];
    for (const code of cases) {
      expect(decideBootstrap({ status: null, error: error(code) })).toEqual({
        view: 'setup',
        banner: `${code} message`,
      });
    }
  });

  it('never dead-ends on an unexpected empty input', () => {
    expect(decideBootstrap({ status: null, error: null })).toEqual({ view: 'setup', banner: null });
  });

  it('accepts a full ServiceStatus shape', () => {
    const status: ServiceStatus = { configured: true, baseUrl: 'http://komodo:9120', coreVersion: '2.3.3' };
    expect(decideBootstrap({ status, error: null }).view).toBe('panel');
  });
});

describe('logResponseText', () => {
  it('renders Core single-log objects as text, not JSON', () => {
    const text = logResponseText({
      stage: 'Get Stack Log',
      command: 'docker compose -p astrolabe logs --tail 5',
      stdout: 'api-1  | listening\n',
      stderr: '',
    });
    expect(text).toBe('[Get Stack Log] docker compose -p astrolabe logs --tail 5\napi-1  | listening');
    expect(text).not.toContain('{');
  });

  it('keeps stdout and stderr, and omits empty parts', () => {
    expect(logResponseText({ stdout: 'out', stderr: 'err' })).toBe('out\nerr');
    expect(logResponseText({ stage: 'Build', stdout: '', stderr: '' })).toBe('[Build]');
    expect(logResponseText({ stdout: 'out' })).toBe('out');
  });

  it('joins an array of log entries', () => {
    expect(
      logResponseText([
        { stage: 'Deploy', stdout: 'one' },
        { stage: 'Deploy', stdout: 'two' },
      ]),
    ).toBe('[Deploy]\none\n\n[Deploy]\ntwo');
  });

  it('passes strings through and honours the legacy { logs } shape', () => {
    expect(logResponseText('bare log\n')).toBe('bare log');
    expect(logResponseText({ logs: 'wrapped\n' })).toBe('wrapped');
  });

  it('returns empty for nullish values and stringifies unknown shapes', () => {
    expect(logResponseText(null)).toBe('');
    expect(logResponseText(undefined)).toBe('');
    expect(logResponseText({ unexpected: 1 })).toBe('{\n  "unexpected": 1\n}');
  });
});

describe('matchesSearch / filterItems', () => {
  const items = [
    { id: '1', name: 'astrolabe', info: { state: 'running', server_name: 'astrolabe' } },
    { id: '2', name: 'rallypoint', info: { state: 'stopped', server_name: 'r2' } },
    { id: '3', name: 'komodo-mcp-server', info: { state: 'running', server_name: 'komodo' } },
  ];

  it('treats an empty query as a match', () => {
    expect(matchesSearch('', 'anything')).toBe(true);
    expect(matchesSearch('   ', 'anything')).toBe(true);
  });

  it('matches case-insensitively across fields', () => {
    expect(matchesSearch('AST', 'astrolabe', 'running')).toBe(true);
    expect(matchesSearch('r2', 'rallypoint', 'r2')).toBe(true);
    expect(matchesSearch('nope', 'astrolabe')).toBe(false);
  });

  it('filters a list with a projection', () => {
    const running = filterItems(items, 'running', (item) => [item.name, item.info.state]);
    expect(running.map((item) => item.name)).toEqual(['astrolabe', 'komodo-mcp-server']);
    expect(filterItems(items, '', () => [])).toHaveLength(3);
    expect(filterItems(null, 'x', () => [])).toEqual([]);
  });
});

describe('mergeById', () => {
  it('appends new rows and drops duplicate ids', () => {
    expect(mergeById([{ id: 'a' }, { id: 'b' }], [{ id: 'b' }, { id: 'c' }])).toEqual([
      { id: 'a' },
      { id: 'b' },
      { id: 'c' },
    ]);
  });

  it('keeps rows without ids', () => {
    expect(mergeById([{ id: 'a' }], [{ name: 'loose' }])).toHaveLength(2);
  });
});

describe('formatRelativeTime', () => {
  const now = 1_700_000_000_000;

  it('renders human buckets', () => {
    expect(formatRelativeTime(now - 1_000, now)).toBe('just now');
    expect(formatRelativeTime(now - 12_000, now)).toBe('12s ago');
    expect(formatRelativeTime(now - 4 * 60_000, now)).toBe('4m ago');
    expect(formatRelativeTime(now - 3 * 3_600_000, now)).toBe('3h ago');
    expect(formatRelativeTime(now - 2 * 86_400_000, now)).toBe('2d ago');
  });

  it('handles missing and future values', () => {
    expect(formatRelativeTime(null, now)).toBe('never');
    expect(formatRelativeTime(0, now)).toBe('never');
    expect(formatRelativeTime(now + 60_000, now)).toBe('just now');
  });
});

describe('filterLogLines', () => {
  const text = 'boot ok\nERROR: db down\nretrying\nERROR: still down';

  it('returns the whole log for an empty query', () => {
    expect(filterLogLines(text, '')).toBe(text);
  });

  it('keeps matching lines only', () => {
    expect(filterLogLines(text, 'error')).toBe('ERROR: db down\nERROR: still down');
    expect(filterLogLines(text, 'nope')).toBe('');
  });
});

describe('parsePercentText / summarizeContainers', () => {
  it('parses docker-stats percentage strings', () => {
    expect(parsePercentText('12.34%')).toBe(12.34);
    expect(parsePercentText('0.05')).toBe(0.05);
    expect(parsePercentText(7)).toBe(7);
    expect(parsePercentText('—')).toBeNull();
    expect(parsePercentText(null)).toBeNull();
  });

  it('counts container states for one server', () => {
    expect(
      summarizeContainers([
        { state: 'running' },
        { state: 'running' },
        { state: 'exited' },
        { state: 'restarting' },
        { state: 'paused' },
      ]),
    ).toEqual({ total: 5, running: 2, stopped: 2, unhealthy: 1 });
    expect(summarizeContainers(null)).toEqual({ total: 0, running: 0, stopped: 0, unhealthy: 0 });
  });
});

describe('buildAgentReport', () => {
  it('summarises a resource with a url and state', () => {
    const report = buildAgentReport({
      kind: 'stacks',
      name: 'astrolabe',
      state: 'running',
      url: 'http://komodo:9120/stacks/astrolabe',
    });
    expect(report).toContain('Komodo stack: astrolabe');
    expect(report).toContain('State: running');
    expect(report).toContain('Resource: http://komodo:9120/stacks/astrolabe');
  });

  it('includes a failed update and clips long logs', () => {
    const report = buildAgentReport({
      kind: 'builds',
      name: 'astrolabe',
      updateId: 'u1',
      operation: 'RunBuild',
      success: false,
      logText: 'x'.repeat(500),
      maxLogChars: 200,
    });
    expect(report).toContain('Update u1 (RunBuild) failed');
    expect(report).toContain('Logs:');
    expect(report).toContain('…[truncated]');
    expect(report.length).toBeLessThan(400);
  });

  it('singularises plural kinds', () => {
    expect(buildAgentReport({ kind: 'repos', name: 'x' }).startsWith('Komodo repo: x')).toBe(true);
    expect(buildAgentReport({ kind: 'actions', name: 'x' }).startsWith('Komodo action: x')).toBe(true);
  });
});

describe('resourceUrl for every kind', () => {
  it('builds a path for each chipped resource type', () => {
    for (const kind of ['servers', 'stacks', 'deployments', 'builds', 'repos', 'procedures', 'actions'] as const) {
      expect(resourceUrl('http://komodo:9120', kind, 'a b')).toBe(
        `http://komodo:9120/${kind}/a%20b`,
      );
    }
  });
});

describe('healthSeverity / sortByHealth', () => {
  it('ranks error before warning before info before success before neutral', () => {
    expect(healthSeverity('error')).toBeLessThan(healthSeverity('warning'));
    expect(healthSeverity('warning')).toBeLessThan(healthSeverity('info'));
    expect(healthSeverity('info')).toBeLessThan(healthSeverity('success'));
    expect(healthSeverity('success')).toBeLessThan(healthSeverity('neutral'));
    expect(healthSeverity(null)).toBe(healthSeverity('neutral'));
  });

  it('sorts unhealthy-first with a name tiebreak', () => {
    const items = [
      { name: 'zebra', state: 'running' },
      { name: 'alpha', state: 'failed' },
      { name: 'mid', state: 'stopped' },
      { name: 'beta', state: 'degraded' },
    ];
    const sorted = sortByHealth(items, (item) => item.state, (item) => item.name);
    expect(sorted.map((item) => item.name)).toEqual(['alpha', 'beta', 'zebra', 'mid']);
  });

  it('keeps original order for full ties', () => {
    const items = [
      { name: 'same', state: 'running' },
      { name: 'same', state: 'running' },
    ];
    expect(sortByHealth(items, (item) => item.state, (item) => item.name)).toHaveLength(2);
  });
});

describe('classifyLogLine / countLogLines', () => {
  it('flags error lines', () => {
    expect(classifyLogLine('ERROR: db down')).toBe('error');
    expect(classifyLogLine('Build failed after 12s')).toBe('error');
    expect(classifyLogLine('panic: runtime error')).toBe('error');
    expect(classifyLogLine('connection timed out')).toBe('error');
  });

  it('flags warning lines', () => {
    expect(classifyLogLine('warning: deprecated flag')).toBe('warn');
    expect(classifyLogLine('Retrying in 5s')).toBe('warn');
  });

  it('defaults everything else to info', () => {
    expect(classifyLogLine('listening on :8080')).toBe('info');
    expect(classifyLogLine('')).toBe('info');
    expect(classifyLogLine(null)).toBe('info');
  });

  it('counts lines', () => {
    expect(countLogLines('')).toBe(0);
    expect(countLogLines(null)).toBe(0);
    expect(countLogLines('a\nb\nc')).toBe(3);
  });
});

describe('summarizeTrend', () => {
  it('reports min/max/first/last/delta', () => {
    expect(summarizeTrend([10, 20, 15])).toEqual({
      min: 10,
      max: 20,
      last: 15,
      first: 10,
      delta: 5,
      count: 3,
    });
  });

  it('ignores non-finite samples and handles empties', () => {
    expect(summarizeTrend([null, undefined, Number.NaN])).toEqual({
      min: null,
      max: null,
      last: null,
      first: null,
      delta: null,
      count: 0,
    });
    expect(summarizeTrend([]).count).toBe(0);
  });
});
