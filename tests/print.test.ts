import { describe, expect, it, vi } from 'vitest';
import { withTolerance } from '../src/cad/print.js';
import { Execution } from '../src/claude/execution.js';
import { checkCadPrint, printSchema } from '../src/claude/print.js';
import { getFixture, sha256 } from '../src/fixtures.js';

const cube = getFixture('cube.stl')!.data;
const profile = { printer: 'Fixture', material: 'Example', build_volume_mm: [50,30,30], surface_tolerance_mm: 0 };
const probe = { part: 'a', axis: 'x', at_mm: [5,7] };
const pose = (part: string, x: number, y = 0, z = 0) => ({
  part, pivot: [0,0,0], axis: [0,0,1], angle_degrees: 0, position: [x,y,z],
});
const pair = (x: number, y = 0, z = 0) => ({ frame: 'fixture', transforms: [pose('b',x,y,z),pose('a',0)] });
const slide = (x: number) => ({ part: 'b', kind: 'translation', offset_mm: [x,0,0] });
const touch = (at = 'throughout') => [{ kind: 'allow_touch', parts: ['b','a'], at, reason: 'Stop' }];

function mapCube(map: (x: number, y: number, z: number) => number[]) {
  const data = Buffer.from(cube);
  for (let i = 96; i < data.length; i += 50) for (const j of [i,i+12,i+24]) {
    const point = map(data.readFloatLE(j), data.readFloatLE(j+4), data.readFloatLE(j+8));
    point.forEach((v,k) => data.writeFloatLE(v, j+4*k));
  }
  return data;
}

async function run(meshes: Buffer[], extra: Record<string, unknown> = {}, limits: Record<string, unknown> = {}) {
  const parts = meshes.map((mesh,i) => ({ name: 'abc'[i]!, sha256: sha256(mesh) }));
  const files = parts.map(({name}) => ({ file_id: name, download_url: 'https://files.oaiusercontent.com/' + name }));
  const input = printSchema.parse({ files, parts, units: 'mm', profile: { ...profile, ...limits }, ...extra });
  const call = new Execution(new AbortController().signal);
  const downloader = vi.fn(async (url: string) => meshes[files.findIndex(f => f.download_url === url)]!);
  try {
    const reply = await checkCadPrint(input, { downloader }, call);
    expect(reply.structuredContent).toMatchObject({ status: 'checked', parts, profile: input.profile });
    expect(JSON.stringify(reply)).not.toContain('oaiusercontent');
    return reply.structuredContent!;
  } catch (error) {
    expect(downloader).not.toHaveBeenCalled();
    throw error;
  } finally {
    call.close();
    expect(call.report().inference_attempts).toBe(0);
  }
}

