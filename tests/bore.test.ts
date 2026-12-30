import { createHash } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { checkBore } from '../src/cad/bore.js';
import { validateMesh } from '../src/cad/mesh.js';
import { render } from '../src/cad/render.js';
import { boreFixture, getFixture } from '../src/fixtures.js';

const request = {
  axis: 'z' as const, center: [10, 10] as [number, number], diameter: 6, through: true as const,
  tolerance: { center: 0.01, diameter: 0.01 },
};
const pocket = { ...request, through: false as const, depth: 15, tolerance: { ...request.tolerance, depth: 0.01 } };
const cutter = 'translate([10,10,-1]) cylinder(d=6,h=22,$fn=48);';
const digest = (mesh: Buffer) => createHash('sha256').update(mesh).digest('hex');

async function solid(cuts: string, transform = '') {
  const mesh = await render(transform + ' difference(){cube(20);' + cuts + '}', new AbortController().signal);
  validateMesh(mesh);
  return mesh;
}

describe('bore evidence from the exact validated mesh', { timeout: 30_000 }, () => {
  let centered: Buffer;
  beforeAll(async () => { centered = await solid(cutter); }, 30_000);

  it('binds the fitted center, nominal diameter and through result to the original bytes', async () => {
    const hash = digest(centered);
    const report = await checkBore(centered, request, 'mm');
    expect(report).toMatchObject({ result: 'pass', mesh_sha256: hash, criteria: {
      center_x: { expected: 10, measured: expect.closeTo(10, 4) },
      center_y: { expected: 10, measured: expect.closeTo(10, 4) },
      diameter: { expected: 6, measured: expect.closeTo(6, 4) },
      through: { expected: true, measured: true },
    } });
    for (const row of Object.values(report.criteria)) {
      expect(row).toMatchObject({ result: 'pass', method: expect.stringMatching(/\S/), mesh_sha256: hash });
    }
    expect(digest(centered)).toBe(hash);
  });

  it('keeps borderline profile recognition independent of triangle order', async () => {
    const mesh = boreFixture();
    // Perturb two opposite rim vertices, consistently across every wall and cap.
    for (let i = 96; i < mesh.length; i += 50) {
      for (const j of [i, i + 12, i + 24]) {
        if (Math.abs(mesh.readFloatLE(j)) === 3) mesh.writeFloatLE(0.000022, j + 4);
      }
    }
    const split = 84 + 8 * 50;
    const rotated = Buffer.concat([mesh.subarray(0, 84), mesh.subarray(split), mesh.subarray(84, split)]);
    for (const input of [mesh, rotated]) {
      validateMesh(input);
      const report = await checkBore(input, { ...request, center: [0, 0] }, 'mm');
      expect(report).toMatchObject({ result: 'unverified', mesh_sha256: digest(input) });
    }
  });

  it('distinguishes the nominal diameter from the circle that clears every facet', async () => {
    const report = await checkBore(centered, { ...request, min_clear_diameter: 6 }, 'mm');
    expect(report).toMatchObject({ result: 'fail', criteria: {
      diameter: { result: 'pass' },
      min_clear_diameter: { result: 'fail', expected: 6, measured: expect.closeTo(6 * Math.cos(Math.PI / 48), 4) },
    } });
    // A minimum is a hard lower bound even inside the nominal diameter tolerance.
    expect(await checkBore(centered, { ...request, min_clear_diameter: 5.99 }, 'mm')).toMatchObject({ result: 'fail' });
    expect(await checkBore(centered, { ...request, min_clear_diameter: 5.98 }, 'mm')).toMatchObject({ result: 'pass' });
  });

  it('applies center tolerance on each coordinate separately', async () => {
    expect(await checkBore(centered, { ...request, center: [10.009, 9.991] }, 'in')).toMatchObject({ result: 'pass' });
    expect(await checkBore(centered, { ...request, center: [10.009, 9.989] }, 'in')).toMatchObject({ result: 'fail', criteria: {
      center_x: { result: 'pass' }, center_y: { result: 'fail' },
    } });
  });

  it('locates the axis independently of the expected position and catches a 2 mm X shift', async () => {
    const mesh = await solid('translate([12,10,-1]) cylinder(d=6,h=22,$fn=48);');
    expect(validateMesh(mesh).signed_volume_mm3).toBeCloseTo(validateMesh(centered).signed_volume_mm3, 3);
    expect(await checkBore(mesh, request, 'mm')).toMatchObject({ result: 'fail', mesh_sha256: digest(mesh), criteria: {
      center_x: { result: 'fail', expected: 10, measured: expect.closeTo(12, 4) },
      center_y: { result: 'pass' }, diameter: { result: 'pass' }, through: { result: 'pass' },
    } });
    expect(await checkBore(mesh, { ...request, center: [12, 10] }, 'mm')).toMatchObject({ result: 'pass' });
  });

  it('fails diameter independently of position or continuity', async () => {
    const mesh = await solid('translate([10,10,-1]) cylinder(d=5,h=22,$fn=48);');
    expect(await checkBore(mesh, request, 'mm')).toMatchObject({ result: 'fail', criteria: {
      center_x: { result: 'pass' }, center_y: { result: 'pass' }, through: { result: 'pass' },
      diameter: { result: 'fail', expected: 6, measured: expect.closeTo(5, 4) },
    } });
  });

  it('measures a blind depth from the upper face, including after translating the part', async () => {
    const mesh = await solid('translate([10,10,5]) cylinder(d=6,h=16,$fn=48);', 'translate([0,0,-22])');
    expect(await checkBore(mesh, request, 'mm')).toMatchObject({ result: 'fail', criteria: {
      through: { result: 'fail', expected: true, measured: false }, diameter: { result: 'pass' },
    } });
    expect(await checkBore(mesh, pocket, 'mm')).toMatchObject({ result: 'pass', criteria: {
      through: { result: 'pass', measured: false }, depth: { result: 'pass', measured: 15 },
    } });
    expect(await checkBore(mesh, { ...pocket, depth: 14.98 }, 'mm')).toMatchObject({ result: 'fail', criteria: {
      depth: { result: 'fail', measured: 15 },
    } });
    expect(await checkBore(centered, { ...pocket, depth: 20 }, 'mm')).toMatchObject({ result: 'fail', criteria: {
      through: { result: 'fail', measured: true }, depth: { result: 'unverified', measured: null },
    } });
  });

  it('finds a 0.001 mm diaphragm between matching rims even below the dimensional tolerance', async () => {
    const mesh = await solid(`
      translate([10,10,-1]) cylinder(d=6,h=8.123,$fn=48);
      translate([10,10,7.124]) cylinder(d=6,h=14,$fn=48);`);
    expect(await checkBore(mesh, request, 'mm')).toMatchObject({ result: 'fail', criteria: {
      through: { result: 'fail', measured: false },
    } });
  });

  it('never certifies the passage when a detached solid lies entirely between the rims', async () => {
    // A separate 1 mm cube centered in the hole has valid paired edges too.
    const block = Buffer.from(getFixture('cube.stl')!.data.subarray(84));
    for (let i = 0; i < block.length; i += 50) {
      for (let j = i + 12; j < i + 48; j += 4) block.writeFloatLE(9.5 + block.readFloatLE(j) / 20, j);
    }
    const mesh = Buffer.concat([centered, block]);
    mesh.writeUInt32LE((mesh.length - 84) / 50, 80);
    validateMesh(mesh);
    const report = await checkBore(mesh, request, 'mm');
    expect(report.result).not.toBe('pass');
    expect(report.criteria.through.result).not.toBe('pass');
  });

  it('handles a rotated odd-sided profile outside the positive quadrant in native units', async () => {
    const mesh = await solid('translate([10,10,-1]) rotate([0,0,13]) cylinder(d=6,h=22,$fn=37);', 'translate([-23,7,0])');
    expect(await checkBore(mesh, { ...request, center: [-13, 17] }, 'cm')).toMatchObject({ result: 'pass', criteria: {
      center_x: { measured: expect.closeTo(-13, 4) }, center_y: { measured: expect.closeTo(17, 4) },
      diameter: { measured: expect.closeTo(6, 4) },
    } });
  });

  it('does not certify physical dimensions without declared units', async () => {
    expect(await checkBore(centered, request, 'unspecified')).toMatchObject({ result: 'unverified', criteria: {
      center_x: { result: 'unverified' }, center_y: { result: 'unverified' }, diameter: { result: 'unverified' },
    } });
  });

  it('propagates cancellation instead of labeling a stopped check as ambiguous', async () => {
    const stopped = new Error('cancelled');
    await expect(checkBore(centered, request, 'mm', () => { throw stopped; })).rejects.toBe(stopped);
  });

  it('accepts a regular 16-sided profile within the chord sag limit', async () => {
    const mesh = await solid('translate([10,10,-1]) cylinder(d=6,h=22,$fn=16);');
    expect(await checkBore(mesh, request, 'mm')).toMatchObject({ result: 'pass' });
  });

  it.each([
    ['two bores', cutter + 'translate([4,4,-1]) cylinder(d=3,h=22,$fn=24);'],
    ['an oval', 'translate([10,10,-1]) scale([1,0.95,1]) cylinder(d=6,h=22,$fn=48);'],
    ['an octagonal socket', 'translate([10,10,-1]) cylinder(d=6,h=22,$fn=8);'],
    ['unevenly spaced vertices on a common circle', `translate([10,10,-1]) linear_extrude(22)
      polygon([for (a=[0:7.5:352.5]) if (a%90 != 0) [3*cos(a),3*sin(a)]]);`],
    ['a stepped wall between identical rims', cutter + 'translate([10,10,8]) cylinder(d=7,h=4,$fn=48);'],
  ])('does not certify %s even under loose caller tolerances', async (_, cuts) => {
    const mesh = await solid(cuts);
    const report = await checkBore(mesh, { ...request, tolerance: { center: 10, diameter: 10 } }, 'mm');
    expect(report).toMatchObject({ result: 'unverified', mesh_sha256: digest(mesh) });
  });
});
