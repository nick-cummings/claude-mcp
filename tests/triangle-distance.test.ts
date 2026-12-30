import { describe, expect, it } from 'vitest';
import { triangleDistance, type Triangle, type Vec } from '../src/cad/triangle-distance.js';

const floor: Triangle = [[0, 0, 0], [10, 0, 0], [0, 10, 0]];
const epsilon = 1e-9;
const rotate = (t: Triangle): Triangle => t.map(([x, y, z]): Vec => [
  120 + 0.6 * x - 0.8 * y, -33 + 0.64 * x + 0.48 * y - 0.6 * z,
  40 + 0.48 * x + 0.36 * y + 0.8 * z,
]) as Triangle;

function pair(a: Triangle, b: Triangle, distance: number, crossing: boolean) {
  for (const [first, second] of [[a, b], [b, a]] as const) {
    const result = triangleDistance(first, second, epsilon);
    expect(result.crossing).toBe(crossing);
    expect(result.distance).toBeCloseTo(distance, 9);
    expect(Math.hypot(...result.a.map((n, i) => n - result.b[i]!))).toBeCloseTo(distance, 9);
  }
}

describe('triangle separation and witnesses', () => {
  it('returns ordered witnesses when the closest vertex projects inside the opposing face', () => {
    const above: Triangle = [[2, 2, 3], [3, 2, 4], [2, 3, 5]];
    pair(floor, above, 3, false);
    expect(triangleDistance(above, floor, epsilon)).toMatchObject({ a: [2, 2, 3], b: [2, 2, 0] });
    expect(triangleDistance(floor, above, epsilon)).toMatchObject({ a: [2, 2, 0], b: [2, 2, 3] });
  });

  it('distinguishes a transverse piercing from a coplanar or boundary contact', () => {
    const through: Triangle = [[2, 2, -1], [2, 2, 1], [20, 2, 2]];
    pair(floor, through, 0, true);
    expect(triangleDistance(floor, through, epsilon).a).toEqual([2, 2, 0]);
    pair(floor, [[2, 2, 0], [2, 2, 1], [20, 2, 2]], 0, false);
    pair(floor, [[2, 0, -1], [2, 0, 1], [2, -1, 0]], 0, false);
    pair(floor, [[2, 2, -1e-11], [2, 2, 1], [3, 2, 2]], 0, false);
    pair(floor, [[1, 1, 0], [2, 1, 0], [2, 2, 0]], 0, false);
    pair(floor, [[-1, 4, 0], [5, 12, 0], [12, 4, 0]], 0, false);
    pair(floor, [[10, 0, 0], [0, 0, 0], [0, -2, 0]], 0, false);
  });

  it('finds the interiors of skew edges, including an almost parallel pair', () => {
    const a: Triangle = [[-1, 0, 0], [1, 0, 0], [0, -1, -1]];
    for (const spread of [1, 1e-8]) {
      const b: Triangle = [[-1, -spread, 0.125], [1, spread, 0.125], [0, 1, 1]];
      pair(a, b, 0.125, false);
      const closest = triangleDistance(a, b, epsilon);
      expect(closest.a[0]).toBeCloseTo(0, 9);
      expect(closest.b[0]).toBeCloseTo(0, 9);
    }
  });

  it('handles separated parallel edges, point to edge and vertex pairs', () => {
    pair(floor, [[2, -1, 0], [3, -1, 0], [3, -2, 0]], 1, false);
    pair(floor, [[2, -1, 1], [3, -2, 2], [3, -2, 0]], Math.SQRT2, false);
    pair(floor, [[-1, -1, -1], [-2, -1, -1], [-2, -2, -1]], Math.sqrt(3), false);
  });

  it('does not snap a positive face gap to zero at the classification tolerance', () => {
    const height = epsilon / 2;
    const near: Triangle = [[2, 2, height], [3, 2, height], [2, 3, height]];
    const result = triangleDistance(floor, near, epsilon);
    expect(result.distance).toBe(height);
    expect(result.crossing).toBe(false);
  });

  it('keeps a grazing corner on the edge from becoming a crossing under rotation', () => {
    const graze: Triangle = [[5, -2, -1e-8], [5, 2, 1e-8], [6, -2, 1e-8]];
    pair(floor, graze, 0, false);
    pair(rotate(floor), rotate(graze), 0, false);
  });

  it('retains a skinny face and its separation under a rigid motion and reversed winding', () => {
    const narrow: Triangle = [[0, 0, 0], [1000, 0, 0], [500, 0.0001, 0]];
    const piercing: Triangle = [[500, 0.00005, -1], [500, 0.00005, 1], [501, 1, 1]];
    const above: Triangle = [[500, 0.00005, 0.25], [500, 0.00005, 1], [501, 1, 1]];
    const reversed: Triangle = [narrow[2], narrow[1], narrow[0]];
    pair(rotate(reversed), rotate(piercing), 0, true);
    pair(rotate(reversed), rotate(above), 0.25, false);
  });
});
