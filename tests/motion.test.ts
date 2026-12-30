import { describe, expect, it, vi } from 'vitest';
import { measureMotion, MotionBudgetExceeded } from '../src/cad/motion.js';
import { prepareSolid } from '../src/cad/solid.js';
import { checkCadMotion, motionSchema } from '../src/claude/clearance.js';
import { Execution } from '../src/claude/execution.js';
import { getFixture } from '../src/fixtures.js';

const cube = getFixture('cube.stl')!.data;
const body = { part: 'body', pivot: [0, 0, 0], position: [0, 0, 0], axis: [0, 0, 1], angle_degrees: 0 };
const lid = { ...body, part: 'lid', pivot: [10, 10, 10], position: [40, 10, 10] };
const slide = (...offset_mm: number[]) => ({ kind: 'translation', part: 'lid', offset_mm });
const rotate = (angle_degrees: number) => ({ kind: 'rotation', part: 'lid', angle_degrees });
const inputs = {
  files: ['body', 'lid'].map(file_id => ({ file_id, download_url: 'https://files.oaiusercontent.com/' + file_id })),
  parts: [{ name: 'body' }, { name: 'lid' }], frame: 'assembly', units: 'mm',
  transforms: [lid, body], motion: slide(-9, 0, 0),
};

async function run(overrides: Record<string, unknown>, bytes = [cube, cube]) {
  const call = new Execution(new AbortController().signal);
  let index = 0;
  try {
    const reply = await checkCadMotion(motionSchema.parse({ ...inputs, ...overrides }),
      { downloader: async () => bytes[index++]! }, call);
    expect(index).toBe(2);
    expect(call.report().inference_attempts).toBe(0);
    expect(reply.structuredContent).toMatchObject({ status: 'checked' });
    return reply.structuredContent!;
  } finally { call.close(); }
}

function expectClear(report: Record<string, unknown>, required: number, upperBound: number) {
  expect(report).toMatchObject({ result: 'pass', verified_until: 1, violation: null });
  expect(report.lower_bound_mm).toBeGreaterThanOrEqual(required);
  expect(report.lower_bound_mm).toBeLessThanOrEqual(upperBound + 1e-10);
}

