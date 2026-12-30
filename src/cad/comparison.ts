import type { z } from 'zod';
import type { boreSchema, checkBore } from './bore.js';
import { matchesBounds, type BoundsCheck, type validateMesh } from './mesh.js';

export const dimensionNames = ['bounds', 'center_x', 'center_y', 'diameter', 'through', 'depth', 'min_clear_diameter'] as const;
export type Dimension = typeof dimensionNames[number];
export type MeasuredRevision = {
  source_sha256: string;
  mesh_sha256: string;
  bounds_mm: ReturnType<typeof validateMesh>['bounds_mm'];
  bore?: Awaited<ReturnType<typeof checkBore>> | undefined;
};

export function applicableDimensions(bounds: BoundsCheck | undefined, bore: z.infer<typeof boreSchema> | undefined): Dimension[] {
  return dimensionNames.filter(name => {
    if (name === 'bounds') return !!bounds;
    if (name === 'depth' || name === 'min_clear_diameter') return bore?.[name] !== undefined;
    return !!bore;
  });
}

export function reading(part: MeasuredRevision, name: Dimension, bounds: BoundsCheck | undefined) {
  if (name !== 'bounds') return part.bore?.criteria[name];
  if (!bounds) return;
  return {
    expected: { min: bounds.min, max: bounds.max }, measured: part.bounds_mm, tolerance: bounds.tolerance_mm,
    method: 'Minimum and maximum vertex coordinates on each axis', mesh_sha256: part.mesh_sha256,
    result: matchesBounds(part.bounds_mm, bounds) ? 'pass' : 'fail',
  };
}

export function transition(before: string, after: string) {
  if (before === 'unverified' || after === 'unverified') return 'unverified';
  if (before === 'pass') return after === 'pass' ? 'preserved' : 'regressed';
  return after === 'pass' ? 'improved' : 'still_failing';
}

type Reading = NonNullable<ReturnType<typeof reading>>;
type Change = ReturnType<typeof transition>;
type Comparison = { protected: boolean; change: Change; before: Reading; after: Reading };

// Both versions use the same explicit targets. "Preserved" means both
// passed the requested check, even if measured values changed in tolerance.
export function compareDimensions(base: MeasuredRevision, candidate: MeasuredRevision,
  protectedDimensions: Dimension[], bounds: BoundsCheck | undefined) {
  const criteria: Partial<Record<Dimension, Comparison>> = {};
  const summary: Record<Change, Dimension[]> = { improved: [], regressed: [], preserved: [], still_failing: [], unverified: [] };
  for (const name of dimensionNames) {
    const before = reading(base, name, bounds), after = reading(candidate, name, bounds);
    if (!before || !after) continue;
    const change = transition(before.result, after.result);
    criteria[name] = { protected: protectedDimensions.includes(name), change, before, after };
    summary[change].push(name);
  }
  const identity = ({ source_sha256, mesh_sha256 }: MeasuredRevision) => ({ source_sha256, mesh_sha256 });
  return {
    units: 'mm', base: identity(base), candidate: identity(candidate), criteria,
    improvements: summary.improved, regressions: summary.regressed, preserved: summary.preserved,
    still_failing: summary.still_failing, unverified: summary.unverified,
  };
}
