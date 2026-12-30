import { describe, expect, it } from 'vitest';
import { assessPair } from '../src/cad/assembly.js';
import { checkBore } from '../src/cad/bore.js';
import { baselineEligible, compareCorrection, measurements, type Target } from '../src/cad/correction.js';
import { MotionBudgetExceeded } from '../src/cad/motion.js';
import { assessPrint } from '../src/cad/print.js';
import { prepareSolid } from '../src/cad/solid.js';
import type { Pair } from '../src/claude/assembly.js';
import { boreFixture, getFixture, sha256 } from '../src/fixtures.js';

const step = async () => {};
const cube = getFixture('cube.stl')!.data;
const solid = prepareSolid(cube);
const revision = (mesh: Buffer) => ({
  source_sha256: sha256(Buffer.from('fixture')), mesh_sha256: sha256(mesh), bounds_mm: prepareSolid(mesh).bounds_mm,
});
const profile = { printer: 'Fixture', material: 'Test', build_volume_mm: [20,30,30], surface_tolerance_mm: 0.125,
  min_bed_contact_mm2: 401, min_wall_mm: 20, max_overhang_degrees: 45 };
const probes = [{ axis: 'x' as const, at_mm: [5,7] }, { axis: 'z' as const, at_mm: [7,6] }];

async function dimensions(x: number, diameter = 6) {
  const mesh = boreFixture();
  for (let i = 96; i < mesh.length; i += 50) for (const j of [i,i+12,i+24]) {
    const a = mesh.readFloatLE(j), b = mesh.readFloatLE(j+4);
    if (Math.hypot(a,b) < 4) {
      mesh.writeFloatLE(x + a * diameter / 6, j);
      mesh.writeFloatLE(b * diameter / 6, j+4);
    }
  }
  const bore = await checkBore(mesh, { axis: 'z', center: [0,0], diameter: 6, through: true,
    min_clear_diameter: 5.9, tolerance: { center: 0.01, diameter: 0.01 } }, 'mm');
  const bounds = { min: [-10,-10,0], max: [10,10,20], tolerance_mm: 0.01 };
  return measurements('part', { ...revision(mesh), bore }, bounds, undefined, []);
}

