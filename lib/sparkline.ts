// Pure SVG geometry for the panel's trend charts.
//
// The SDK has no chart primitive (its own `git-graph-status` example draws raw
// SVG), so the panel builds paths here and renders them with `createElementNS`.
// Keeping the maths out of the panel makes it testable without a DOM.

export type Point = { x: number; y: number };

export type SparklineGeometry = {
  /** Polyline points; empty when fewer than two usable samples. */
  points: Point[];
  /** `M…L…` path for the line. */
  path: string;
  /** Closed path under the line, or `''` without a baseline. */
  area: string;
  min: number;
  max: number;
  last: number | null;
  count: number;
};

export type SparklineOptions = {
  width?: number;
  height?: number;
  /** Vertical inset so the stroke is not clipped at the top/bottom. */
  padding?: number;
};

const isFinite = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);

/**
 * Build sparkline geometry for a series. `null`/non-finite samples keep their
 * slot, so the x-axis stays aligned with time while the line connects the
 * samples around a gap. A flat series renders through the middle.
 */
export const sparklineGeometry = (
  values: readonly (number | null | undefined)[],
  options: SparklineOptions = {},
): SparklineGeometry => {
  const width = options.width ?? 240;
  const height = options.height ?? 36;
  const padding = options.padding ?? 3;
  const usable = values.filter(isFinite);
  const empty: SparklineGeometry = { points: [], path: '', area: '', min: 0, max: 0, last: null, count: 0 };
  if (usable.length === 0) return empty;

  const min = Math.min(...usable);
  const max = Math.max(...usable);
  const last = usable[usable.length - 1] ?? null;
  const innerHeight = Math.max(1, height - padding * 2);
  const step = values.length > 1 ? width / (values.length - 1) : width;

  const points: Point[] = [];
  values.forEach((value, index) => {
    if (!isFinite(value)) return;
    const ratio = max === min ? 0.5 : (value - min) / (max - min);
    points.push({
      x: Math.round(index * step * 100) / 100,
      y: Math.round((height - padding - ratio * innerHeight) * 100) / 100,
    });
  });

  if (points.length < 2) {
    return { ...empty, min, max, last, count: points.length, points };
  }

  const path = points.map((point, index) => `${index === 0 ? 'M' : 'L'}${point.x} ${point.y}`).join(' ');
  const first = points[0];
  const final = points[points.length - 1];
  const area = first && final ? `${path} L${final.x} ${height} L${first.x} ${height} Z` : '';

  return { points, path, area, min, max, last, count: points.length };
};

export type Bar = { x: number; y: number; width: number; height: number };

export type BarGeometry = {
  bars: Bar[];
  max: number;
  total: number;
};

/**
 * Equal-width vertical bars for a small categorical series (one bar per day in
 * the build-activity chart). Zero values render as zero-height bars.
 */
export const barGeometry = (
  values: readonly (number | null | undefined)[],
  options: { width?: number; height?: number; gap?: number } = {},
): BarGeometry => {
  const width = options.width ?? 240;
  const height = options.height ?? 40;
  const gap = options.gap ?? 2;
  const total = values.reduce<number>((sum, value) => sum + (isFinite(value) && value > 0 ? value : 0), 0);
  const max = values.reduce<number>((peak, value) => (isFinite(value) && value > peak ? value : peak), 0);
  if (values.length === 0) return { bars: [], max: 0, total: 0 };

  const slot = width / values.length;
  const barWidth = Math.max(1, slot - gap);
  const bars = values.map((value, index) => {
    const count = isFinite(value) && value > 0 ? value : 0;
    const barHeight = max > 0 ? Math.round((count / max) * height) : 0;
    return {
      x: Math.round(index * slot * 100) / 100,
      y: height - barHeight,
      width: Math.round(barWidth * 100) / 100,
      height: barHeight,
    };
  });

  return { bars, max, total };
};
