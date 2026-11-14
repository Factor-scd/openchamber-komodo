import { describe, expect, it } from 'bun:test';
import {
  MAX_PINS,
  hasPin,
  parsePins,
  parsePinsForProject,
  pinKey,
  pinnedIdsFor,
  serializePins,
  togglePin,
  type ProjectPin,
} from '../lib/pins.ts';

const pin = (kind: ProjectPin['kind'], id: string): ProjectPin => ({ kind, id, name: id });

describe('pin storage keys', () => {
  it('is deterministic and unique per project', () => {
    const key = pinKey('/work/astrolabe/.git');
    expect(key).toBe(pinKey('/work/astrolabe/.git'));
    expect(key).not.toBe(pinKey('/work/cart-watch/.git'));
    expect(key.startsWith('project/')).toBe(true);
    expect(key.length).toBeLessThanOrEqual(128);
  });

  it('stays inside the key limit for a long path', () => {
    const long = `/work/${'a'.repeat(4000)}/.git`;
    expect(pinKey(long).length).toBeLessThanOrEqual(128);
  });
});

describe('parsePins', () => {
  it('reads a stored record', () => {
    const record = serializePins('/work/astrolabe/.git', [
      { kind: 'stacks', id: 's1', name: 'astrolabe' },
    ]);
    expect(parsePins(record)).toEqual([{ kind: 'stacks', id: 's1', name: 'astrolabe' }]);
  });

  it('drops malformed entries', () => {
    const value = {
      v: 1,
      key: 'k',
      pins: [
        { kind: 'stacks', id: 's1', name: 'astrolabe' },
        { kind: 'servers', id: 's2', name: 'not pinnable' },
        { kind: 'builds', id: '', name: 'no id' },
        null,
        'nonsense',
      ],
    };
    expect(parsePins(value)).toEqual([{ kind: 'stacks', id: 's1', name: 'astrolabe' }]);
  });

  it('ignores another version or shape', () => {
    expect(parsePins({ v: 2, pins: [] })).toEqual([]);
    expect(parsePins({ pins: [] })).toEqual([]);
    expect(parsePins(null)).toEqual([]);
  });

  it('caps the list', () => {
    const pins = Array.from({ length: MAX_PINS + 5 }, (_, index) => pin('builds', `b${index}`));
    expect(parsePins(serializePins('k', pins))).toHaveLength(MAX_PINS);
  });

  it('rejects a record written for another project key', () => {
    const record = serializePins('/work/a/.git', [{ kind: 'stacks', id: 's1', name: 'a' }]);
    expect(parsePinsForProject(record, '/work/a/.git')).toHaveLength(1);
    expect(parsePinsForProject(record, '/work/b/.git')).toEqual([]);
  });
});

describe('togglePin', () => {
  it('adds and removes', () => {
    const added = togglePin([], { kind: 'repos', id: 'r1', name: 'astrolabe' });
    expect(added).toEqual([{ kind: 'repos', id: 'r1', name: 'astrolabe' }]);
    expect(togglePin(added, { kind: 'repos', id: 'r1', name: 'astrolabe' })).toEqual([]);
  });

  it('keeps different kinds with the same id apart', () => {
    const pins = togglePin(togglePin([], pin('stacks', 'x1')), pin('builds', 'x1'));
    expect(pins).toHaveLength(2);
    expect(hasPin(pins, 'stacks', 'x1')).toBe(true);
    expect(hasPin(pins, 'builds', 'x1')).toBe(true);
  });

  it('keeps the newest pins when the cap is hit', () => {
    let pins: ProjectPin[] = [];
    for (let index = 0; index < MAX_PINS + 3; index += 1) pins = togglePin(pins, pin('builds', `b${index}`));
    expect(pins).toHaveLength(MAX_PINS);
    expect(hasPin(pins, 'builds', `b${MAX_PINS + 2}`)).toBe(true);
    expect(hasPin(pins, 'builds', 'b0')).toBe(false);
  });

  it('exposes pinned ids for one kind', () => {
    const pins = [pin('stacks', 's1'), pin('builds', 'b1'), pin('stacks', 's2')];
    expect([...pinnedIdsFor(pins, 'stacks')].sort()).toEqual(['s1', 's2']);
    expect([...pinnedIdsFor(pins, 'repos')]).toEqual([]);
  });
});