describe('print orientation and profile evidence', () => {
  it('checks each part in its file axes even when the assembly rotation swaps X and Y', async () => {
    const bar = mapCube((x,y,z) => [2*x+100,y,z-7]);
    const transforms = [{ ...pose('a',0), angle_degrees: 90 }, pose('b',0)];
    expect(await run([bar,cube], { frame: 'assembly', transforms }, { min_bed_contact_mm2: 400 })).toMatchObject({
      result: 'pass', print_checks: [
        { build: { axes: [{ size_mm: 40, margin_mm: 10 }, { size_mm: 20 }, { size_mm: 20 }] },
          bed_contact: { z_mm: -7, area_mm2: 800 }, walls: { result: 'not_requested' } },
        { bed_contact: { area_mm2: 400, result: 'pass' }, overhang: { result: 'not_requested' } },
      ],
    });
  });

  it('compares measured chords and each build dimension with two surface allowances', async () => {
    const thin = mapCube((x,y,z) => [x/40,y,z]);
    const args = { wall_probes: [probe] };
    const limits = { build_volume_mm: [0.625,30,30], min_wall_mm: 0.375 };
    expect(await run([thin], args, { ...limits, surface_tolerance_mm: 0.0625 })).toMatchObject({ result: 'pass' });
    expect(await run([thin], args, { ...limits, surface_tolerance_mm: 0.125 })).toMatchObject({
      result: 'fail', print_checks: [{
        build: { result: 'fail', axes: [{ nominal_fits: true, margin_mm: -0.125 },{ result: 'pass' },{ result: 'pass' }] },
        walls: { required_mm: 0.625, probes: [{ result: 'fail', measured_mm: 0.5, residual_mm: 0.25,
          witness: { start_mm: [0,5,7], end_mm: [0.5,5,7] } }] },
      }],
    });
    expect(withTolerance(1, Number.MIN_VALUE)).toBeGreaterThan(1);
    expect(withTolerance(0.15, 0.05)).toBe(0.25);
  });

  it('keeps wall and alignment evidence local to each part or pair', async () => {
    const args = { ...pair(22), wall_probes: [probe] };
    expect(await run([cube,cube], args, { min_wall_mm: 1 })).toMatchObject({
      result: 'unverified', summary: { parts: { pass: 1, unverified: 1 }, pairs: { pass: 1 } },
      print_checks: [{ result: 'pass' }, { walls: { requested: 0, result: 'unverified' } }],
    });
    expect(await run([cube,cube,cube], pair(22))).toMatchObject({
      result: 'unverified', summary: { parts: { pass: 3 }, pairs: { pass: 1, unverified: 2 } },
    });
    expect(await run([cube,cube], { ...args, units: undefined }, { min_wall_mm: 1 })).toMatchObject({
      result: 'unverified', summary: { parts: { unverified: 2 }, pairs: { unverified: 1 } },
    });
  });

  it('separates a raised flat underside from the bed and reports uncertainty near the bed', async () => {
    const two = (height: number) => {
      const data = Buffer.concat([cube,mapCube((x,y,z) => [x+25,y,z+height]).subarray(84)]);
      data.writeUInt32LE(24,80);
      return data;
    };
    const limits = { min_bed_contact_mm2: 600, max_overhang_degrees: 45 };
    expect(await run([two(5)], {}, limits)).toMatchObject({ result: 'fail', print_checks: [{
      bed_contact: { area_mm2: 400, near_bed_area_mm2: 0, result: 'fail' },
      overhang: { max_degrees: 90, flagged_area_mm2: 400, flagged_triangles: 2, result: 'fail' },
    }] });
    expect(await run([two(1e-6)], {}, limits)).toMatchObject({ result: 'unverified', print_checks: [{
      bed_contact: { area_mm2: 400, near_bed_area_mm2: 400, result: 'unverified' },
      overhang: { uncertain_facets: true, result: 'unverified' },
    }] });
    expect(await run([two(0)], {}, limits)).toMatchObject({ result: 'pass' });
  });

  it('uses vertex winding for face angles and resolves exact 45° at the inclusive limit', async () => {
    // The stored face normals still point horizontally on the sheared side.
    const slope = mapCube((x,y,z) => [x+z,y,z]);
    for (const [max_overhang_degrees, result] of [[44,'fail'],[45,'pass'],[46,'pass'],[45-1e-12,'unverified']]) {
      expect(await run([slope], {}, { max_overhang_degrees })).toMatchObject({
        result, print_checks: [{ overhang: { result, max_degrees: 45 } }],
      });
    }
  });

  it('rejects invalid limits, extraneous fields and unsupported probe combinations before attachment access', async () => {
    for (const bad of [{ min_wall_mm: 0 }, { min_bed_contact_mm2: -1 }, { max_overhang_degrees: 91 },
      { printer: ' ' }, { preset: 'default' }, { build_volume_mm: [1,2,0] }, { min_gap_mm: -1 }]) {
      expect(printSchema.shape.profile.safeParse({ ...profile, ...bad }).success).toBe(false);
    }
    for (const bad of [{ motion: slide(1) }, { required_gap_mm: 1 }, { wall_probes: [probe] },
      { profile: { ...profile, min_wall_mm: 1 }, wall_probes: [{ ...probe, part: 'missing' }] },
      { profile: { ...profile, surface_tolerance_mm: Number.MAX_VALUE } }]) {
      await expect(run([cube], bad)).rejects.toMatchObject({ code: 'CAD_PRINT_INVALID' });
    }
  });
});

