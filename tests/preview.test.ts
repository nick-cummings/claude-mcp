import { crc32, inflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { createPreview } from '../src/cad/preview-job.js';
import { validateMesh } from '../src/cad/mesh.js';
import { PREVIEW_HEIGHT, PREVIEW_WIDTH, renderPreview } from '../src/cad/preview.js';
import { render } from '../src/cad/render.js';
import { getFixture } from '../src/fixtures.js';

// Independently read the renderer's non-interlaced RGB PNG, including chunk checksums.
function decode(png: Buffer) {
  expect(png.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
  let pos = 8;
  function chunk(type: string) {
    const size = png.readUInt32BE(pos);
    const end = pos + 8 + size;
    expect(png.toString('ascii', pos + 4, pos + 8)).toBe(type);
    expect(png.readUInt32BE(end)).toBe(crc32(png.subarray(pos + 4, end)));
    pos = end + 4;
    return png.subarray(end - size, end);
  }
  const header = chunk('IHDR');
  expect(header.readUInt32BE(0)).toBe(PREVIEW_WIDTH);
  expect(header.readUInt32BE(4)).toBe(PREVIEW_HEIGHT);
  expect([...header.subarray(8)]).toEqual([8, 2, 0, 0, 0]);
  const raw = inflateSync(chunk('IDAT'));
  expect(chunk('IEND')).toHaveLength(0);
  expect(pos).toBe(png.length);
  const stride = PREVIEW_WIDTH * 3 + 1;
  expect(raw).toHaveLength(PREVIEW_HEIGHT * stride);
  expect(raw.every((v, i) => i % stride !== 0 || v === 0)).toBe(true);
  return (x: number, y: number) => raw.readUIntBE(y * stride + 1 + 3 * x, 3);
}

const draw = (mesh: Buffer, check = async () => {}) => renderPreview(mesh, validateMesh(mesh).bounds_mm, check);
const white = 0xffffff;

describe('mesh previews', { timeout: 30_000 }, () => {
  it.each([
    ['centered', 'translate([10,10,-1])', 200, 260, 600],
    ['shifted +2 mm', 'translate([12,10,-1])', 230, 260, 600],
    ['front +2 mm X, +4 mm Z', 'translate([12,-1,14]) rotate([-90,0,0])', 630, 200, 200],
  ] as const)('projects the %s bore and hides it behind the solid face', async (_, placement, x, y, solidX) => {
    const source = `difference(){cube(20); ${placement} cylinder(d=6,h=22,$fn=48);}`;
    const mesh = await render(source, new AbortController().signal);
    const pixel = decode(await draw(mesh));
    // A 20 mm cube spans 300 px. Check the 45 px radius and center on both axes.
    expect(pixel(x, y)).toBe(white);
    for (const sign of [-1, 1]) {
      expect(pixel(x + sign * 42, y)).toBe(white);
      expect(pixel(x + sign * 48, y)).not.toBe(white);
      expect(pixel(x, y + sign * 42)).toBe(white);
      expect(pixel(x, y + sign * 48)).not.toBe(white);
    }
    expect(pixel(solidX, 260)).not.toBe(white);
    expect(pixel(solidX + 30, 260)).toBe(pixel(solidX, 260));
  });

  it('distinguishes a recessed floor at +Y from a through-hole regardless of facet order', async () => {
    const mesh = await render('difference(){cube(20);translate([10,14,5]) cylinder(d=6,h=22,$fn=48);}', new AbortController().signal);
    const reversed = Buffer.from(mesh);
    for (let i = 84; i < mesh.length; i += 50) mesh.copy(reversed, mesh.length - 50 - (i - 84), i, i + 50);
    const pixel = decode(await draw(mesh));
    const floor = pixel(200, 200), top = pixel(200, 320);
    expect(top).not.toBe(white);
    expect(floor).not.toBe(white);
    expect(floor).not.toBe(top);
    const other = decode(await draw(reversed));
    expect(other(200, 200)).toBe(floor);
    expect(other(200, 320)).toBe(top);
  });

  it('shades three distinct isometric faces and repeats exactly without changing the mesh', async () => {
    const mesh = getFixture('cube.stl')!.data;
    const png = await draw(mesh);
    const pixel = decode(png);
    const faces = new Set([pixel(1000, 185), pixel(935, 290), pixel(1065, 290)]);
    expect(faces.size).toBe(3);
    expect(faces.has(white)).toBe(false);
    expect(png.equals(await draw(mesh))).toBe(true);
    expect(mesh.equals(getFixture('cube.stl')!.data)).toBe(true);
  });

  it('reports an entirely invisible projection as a preview failure without diagnostic text', async () => {
    const mesh = await render('cube([5000,0.01,20]);', new AbortController().signal);
    const { bounds_mm } = validateMesh(mesh);
    await expect(createPreview(mesh, bounds_mm, new AbortController().signal)).rejects.toMatchObject({
      code: 'CAD_PREVIEW_FAILED', message: 'Could not produce the requested PNG preview.',
    });
  });

  it('stops an active preview on cancellation and leaves a later job unaffected', async () => {
    const mesh = getFixture('cube.stl')!.data;
    const { bounds_mm } = validateMesh(mesh);
    const abort = new AbortController();
    const pending = createPreview(mesh, bounds_mm, abort.signal);
    abort.abort();
    await expect(pending).rejects.toMatchObject({ code: 'CAD_CANCELLED' });
    decode(await createPreview(mesh, bounds_mm, new AbortController().signal));
  });

  it('propagates a cancellation during rendering', async () => {
    let checks = 0;
    const stop = async () => { if (++checks === 2) throw new Error('cancelled'); };
    await expect(draw(getFixture('cube.stl')!.data, stop)).rejects.toThrow('cancelled');
    expect(checks).toBe(2);
  });
});
