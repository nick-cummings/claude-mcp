import { describe, expect, it, vi } from 'vitest';
import { prepareSolid } from '../src/cad/solid.js';
import type { Vec } from '../src/cad/triangle-distance.js';
import { measureWall, type WallProbe } from '../src/cad/wall.js';
import { boreFixture, getFixture } from '../src/fixtures.js';

const cube = getFixture('cube.stl')!.data;
const step = async () => {};
const center: WallProbe = { axis: 'z', at_mm: [10, 10] };

// Scale the axis-aligned fixture without changing its face normals.
// A void reverses both each triangle's vertex order and its normal.
function block(low: Vec, high: Vec, voidShell = false) {
  const out = Buffer.from(cube);
  for (let i = 84; i < out.length; i += 50) {
    for (const k of [0,1,2] as const) {
      const j = i + k*4;
      for (const offset of [12,24,36]) out.writeFloatLE(cube.readFloatLE(j+offset) ? high[k] : low[k], j+offset);
      if (voidShell) {
        out.writeFloatLE(-out.readFloatLE(j), j);
        const value = out.readFloatLE(j+24);
        out.writeFloatLE(out.readFloatLE(j+36), j+24);
        out.writeFloatLE(value, j+36);
      }
    }
  }
  return out;
}

function solid(...pieces: Buffer[]) {
  const bytes = Buffer.concat([cube.subarray(0,84), ...pieces.map(p => p.subarray(84))]);
  bytes.writeUInt32LE((bytes.length - 84)/50, 80);
  return prepareSolid(bytes);
}

describe('axis-line material thickness', () => {
  it('counts a coplanar diagonal once and maps both probe coordinates and endpoints on all three axes', async () => {
    const box = solid(block([-15,5,20], [3,11,24]));
    for (const [axis, at_mm, width, start_mm, end_mm] of [
      ['x', [8,22], 18, [-15,8,22], [3,8,22]],
      ['y', [-6,22], 6, [-6,5,22], [-6,11,22]],
      ['z', [-6,8], 4, [-6,8,20], [-6,8,24]],
    ] as const) {
      const probe = { axis, at_mm: [...at_mm] };
      expect(await measureWall(box, probe, width, step)).toMatchObject({
        result: 'pass', measured_mm: width, interval_count: 1, witness: { start_mm, end_mm },
      });
    }
  });

  it('reports the thinnest wall of a cavity regardless of face order, excluding the empty span', async () => {
    const cavity = block([2,3,4], [19,15,18], true);
    for (const part of [solid(cube, cavity), solid(cavity, cube)]) {
      expect(await measureWall(part, center, 2.1, step)).toMatchObject({
        result: 'fail', interval_count: 2, measured_mm: 2,
        witness: { start_mm: [10,10,18], end_mm: [10,10,20] },
      });
      expect(await measureWall(part, { axis: 'x', at_mm: [10,10] }, 0.95, step)).toMatchObject({
        result: 'pass', interval_count: 2, measured_mm: 1,
      });
      expect(await measureWall(part, { axis: 'y', at_mm: [10,10] }, 3.1, step)).toMatchObject({
        result: 'fail', interval_count: 2, measured_mm: 3,
      });
    }
  });

  it('interpolates sloped faces, including on their shared diagonal', async () => {
    const wedge = Buffer.from(cube);
    for (let i = 84; i < wedge.length; i += 50) {
      for (const j of [i+12,i+24,i+36]) {
        if (cube.readFloatLE(j+8) === 20) wedge.writeFloatLE(20 + cube.readFloatLE(j)/2, j+8);
      }
      if (cube.readFloatLE(i+8) === 1) {
        wedge.writeFloatLE(-1/Math.sqrt(5), i);
        wedge.writeFloatLE(2/Math.sqrt(5), i+8);
      }
    }
    for (const x of [7,10]) {
      const height = 20 + x/2;
      expect(await measureWall(solid(wedge), { axis: 'z', at_mm: [x,10] }, height, step)).toMatchObject({
        result: 'pass', measured_mm: height, witness: { start_mm: [x,10,0], end_mm: [x,10,height] },
      });
    }
  });

  it('cannot certify missing, grazing, near-edge or folded-edge evidence', async () => {
    const tube = prepareSolid(boreFixture());
    const unknown = { result: 'unverified', measured_mm: null, witness: null, reason: expect.any(String) };
    for (const at_mm of [[0,10], [0,0], [1e-14,10], [25,10]]) {
      expect(await measureWall(solid(cube), { axis: 'z', at_mm }, 1, step)).toMatchObject(unknown);
    }
    expect(await measureWall(tube, { axis: 'z', at_mm: [0,0] }, 1, step)).toMatchObject({ ...unknown, interval_count: 0 });
    expect(await measureWall(tube, { axis: 'x', at_mm: [0,10] }, 1, step)).toMatchObject(unknown);
  });

  it('rejects overlapping, coincident and reversed material crossings even when the mesh validates', async () => {
    for (const extra of [block([2,4,10], [19,17,30]), block([2,4,20], [19,17,30]), block([2,4,25], [19,17,30], true)]) {
      expect(await measureWall(solid(cube, extra), center, 1, step)).toMatchObject({
        result: 'unverified', measured_mm: null, witness: null,
      });
    }
  });

  it('withholds a decision near the threshold unless equality is exact', async () => {
    for (const required of [20 - 1e-13, 20 + 1e-13]) {
      expect(await measureWall(solid(cube), center, required, step)).toMatchObject({
        result: 'unverified', interval_count: 1, measured_mm: 20,
      });
    }
    // Subtracting the positive float32 entry from 20 rounds back up to 20 in double precision.
    const inset = solid(block([0,0,1e-16], [20,20,20]));
    expect((await measureWall(inset, center, 20, step)).result).toBe('unverified');
  });

  it('returns one bounded witness for many layers and cooperates with cancellation during traversal', async () => {
    const layers = solid(...Array.from({ length: 100 }, (_,i) => block([0,0,2*i], [20,20,2*i+1])));
    const report = await measureWall(layers, center, 0.8, step);
    expect(report).toMatchObject({ result: 'pass', interval_count: 100, measured_mm: 1,
      witness: { start_mm: [10,10,0], end_mm: [10,10,1] } });
    expect(JSON.stringify(report).length).toBeLessThan(500);
    const stopped = vi.fn(step).mockResolvedValueOnce(undefined).mockRejectedValue(new Error('cancelled'));
    await expect(measureWall(layers, center, 0.8, stopped)).rejects.toThrow('cancelled');
    expect(stopped).toHaveBeenCalledTimes(2);
  });
});
