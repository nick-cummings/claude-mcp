import { describe, expect, it, vi } from 'vitest';
import { measureClearance } from '../src/cad/clearance.js';
import { render } from '../src/cad/render.js';
import { placeSolid, prepareSolid } from '../src/cad/solid.js';
import { checkCadClearance, clearanceSchema } from '../src/claude/clearance.js';
import { Execution } from '../src/claude/execution.js';
import { getFixture } from '../src/fixtures.js';

const cube = getFixture('cube.stl')!.data;
const body = { part: 'body', pivot: [0, 0, 0], axis: [0, 0, 1], angle_degrees: 0, position: [0, 0, 0] };
const lid = { ...body, part: 'lid', position: [22, 0, 0] };
const inputs = {
  files: ['body', 'lid'].map(file_id => ({ file_id, download_url: 'https://files.oaiusercontent.com/' + file_id })),
  parts: [{ name: 'body' }, { name: 'lid' }],
  units: 'mm', frame: 'assembly',
  poses: [{ name: 'clear', transforms: [body, lid] }],
};
async function run(overrides: Record<string, unknown>, bytes = [cube, cube], controller = new AbortController()) {
  let i = 0;
  const call = new Execution(controller.signal);
  try {
    const reply = await checkCadClearance(clearanceSchema.parse({ ...inputs, ...overrides }),
      { downloader: async () => bytes[i++]! }, call);
    expect(call.report().inference_attempts).toBe(0);
    expect(reply.content).toHaveLength(1);
    return reply.structuredContent!;
  } finally { call.close(); }
}