describe('assembly tolerances', () => {
  it('respects the stronger of a design override and the minimum residual profile gap', async () => {
    const limits = { min_gap_mm: 1.9, surface_tolerance_mm: 0.1 };
    const rules = [{ parts: ['b','a'], kind: 'clearance', required_gap_mm: 1 }];
    expect(await run([cube,cube], { ...pair(22), required_gap_mm: 5, rules }, limits)).toMatchObject({
      result: 'fail', pairs: [{ design_gap_mm: 1, required_gap_mm: 2.1, reserved_mm: 0.2, gap_mm: 2,
        residual_basis: 'measured', residual_gap_mm: 1.8 }],
    });
    expect(await run([cube,cube], { ...pair(23), required_gap_mm: 3 }, limits)).toMatchObject({
      result: 'fail', pairs: [{ design_gap_mm: 3, required_gap_mm: 3.2 }],
    });
  });

  it('checks the entire slide against the adjusted gap, distinguishing failure witnesses from bounds', async () => {
    const args = { ...pair(-30,22), motion: slide(60) };
    const limits = { min_gap_mm: 1.9 };
    expect(await run([cube,cube], args, limits)).toMatchObject({
      result: 'pass', pairs: [{ check: 'motion', residual_basis: 'bound', verified_until: 1 }],
    });
    const report = await run([cube,cube], args, { ...limits, surface_tolerance_mm: 0.1 });
    expect(report).toMatchObject({ result: 'fail', pairs: [{ residual_basis: 'witness', required_gap_mm: 2.1 }] });
    const p = (report.pairs as { residual_gap_mm: number; violation: { gap_mm: number; t: number } }[])[0]!;
    // The first violating pose can precede the global minimum of 2 mm.
    expect(p.violation.t).toBeGreaterThan(0);
    expect(p.violation.t).toBeLessThan(0.5);
    expect(p.violation.gap_mm).toBeGreaterThanOrEqual(2);
    expect(p.violation.gap_mm).toBeLessThan(2.1);
    expect(p.residual_gap_mm).toBe(p.violation.gap_mm - 0.2);
  });

  it('keeps stop proofs and partial coverage nominal when tolerance consumes the gap', async () => {
    const args = { ...pair(20), rules: touch() };
    const limits = { surface_tolerance_mm: 0.1 };
    expect(await run([cube,cube], args)).toMatchObject({ result: 'pass' });
    expect(await run([cube,cube], args, limits)).toMatchObject({ result: 'unverified',
      pairs: [{ nominal_result: 'pass', nominal_verified_until: 1, verified_until: null, residual_basis: 'measured' }] });
    expect(await run([cube,cube], { ...pair(20,100), rules: touch() }, limits)).toMatchObject({
      result: 'pass', pairs: [{ residual_basis: 'measured', residual_gap_mm: 79.8 }],
    });
    const arrival = { ...pair(20.125), rules: touch('start'), motion: slide(-0.125) };
    expect(await run([cube,cube], arrival, limits)).toMatchObject({ result: 'unverified',
      pairs: [{ nominal_result: 'unverified', nominal_verified_until: expect.any(Number), verified_until: null }] });
    const crossing = { ...pair(20.125,2,1), rules: touch(), motion: slide(-1) };
    expect(await run([cube,cube], crossing, limits)).toMatchObject({ result: 'fail',
      pairs: [{ nominal_result: 'fail', verified_until: null, violation: { relation: 'intersecting' } }] });
  });

  it('retains measured failures if later probes and pair checks exhaust the shared computation budget', async () => {
    let ms = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => ms += 500);
    try {
      const args = { ...pair(22), wall_probes: Array(100).fill(probe) };
      expect(await run([cube,cube], args, { min_wall_mm: 21 })).toMatchObject({
        result: 'fail', budget_exhausted: true, summary: { parts: { fail: 1, unverified: 1 }, pairs: { unverified: 1 } },
      });
    } finally { clock.mockRestore(); }
  });
});
