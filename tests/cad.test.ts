import { describe, expect, it } from 'vitest';
import { getFixture } from '../src/fixtures.js';
import { validateMesh } from '../src/cad/mesh.js';
import { checkSource, MAX_MESH_BYTES, render } from '../src/cad/render.js';

const signal = new AbortController().signal;
const cube = () => getFixture('cube.stl')!.data;
const box = { min: [0, 0, 0], max: [20, 20, 20], tolerance_mm: 0 };

describe('OpenSCAD source boundary', () => {
  it.each(['', '  ', 'cube(1);\0', '\ud800', 'include <missing.scad>', 'use\n<file.scad>',
    'if(false) import /* noop */ ("x");', 'surface(file="x");', 'x=import_stl;', 'dxf_dim(file="x");',
    'import_dxf();', '/*x*/use<../library.scad>', 'echo("\\""); import_off();'])('rejects non-self-contained or invalid input %j', s => {
    expect(() => checkSource(s)).toThrow(expect.objectContaining({ code: 'CAD_SOURCE_INVALID' }));
  });
  it('allows ordinary comments, identifiers and quoted annotations', () => {
    expect(() => checkSource('// use mm\n/* surface */ important=1; a="import"; cube(important);')).not.toThrow();
  });
});

describe('exact STL checks', () => {
  it('measures a known fixture independently of the compiler and checks all six bounds', () => {
    expect(validateMesh(cube(), box)).toEqual({
      triangle_count: 12, bounds_mm: { min: box.min, max: box.max }, vertex_count: 8,
      opposite_edge_pairs: 18, signed_volume_mm3: 8000, surface_area_mm2: 2400, expected_bounds_mm: box,
    });
    for (const side of ['min', 'max'] as const) for (const i of [0, 1, 2]) {
      const target = structuredClone(box);
      target[side][i] = target[side][i]! + 0.125;
      expect(() => validateMesh(cube(), target)).toThrow(expect.objectContaining({ code: 'CAD_BOUNDS_MISMATCH' }));
      expect(() => validateMesh(cube(), { ...target, tolerance_mm: 0.125 })).not.toThrow();
    }
  });
  it.each([
    ['empty', () => Buffer.alloc(84)],
    ['truncated', () => cube().subarray(0, -1)],
    ['bad count', () => { const m = cube(); m.writeUInt32LE(0xffffffff, 80); return m; }],
    ['nonfinite normal', () => { const m = cube(); m.writeFloatLE(NaN, 84); return m; }],
    ['nonfinite point', () => { const m = cube(); m.writeFloatLE(Infinity, 96); return m; }],
    ['degenerate', () => { const m = cube(); m.copy(m, 108, 96, 108); return m; }],
    ['wrong normal', () => { const m = cube(); m.writeFloatLE(1, 92); return m; }],
    ['open edge', () => { const m = cube().subarray(0, -50); m.writeUInt32LE(11, 80); return m; }],
    ['duplicate facet', () => { const m = cube(); m.copy(m, 134, 84, 134); return m; }],
    ['non-manifold', () => { const m = Buffer.concat([cube(), cube().subarray(84)]); m.writeUInt32LE(24, 80); return m; }],
    ['inward shell', () => {
      const m = cube();
      for (let i = 84; i < m.length; i += 50) {
        for (let j = i; j < i + 12; j += 4) m.writeFloatLE(-m.readFloatLE(j), j);
        const a = Buffer.from(m.subarray(i + 12, i + 24));
        m.copy(m, i + 12, i + 24, i + 36);
        a.copy(m, i + 24);
      }
      return m;
    }],
  ] as const)('rejects %s', (_, data) => {
    expect(() => validateMesh(data())).toThrow(expect.objectContaining({ code: 'CAD_MESH_INVALID' }));
  });
  it('checks size before allocating per-facet state', () => {
    expect(() => validateMesh(Buffer.alloc(MAX_MESH_BYTES + 1))).toThrow(expect.objectContaining({ code: 'CAD_OUTPUT_TOO_LARGE' }));
  });
});

describe('real isolated engine', { timeout: 30_000 }, () => {
  it('renders a through-hole and measures the polygonal bore on both sides', async () => {
    const mesh = await render('difference(){cube(20);translate([10,10,-1]) cylinder(d=6,h=22,$fn=48);}', signal);
    const report = validateMesh(mesh, box);
    expect(report.signed_volume_mm3).toBeCloseTo(8000 - 20 * 24 * 9 * Math.sin(Math.PI / 24), 3);
    const rims = new Map([ [0, new Set<string>()], [20, new Set<string>()] ]);
    for (let i = 84; i < mesh.length; i += 50) for (const off of [i + 12, i + 24, i + 36]) {
      const x = mesh.readFloatLE(off), y = mesh.readFloatLE(off + 4);
      if (x === 0 || x === 20) continue;
      expect(Math.hypot(x - 10, y - 10)).toBeCloseTo(3, 4);
      rims.get(mesh.readFloatLE(off + 8))!.add(x + ',' + y);
    }
    for (const rim of rims.values()) expect(rim.size).toBe(48);
  });
  it.each(['cube(1); bad_module();', 'square(5);', 'cube(', 'difference(){cube(2);cube(2);}'])('rejects compiler errors, warnings or empty output %s', async s => {
    await expect(render(s, signal)).rejects.toMatchObject({ code: 'CAD_RENDER_FAILED' });
  });
  it('reaps timed out or cancelled workers and starts fresh for the next request', async () => {
    await expect(render('cube(1);', signal, undefined, 1)).rejects.toMatchObject({ code: 'CAD_TIMEOUT' });
    const abort = new AbortController();
    const attempt = render('cube(2);', abort.signal);
    abort.abort();
    await expect(attempt).rejects.toMatchObject({ code: 'CAD_CANCELLED' });
    await expect(render('cube(2);', abort.signal)).rejects.toMatchObject({ code: 'CAD_CANCELLED' });
    expect(validateMesh(await render('cube(3);', signal)).signed_volume_mm3).toBe(27);
  });
});