describe('two-part clearance', { timeout: 30_000 }, () => {
  it('measures a pin in a sleeve, collides with the stop at 90 degrees and refuses to guess the last pose', async () => {
    const signal = new AbortController().signal;
    const bracket = await render('difference(){cylinder(h=10,r=5,$fn=48); translate([0,0,-1]) cylinder(h=12,r=3,$fn=48);} translate([-0.8,4,0]) cube([1.6,6,14]);', signal);
    const arm = await render('cylinder(h=13,r=2,$fn=48); translate([0,-1,11]) cube([12,2,2]);', signal);
    const rotate = (angle_degrees: number) => ({
      name: String(angle_degrees), transforms: [{ ...lid, axis: [0, 0, 5], position: [0, 0, 0], angle_degrees }, body],
    });
    const request = { required_gap_mm: 0.9, poses: [rotate(0), rotate(45), rotate(90), { name: 'unknown', transforms: [body] }] };
    const { poses } = await run(request, [bracket, arm]);
    const clear = { relation: 'separated', result: 'pass', gap_mm: expect.closeTo(Math.cos(Math.PI / 48), 5) };
    expect(poses).toMatchObject([clear, clear,
      { relation: 'intersecting', evidence: 'transverse_crossing', gap_mm: 0, result: 'fail' },
      { relation: 'unverified', gap_mm: null, witness: null, result: 'unverified' }]);
    const rows = poses as { gap_mm: number; witness: { a: number[]; b: number[] } }[];
    const { a, b } = rows[0]!.witness;
    expect(Math.hypot(...a.map((v, i) => v - b[i]!))).toBeCloseTo(rows[0]!.gap_mm, 8);
    const hit = rows[2]!.witness;
    expect(hit.a).toEqual(hit.b);
    // The strike must be on the stop inside the height of the lid arm.
    expect(Math.abs(hit.a[0]!)).toBeLessThanOrEqual(0.80001);
    expect(hit.a[1]!).toBeGreaterThanOrEqual(4 - 1e-5);
    expect(hit.a[1]!).toBeLessThanOrEqual(10 + 1e-5);
    expect(hit.a[2]!).toBeGreaterThanOrEqual(11 - 1e-5);
    expect(hit.a[2]!).toBeLessThanOrEqual(13 + 1e-5);
  });

  it('uses a nonzero pivot and the shared frame, independently of transform order', async () => {
    const fixed = { ...body, position: [100, -10, 4] };
    const rotated = { ...lid, pivot: [20, 20, 0], angle_degrees: 90, position: [122, 10, 4] };
    const poses = [{ name: 'aligned', transforms: [rotated, fixed] }];
    expect(await run({ poses, required_gap_mm: 2 })).toMatchObject({ poses: [
      { gap_mm: expect.closeTo(2, 8), result: 'pass', witness: { a: [120, expect.any(Number), expect.any(Number)],
        b: [122, expect.any(Number), expect.any(Number)] } },
    ] });
  });

  it('keeps a decimal threshold unverified when subtraction introduces roundoff in either direction', async () => {
    for (const required_gap_mm of [0.2, 0.1]) {
      const poses = [{ name: 'boundary', transforms: [body, { ...lid, position: [20 + required_gap_mm, 0, 0] }] }];
      expect(await run({ poses, required_gap_mm })).toMatchObject({ poses: [
        { relation: 'separated', gap_mm: expect.closeTo(required_gap_mm, 12), result: 'unverified' },
      ] });
    }
  });

  it('checks every disconnected component in both directions even with positive surface distance', async () => {
    const two = await render('translate([-15,0,0])cube(2); translate([3,3,3])cube(2);', new AbortController().signal);
    const poses = [{ name: 'one inside', transforms: [body, { ...lid, position: [0, 0, 0] }] }];
    for (const parts of [[cube, two], [two, cube]]) {
      expect(await run({ poses }, parts)).toMatchObject({ poses: [
        { gap_mm: 0, relation: 'intersecting', evidence: 'containment', result: 'fail' },
      ] });
    }
  });

  it('distinguishes the empty interior of a sealed cavity from solid material', async () => {
    const shell = await render('difference(){cube(30); translate([2,2,2])cube(26);}', new AbortController().signal);
    const poses = [{ name: 'nested', transforms: [body, { ...lid, position: [5, 5, 5] }] }];
    expect(await run({ poses }, [shell, cube])).toMatchObject({ poses: [
      { gap_mm: 3, result: 'pass', relation: 'separated' },
    ] });
  });

  it('does not turn coincident faces into a pass or a definite penetration', async () => {
    const poses = [{ name: 'touch', transforms: [body, { ...lid, position: [20, 0, 0] }] }];
    for (const required_gap_mm of [0, 0.1]) {
      expect(await run({ poses, required_gap_mm })).toMatchObject({ poses: [
        { gap_mm: 0, relation: 'contact_or_overlap', result: required_gap_mm ? 'fail' : 'unverified' },
      ] });
    }
  });

  it('leaves alignment gaps, invalid axes and collapsed geometry unverified', async () => {
    const unknown = { gap_mm: null, relation: 'unverified', result: 'unverified', witness: null };
    for (const missing of [{ units: undefined }, { frame: undefined }]) {
      expect(await run(missing)).toMatchObject({ poses: [unknown] });
    }
    expect(await run({ poses: [{ name: 'absent' },
      { name: 'axis', transforms: [body, { ...lid, axis: [0, 0, 0] }] },
      { name: 'scale', transforms: [body, { ...lid, position: [1e20, 0, 0] }] },
    ] })).toMatchObject({ poses: [unknown, unknown, unknown] });
  });

  it('rejects ambiguous part or pose names, extra settings and non-millimeter units', async () => {
    for (const update of [{ parts: [inputs.parts[0], inputs.parts[0]] }, { poses: [...inputs.poses, ...inputs.poses] },
      { poses: [{ name: 'repeated', transforms: [body, body] }] },
      { poses: [{ name: 'wrong', transforms: [{ ...lid, part: 'unknown' }] }] }]) {
      await expect(run(update)).rejects.toMatchObject({ code: 'CAD_ALIGNMENT_INVALID' });
    }
    for (const update of [{ units: 'in' }, { format: 'openscad' }, { poses: [] }, { frame: ' ' }]) {
      expect(clearanceSchema.safeParse({ ...inputs, ...update }).success).toBe(false);
    }
  });

  it('checks cancellation during a dense search and releases the shared CAD slot on timeout', async () => {
    const dense = prepareSolid(await render('cylinder(h=10,r=10,$fn=128);', new AbortController().signal));
    const part = placeSolid(dense, body)!;
    const stopped = vi.fn(async () => { throw new Error('cancelled'); });
    await expect(measureClearance(part, part, 0, stopped)).rejects.toThrow('cancelled');
    expect(stopped).toHaveBeenCalledOnce();
    const clock = vi.spyOn(performance, 'now');
    let ms = 0;
    try {
      clock.mockImplementation(() => ms += 31_000);
      await expect(run({})).rejects.toMatchObject({ code: 'CAD_CLEARANCE_TIMEOUT' });
    } finally { clock.mockRestore(); }
    expect(await run({})).toMatchObject({ status: 'checked' });
  });
});
