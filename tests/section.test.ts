import { describe, expect, it } from 'vitest';
import { validateMesh } from '../src/cad/mesh.js';
import { render } from '../src/cad/render.js';
import { createSection } from '../src/cad/section-job.js';
import { sliceMesh, type Cut } from '../src/cad/section.js';
import { getFixture } from '../src/fixtures.js';

async function solid(source: string) {
  const mesh = await render(source, new AbortController().signal);
  validateMesh(mesh);
  return mesh;
}
const cut = (mesh: Buffer, axis: Cut['axis'], position: number) =>
  sliceMesh(mesh, { axis, position }, async () => {});
const ambiguous = { code: 'CAD_SECTION_AMBIGUOUS' };
const boreArea = 24 * 3 ** 2 * Math.sin(Math.PI / 24);

describe('sections through the validated mesh', { timeout: 30_000 }, () => {
  it('distinguishes a blind pocket from solid material and refuses a coplanar floor', async () => {
    const mesh = await solid('difference(){cube(20);translate([10,10,5]) cylinder(d=6,h=22,$fn=48);}');
    const below = await cut(mesh, 'z', 1), above = await cut(mesh, 'z', 6);
    expect(below.loops).toHaveLength(1);
    expect(below.area).toBe(400);
    expect(above.loops).toHaveLength(2);
    expect(above.area).toBeCloseTo(400 - boreArea, 4);
    expect((await cut(mesh, 'x', 10)).area).toBeCloseTo(400 - 6 * 15);
    await expect(cut(mesh, 'z', 5)).rejects.toMatchObject(ambiguous);
  });

  it('cuts exactly through rim vertices and straddling edges on an offset bore', async () => {
    const mesh = await solid('difference(){cube(20);translate([12,10,-1]) cylinder(d=6,h=22,$fn=48);}');
    const xy = await cut(mesh, 'z', 1);
    expect(xy.area).toBeCloseTo(400 - boreArea, 4);
    expect(xy.loops.flat()).toEqual(expect.arrayContaining([[9, 10], [15, 10], [12, 7], [12, 13]]));
    for (const [axis, position, left, right] of [['x', 12, 7, 13], ['y', 10, 9, 15]] as const) {
      const section = await cut(mesh, axis, position);
      expect(section.area).toBeCloseTo(280);
      expect(section.loops).toHaveLength(2);
      expect(section.loops.flat()).toEqual(expect.arrayContaining([[left, 0], [left, 20], [right, 0], [right, 20]]));
    }
    await expect(cut(mesh, 'x', 9)).rejects.toMatchObject(ambiguous);
  });

  it('adds translated disjoint sections and returns no contours in a gap', async () => {
    const mesh = await solid('translate([12345,-2000,10]) { cube([4,6,8]); translate([8,0,0]) cube([2,3,4]); }');
    const section = await cut(mesh, 'z', 11.125);
    expect(section.area).toBeCloseTo(30, 8);
    expect(section.loops).toHaveLength(2);
    expect(section.loops.flat()).toEqual(expect.arrayContaining([[12345, -2000], [12355, -1997]]));
    expect(await cut(mesh, 'x', 12351)).toEqual({ area: 0, loops: [] });
  });

  it('handles section deadline and cancellation distinctly', async () => {
    const mesh = getFixture('cube.stl')!.data;
    const bounds = validateMesh(mesh).bounds_mm;
    const plane = { axis: 'z', position: 2 } as const;
    const controller = new AbortController();
    await expect(createSection(mesh, bounds, plane, 'mm', controller.signal, performance.now()))
      .rejects.toMatchObject({ code: 'CAD_SECTION_TIMEOUT' });
    const result = createSection(mesh, bounds, plane, 'mm', controller.signal, performance.now() + 30_000);
    controller.abort();
    await expect(result).rejects.toMatchObject({ code: 'CAD_CANCELLED' });
  });

  it('never reports area from an open contour', async () => {
    const incomplete = getFixture('cube.stl')!.data.subarray(0, -50);
    await expect(cut(incomplete, 'z', 10)).rejects.toMatchObject(ambiguous);
  });

  it('checks cancellation during the facet pass', async () => {
    const mesh = await solid('sphere(10,$fn=48);');
    let calls = 0;
    await expect(sliceMesh(mesh, { axis: 'z', position: 0.5 }, async () => {
      if (++calls === 2) throw new Error('cancelled');
    })).rejects.toThrow('cancelled');
    expect(calls).toBe(2);
  });
});
