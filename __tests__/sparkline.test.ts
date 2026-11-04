import { describe, expect, it } from 'bun:test';
import { barGeometry, sparklineGeometry } from '../lib/sparkline.ts';

describe('sparklineGeometry', () => {
  it('returns an empty geometry for no usable samples', () => {
    const geo = sparklineGeometry([null, undefined, Number.NaN]);
    expect(geo.points).toEqual([]);
    expect(geo.path).toBe('');
    expect(geo.area).toBe('');
    expect(geo.count).toBe(0);
  });

  it('maps a rising series left-to-right and bottom-to-top', () => {
    const geo = sparklineGeometry([0, 50, 100], { width: 100, height: 40, padding: 0 });
    expect(geo.points).toEqual([
      { x: 0, y: 40 },
      { x: 50, y: 20 },
      { x: 100, y: 0 },
    ]);
    expect(geo.path).toBe('M0 40 L50 20 L100 0');
    expect(geo.area).toBe('M0 40 L50 20 L100 0 L100 40 L0 40 Z');
    expect(geo.min).toBe(0);
    expect(geo.max).toBe(100);
    expect(geo.last).toBe(100);
  });

  it('draws a flat series through the middle', () => {
    const geo = sparklineGeometry([5, 5, 5], { width: 100, height: 40, padding: 0 });
    expect(geo.points.map((point) => point.y)).toEqual([20, 20, 20]);
    expect(geo.min).toBe(5);
    expect(geo.max).toBe(5);
  });

  it('keeps the slot of a missing sample as a gap', () => {
    const geo = sparklineGeometry([0, null, 100], { width: 100, height: 40, padding: 0 });
    expect(geo.points).toEqual([
      { x: 0, y: 40 },
      { x: 100, y: 0 },
    ]);
  });

  it('handles a single sample without a line', () => {
    const geo = sparklineGeometry([42], { width: 100, height: 40, padding: 0 });
    expect(geo.count).toBe(1);
    expect(geo.path).toBe('');
    expect(geo.last).toBe(42);
  });
});

describe('barGeometry', () => {
  it('scales bars to the peak and reports the total', () => {
    const geo = barGeometry([0, 2, 4], { width: 120, height: 40, gap: 0 });
    expect(geo.max).toBe(4);
    expect(geo.total).toBe(6);
    expect(geo.bars).toEqual([
      { x: 0, y: 40, width: 40, height: 0 },
      { x: 40, y: 20, width: 40, height: 20 },
      { x: 80, y: 0, width: 40, height: 40 },
    ]);
  });

  it('keeps an all-zero series flat', () => {
    const geo = barGeometry([0, 0], { width: 100, height: 40, gap: 0 });
    expect(geo.max).toBe(0);
    expect(geo.total).toBe(0);
    expect(geo.bars.every((bar) => bar.height === 0)).toBe(true);
  });

  it('handles an empty series', () => {
    expect(barGeometry([])).toEqual({ bars: [], max: 0, total: 0 });
  });
});