describe('correction measurement gates', () => {
  it('requires exactly the selected failures and protects every measured dimension on recheck', async () => {
    const before = await dimensions(2), after = await dimensions(0);
    const selected: Target = { dimension: 'center_x', kind: 'dimension' };
    expect(baselineEligible(before, [selected])).toBe(true);
    expect(baselineEligible(before, [])).toBe(false);
    expect(baselineEligible(before, [selected, { kind: 'dimension', dimension: 'center_x' }])).toBe(false);
    expect(baselineEligible(before, [selected, { kind: 'dimension', dimension: 'bounds' }])).toBe(false);
    expect(baselineEligible(before, [selected, { kind: 'overhang' }])).toBe(false);
    expect(baselineEligible(after, [selected])).toBe(false);
    const out = compareCorrection(before, [...after].reverse(), [selected]);
    expect(out.result).toBe('pass');
    expect(out.checks.map(c => c.change)).toEqual(['preserved','improved','preserved','preserved','preserved','preserved']);
    expect(out.checks[1]).toMatchObject({ selected: true, before: { expected: 0, measured: expect.closeTo(2,4) },
      after: { measured: expect.closeTo(0,4) } });
    const regressed = compareCorrection(before, await dimensions(0,5), [selected]);
    expect(regressed.result).toBe('fail');
    expect(regressed.checks.filter(c => c.change === 'regressed').map(c => c.target)).toEqual([
      { kind: 'dimension', dimension: 'diameter' }, { kind: 'dimension', dimension: 'min_clear_diameter' },
    ]);
  });

  it('preserves partial print evidence and blocks omitted probes, grazing lines and interrupted checks', async () => {
    const inspect = async (stop: 'faces' | 'probe' | 'never') => {
      let count = 0;
      const print = await assessPrint(solid, profile, probes, async () => {
        if (stop === 'faces' || (stop === 'probe' && count)) throw new MotionBudgetExceeded();
      }, () => count++);
      return measurements('part', revision(cube), undefined, print, [], profile);
    };
    const all = await inspect('never');
    expect(all).toMatchObject([
      { target: { kind: 'build', axis: 'x' }, evidence: { result: 'fail', size_mm: 20, limit_mm: 20, margin_mm: -0.25 } },
      { evidence: { result: 'pass' } }, { evidence: { result: 'pass' } },
      { target: { kind: 'bed_contact' }, evidence: { result: 'fail', area_mm2: 400, min_bed_contact_mm2: 401 } },
      { target: { kind: 'overhang' }, evidence: { result: 'pass', max_degrees: 0, max_overhang_degrees: 45 } },
      { target: { kind: 'wall', probe: 1 }, evidence: { result: 'fail', required_mm: 20.25, measured_mm: 20, residual_mm: 19.75 } },
      { target: { kind: 'wall', probe: 2 }, evidence: { result: 'fail', witness: { start_mm: [7,6,0] } } },
    ]);
    const targets: Target[] = [{ kind: 'build', axis: 'x' }, { kind: 'bed_contact' },
      { kind: 'wall', probe: 2 }, { kind: 'wall', probe: 1 }];
    expect(baselineEligible(all, targets)).toBe(true);
    expect(baselineEligible(all, targets.slice(1))).toBe(false);
    const interrupted = await inspect('probe');
    expect(interrupted.slice(0,-1)).toEqual(all.slice(0,-1));
    expect(interrupted.at(-1)?.evidence.result).toBe('unverified');
    expect(baselineEligible(interrupted, targets.filter(t => t.kind !== 'wall' || t.probe === 1))).toBe(false);
    const missing = await inspect('faces');
    expect(missing.slice(3).map(r => r.evidence.result)).toEqual(Array(4).fill('unverified'));
    expect(compareCorrection(all, missing, targets).result).toBe('fail');
    const limits = { ...profile, min_bed_contact_mm2: undefined, max_overhang_degrees: undefined };
    const print = await assessPrint(solid, limits, [{ axis: 'x', at_mm: [0,7] }], step, () => {});
    const grazing = measurements('part', revision(cube), undefined, print, [], limits);
    expect(grazing.map(r => r.target.kind)).toEqual(['build','build','build','wall']);
    expect(grazing.at(-1)?.evidence.result).toBe('unverified');
  });

  it('keeps fixed pairs protected and preserves moving witnesses, static gaps and incomplete comparisons', async () => {
    const place = (x: number) => ({ solid, pose: { pivot: [0,0,0], axis: [0,0,1], position: [x,0,0], angle_degrees: 0 } });
    const pair = async (parts: string[], x: number, moving = false): Promise<Pair> => ({
      parts, check: moving ? 'motion' : 'static', rule: null, required_gap_mm: 1,
      ...await assessPair(place(0), place(x), false,
        moving ? { kind: 'translation', offset_mm: [-4,0,0] } : undefined, 1, undefined, step),
    });
    const inspect = (...pairs: Pair[]) => measurements('slider', revision(cube), undefined, undefined, pairs);
    const targets: Target[] = [{ kind: 'pair', other: 'left' }];
    const fail = await pair(['left','slider'],24,true), pass = await pair(['left','slider'],26,true);
    const fixed = await pair(['left','right'],50);
    const before = inspect(fail,fixed);
    expect(baselineEligible(before, targets)).toBe(true);
    expect(baselineEligible(inspect(fail, await pair(['left','right'],19)), targets)).toBe(false);
    expect(compareCorrection(before, inspect(await pair(['right','left'],50), pass), targets)).toMatchObject({
      result: 'pass', checks: [
        { selected: true, change: 'improved', before: { violation: { t: expect.any(Number), witness: expect.any(Object) } },
          after: { verified_until: 1 } },
        { selected: false, change: 'preserved', target: { kind: 'fixed_pair' }, after: { gap_mm: 30 } },
      ],
    });
    expect(compareCorrection(before, inspect(pass), targets).result).toBe('unverified');
    expect(compareCorrection(before, inspect(fixed), targets).result).toBe('unverified');
    expect(compareCorrection(before, inspect(fail), targets)).toMatchObject({
      result: 'fail', checks: [{ change: 'still_failing' }, { change: 'unverified' }],
    });
  });
});
