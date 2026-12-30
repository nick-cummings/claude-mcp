import { beforeAll, describe, expect, it } from 'vitest';
import { checkBore } from '../src/cad/bore.js';
import { applicableDimensions, compareDimensions, dimensionNames, type MeasuredRevision } from '../src/cad/comparison.js';
import { validateMesh } from '../src/cad/mesh.js';
import { render } from '../src/cad/render.js';
import { sha256 } from '../src/fixtures.js';

const bounds = { min: [0, 0, 0], max: [20, 20, 20], tolerance_mm: 0.125 };
const target = { axis: 'z' as const, center: [10, 10], diameter: 6, through: true,
  tolerance: { center: 0.01, diameter: 0.01 }, min_clear_diameter: 5.98 };

async function measure(source: string): Promise<MeasuredRevision> {
  const mesh = await render(source, new AbortController().signal);
  const { bounds_mm } = validateMesh(mesh);
  return { source_sha256: sha256(Buffer.from(source)), mesh_sha256: sha256(mesh), bounds_mm,
    bore: await checkBore(mesh, target, 'mm') };
}

describe('paired measurements against the same design requirements', () => {
  let shifted: MeasuredRevision, centered: MeasuredRevision, smaller: MeasuredRevision, solid: MeasuredRevision;
  beforeAll(async () => {
    const part = (x: number, d: number) => measure(`difference(){cube(20);translate([${x},10,-1]) cylinder(d=${d},h=22,$fn=48);}`);
    shifted = await part(12, 6);
    centered = await part(10, 6);
    smaller = await part(10, 5);
    solid = await measure('cube(20);');
  }, 30_000);

  it('only offers protection for explicitly requested checks', () => {
    expect(applicableDimensions(undefined, undefined)).toEqual([]);
    expect(applicableDimensions(bounds, undefined)).toEqual(['bounds']);
    expect(applicableDimensions(undefined, { ...target, min_clear_diameter: undefined }))
      .toEqual(['center_x', 'center_y', 'diameter', 'through']);
    expect(applicableDimensions(bounds, { ...target, through: false, depth: 15, tolerance: { ...target.tolerance, depth: 0.1 } }))
      .toEqual(dimensionNames);
  });

  it('keeps each reading linked to the measured mesh when recentering succeeds', () => {
    const out = compareDimensions(shifted, centered, ['bounds', 'diameter', 'through'], bounds);
    expect(out).toMatchObject({
      units: 'mm', improvements: ['center_x'], regressions: [], still_failing: [], unverified: [],
      preserved: ['bounds', 'center_y', 'diameter', 'through', 'min_clear_diameter'],
      base: { source_sha256: shifted.source_sha256, mesh_sha256: shifted.mesh_sha256 },
      candidate: { source_sha256: centered.source_sha256, mesh_sha256: centered.mesh_sha256 },
      criteria: {
        center_x: { protected: false, change: 'improved',
          before: { measured: expect.closeTo(12, 4), result: 'fail' }, after: { measured: expect.closeTo(10, 4), result: 'pass' } },
        diameter: { protected: true, change: 'preserved' },
      },
    });
    for (const { before, after } of Object.values(out.criteria)) {
      expect(before.mesh_sha256).toBe(shifted.mesh_sha256);
      expect(after.mesh_sha256).toBe(centered.mesh_sha256);
      expect(before.method).toBe(after.method);
      expect(before.expected).toEqual(after.expected);
      expect(before.tolerance).toEqual(after.tolerance);
    }
  });

  it('reports the smaller bore and lost clearance alongside the X improvement', () => {
    expect(compareDimensions(shifted, smaller, ['diameter'], bounds)).toMatchObject({
      improvements: ['center_x'], regressions: ['diameter', 'min_clear_diameter'],
      criteria: {
        diameter: { protected: true, change: 'regressed', before: { measured: expect.closeTo(6, 4) },
          after: { measured: expect.closeTo(5, 4), result: 'fail' } },
        min_clear_diameter: { protected: false, change: 'regressed' },
      },
    });
    expect(compareDimensions(smaller, smaller, ['through'], undefined).still_failing).toEqual(['diameter', 'min_clear_diameter']);
  });

  it('leaves an unsupported bore unverified on either side without losing the other reading', () => {
    for (const [a, b] of [[solid, shifted], [centered, solid]] as const) {
      const out = compareDimensions(a, b, ['diameter'], bounds);
      expect(out).toMatchObject({ unverified: ['center_x', 'center_y', 'diameter', 'through', 'min_clear_diameter'],
        preserved: ['bounds'], improvements: [], regressions: [], still_failing: [] });
      expect(out.criteria.diameter?.before).toEqual(a.bore?.criteria.diameter);
      expect(out.criteria.diameter?.after).toEqual(b.bore?.criteria.diameter);
    }
  });

  it('uses the same inclusive tolerance on all six bounds even without a bore request', () => {
    for (const side of ['min', 'max'] as const) for (const axis of [0, 1, 2] as const) {
      const sample = (delta: number) => {
        const bounds_mm = structuredClone(centered.bounds_mm);
        bounds_mm[side][axis] += delta;
        return { ...centered, bounds_mm, bore: undefined };
      };
      const edge = sample(bounds.tolerance_mm), outside = sample(bounds.tolerance_mm + 0.001);
      const diff = compareDimensions(edge, outside, ['bounds'], bounds);
      expect(Object.keys(diff.criteria)).toEqual(['bounds']);
      expect(diff.criteria.bounds).toMatchObject({ protected: true, change: 'regressed',
        before: { result: 'pass' }, after: { result: 'fail', measured: outside.bounds_mm } });
      expect(compareDimensions(outside, edge, ['bounds'], bounds).improvements).toEqual(['bounds']);
    }
  });
});