describe('continuous rigid motion', () => {
  it('brackets a clearance violation before contact and preserves witness file order', async () => {
    // The true gap is 10 - 9t. It drops below 4 at t > 2/3 and never reaches zero.
    for (const reversed of [false, true]) {
      const order = reversed ? { parts: [...inputs.parts].reverse(), files: [...inputs.files].reverse() } : {};
      const report = await run({ ...order, required_gap_mm: 4 });
      expect(report).toMatchObject({ result: 'fail', violation: { relation: 'separated' } });
      const { t, gap_mm, witness } = report.violation as { t: number; gap_mm: number; witness: { a: number[]; b: number[] } };
      expect(report.verified_until).toBeGreaterThan(0);
      expect(report.verified_until).toBeLessThanOrEqual(2 / 3);
      expect(t).toBeGreaterThan(2 / 3);
      expect(t).toBeLessThanOrEqual(1);
      expect(gap_mm).toBeCloseTo(10 - 9 * t, 9);
      expect(witness[reversed ? 'a' : 'b'][0]).toBeCloseTo(30 - 9 * t, 9);
      expect(witness[reversed ? 'b' : 'a'][0]).toBeCloseTo(20, 9);
    }
  });

  it('finds a short collision even when both endpoints, quarter points and midpoint are clear', async () => {
    // Moving X extent [117.3,137.3] - 1000t overlaps [0,20] only for 0.0973 < t < 0.1373.
    const transforms = [body, { ...lid, position: [127.3, 12, 11] }];
    const report = await run({ transforms, motion: slide(-1000, 0, 0) });
    expect(report).toMatchObject({ result: 'fail', violation: { relation: 'intersecting', gap_mm: 0 } });
    expect(report.verified_until).toBeLessThanOrEqual(0.0973);
    const { t } = report.violation as { t: number };
    expect(t).toBeGreaterThan(0.0973);
    expect(t).toBeLessThan(0.1373);
  });

  it('uses the shared frame for translation of an already rotated slider', async () => {
    const transforms = [body, { ...lid, position: [-40, 32.5, 10], angle_degrees: 90 }];
    expectClear(await run({ transforms, motion: slide(100, 0, 0), required_gap_mm: 2.4 }), 2.4, 2.5);
  });

  it('bounds the actual interior minimum of a rotating square, including its corners', async () => {
    // At 0, 90 and 180 degrees the gap is 15. At 45 and 135 it is 25 - 10 sqrt(2).
    const transforms = [{ ...body, position: [25, -10, -10] }, { ...lid, position: [0, 0, 0] }];
    const args = { transforms, motion: rotate(-180) };
    expectClear(await run({ ...args, required_gap_mm: 10.5 }), 10.5, 25 - 10 * Math.SQRT2);
    const report = await run({ ...args, required_gap_mm: 11 });
    expect(report).toMatchObject({ result: 'fail', violation: { relation: 'separated' } });
    const { t, gap_mm } = report.violation as { t: number; gap_mm: number };
    expect(gap_mm).toBeLessThan(11);
    expect(gap_mm).toBeCloseTo(25 - 10 * (Math.abs(Math.cos(t * Math.PI)) + Math.abs(Math.sin(t * Math.PI))), 8);
  });

  it('starts at the supplied angle and follows signed turns around the placed, off-center pivot', async () => {
    // The center starts 50 mm north of the pivot and hits the western obstacle after +90 degrees.
    const transforms = [{ ...body, position: [-46, 19, 21] },
      { ...lid, pivot: [-40, 10, 10], position: [12, 30, 30], axis: [0, 0, 5], angle_degrees: 90 }];
    expectClear(await run({ transforms, motion: rotate(-90), required_gap_mm: 1 }), 1, Math.hypot(28, 31));
    for (const turn of [90, 360, -360, 720]) {
      const report = await run({ transforms, motion: rotate(turn) });
      expect(report).toMatchObject({ result: 'fail', violation: { relation: 'intersecting' } });
      const { t } = report.violation as { t: number };
      const travel = Math.abs(t * turn);
      // The first strike is near the west direction and precedes the next revolution.
      expect(travel).toBeGreaterThan(turn > 0 ? 55 : 235);
      expect(travel).toBeLessThan(turn > 0 ? 110 : 290);
    }
  });

  it('normalizes a diagonal hinge axis and distinguishes the two rotation directions', async () => {
    // +120 about (1,1,1) cycles +X into +Y. -120 sends +X into +Z through negative Y.
    const transforms = [{ ...body, position: [-8, 39, -9] },
      { ...lid, pivot: [-40, 10, 10], position: [0, 0, 0], axis: [3, 3, 3] }];
    expect(await run({ transforms, motion: rotate(120) })).toMatchObject({
      result: 'fail', violation: { relation: 'intersecting' },
    });
    expectClear(await run({ transforms, motion: rotate(-120), required_gap_mm: 10 }), 10, Math.hypot(28, 29));
  });

  it('keeps a single instant of edge contact unresolved for a zero minimum', async () => {
    // Adjacent edges touch at t = 0.5. On either side, one of X or Y separates the cubes.
    const transforms = [body, { ...lid, position: [20, 40, 10] }];
    const args = { transforms, motion: slide(20, -20, 0) };
    expect(await run(args)).toMatchObject({ result: 'unverified', violation: null });
    expect(await run({ ...args, required_gap_mm: 0.1 })).toMatchObject({ result: 'fail' });
    expect(await run({ motion: slide(-10, 0, 0) })).toMatchObject({ result: 'unverified', violation: null });
  });

  it('detects initial containment even if the surfaces stay apart throughout the motion', async () => {
    const small = Buffer.from(cube);
    for (let face = 96; face < small.length; face += 50) {
      for (let i = face; i < face + 36; i += 4) small.writeFloatLE(small.readFloatLE(i) / 5, i);
    }
    const transforms = [body, { ...lid, pivot: [2, 2, 2], position: [10, 10, 10] }];
    expect(await run({ transforms, motion: slide(1, 2, 3) }, [cube, small])).toMatchObject({
      result: 'fail', violation: { t: 0, relation: 'intersecting', evidence: 'containment' },
    });
  });

  it('handles zero travel as a stationary check, including contact at a stop', async () => {
    for (const motion of [rotate(0), slide(0, 0, 0)]) {
      expectClear(await run({ motion, required_gap_mm: 9 }), 9, 10);
      const transforms = [body, { ...lid, position: [30, 10, 10] }];
      expect(await run({ transforms, motion })).toMatchObject({ result: 'unverified', violation: null });
    }
  });

  it('does not certify a stationary or tiny motion when the initial gap rounds up to the threshold', async () => {
    const transforms = [body, { ...lid, pivot: [1e-15, 0, 0], position: [22, 0, 0] }];
    for (const motion of [rotate(0), rotate(Number.MIN_VALUE), slide(0, 0, 0)]) {
      expect(await run({ transforms, motion, required_gap_mm: 2 })).toMatchObject({
        result: 'unverified', verified_until: null, lower_bound_mm: null,
      });
    }
  });

  it('keeps an observed failure on budget exhaustion and propagates cancellation', async () => {
    const solid = prepareSolid(cube);
    const travel = { kind: 'translation' as const, offset_mm: [-9, 0, 0] };
    const check = (step: () => Promise<void>) =>
      measureMotion(solid, body, solid, lid, travel, false, 4, step);
    let calls = 0;
    const interrupted = await check(async () => { if (++calls === 3) throw new MotionBudgetExceeded(); });
    expect(interrupted).toMatchObject({ result: 'fail', verified_until: 0, violation: { t: 1, gap_mm: 1 },
      lower_bound_mm: null, reason: expect.stringMatching(/budget/i) });
    await expect(check(async () => { throw new Error('cancelled'); })).rejects.toThrow('cancelled');
  });

  it('cannot certify a missing or numerically unusable placement', async () => {
    for (const args of [{ units: undefined }, { frame: undefined }, { transforms: undefined }, { transforms: [body] },
      { transforms: [body, { ...lid, axis: [0, 0, 0] }] },
      { transforms: [body, { ...lid, position: [1e20, 0, 0] }] }, { motion: slide(1e20, 0, 0) }]) {
      expect(await run(args)).toMatchObject({ result: 'unverified', violation: null });
    }
  });

  it('rejects ambiguous movers and motion definitions', async () => {
    for (const update of [{ transforms: [lid, lid] }, { motion: { ...rotate(90), part: 'ghost' } }]) {
      await expect(run(update)).rejects.toMatchObject({ code: 'CAD_ALIGNMENT_INVALID' });
    }
    for (const motion of [undefined, slide(1, 2), rotate(Infinity), { ...rotate(45), offset_mm: [1, 2, 3] }]) {
      expect(motionSchema.safeParse({ ...inputs, motion }).success).toBe(false);
    }
  });

  it('does not certify an unfinished sweep when the computation budget runs out', async () => {
    let ms = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => ms += 31_000);
    try {
      expect(await run({})).toMatchObject({ result: 'unverified', violation: null, reason: expect.stringMatching(/budget/i) });
    } finally { clock.mockRestore(); }
    expectClear(await run({ required_gap_mm: 0.5 }), 0.5, 1);
  });
});
