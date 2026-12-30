import { describe, expect, it, vi } from 'vitest';
import { assemblySchema, checkCadAssembly } from '../src/claude/assembly.js';
import { Execution } from '../src/claude/execution.js';
import { getFixture, sha256 } from '../src/fixtures.js';

const cube = getFixture('cube.stl')!.data;
const pose = (part: string, x: number, y = 0, z = 0) => ({
  part, pivot: [0, 0, 0], axis: [0, 0, 1], angle_degrees: 0, position: [x, y, z],
});
const slide = (x: number) => ({ part: 'slider', kind: 'translation', offset_mm: [x, 0, 0] });
const gap = (a: string, b: string, required_gap_mm: number) => ({ parts: [a, b], kind: 'clearance', required_gap_mm });
const touch = (a: string, b: string, at = 'throughout') =>
  ({ parts: [a, b], kind: 'allow_touch', at, reason: 'Designed bearing surface' });
const left = pose('left', 0), slider = pose('slider', 22), right = pose('right', 55);
const track = [left, slider, right];

function fixture(placements: typeof track) {
  // Distinct headers make a part/file mix-up visible even with identical geometry.
  const files = placements.map(({ part: file_id }) => ({ file_id, download_url: 'https://files.oaiusercontent.com/' + file_id }));
  const meshes = new Map(files.map(file => {
    const data = Buffer.from(cube);
    data.write(file.file_id, 0);
    return [file.download_url, data];
  }));
  const parts = files.map(file => ({ name: file.file_id, sha256: sha256(meshes.get(file.download_url)!) }));
  const args = { files, parts, frame: 'assembly', units: 'mm', transforms: [...placements].reverse() };
  return { args, meshes };
}

async function run(placements: typeof track, overrides: Record<string, unknown> = {}) {
  const { args, meshes } = fixture(placements);
  const input = assemblySchema.parse({ ...args, ...overrides });
  const call = new Execution(new AbortController().signal);
  const downloader = vi.fn(async (url: string) => meshes.get(url)!);
  try {
    const reply = await checkCadAssembly(input, { downloader }, call);
    expect(downloader).toHaveBeenCalledTimes(args.files.length);
    expect(reply.structuredContent).toMatchObject({
      status: 'checked', parts: args.parts.map(part => ({ ...part, triangle_count: 12, bytes: cube.length })),
      motion: input.motion ?? null, required_gap_mm: input.required_gap_mm ?? 0,
    });
    return reply.structuredContent as { result: string; pairs: { parts: string[]; result: string }[] };
  } finally {
    call.close();
    expect(call.report().inference_attempts).toBe(0);
  }
}

describe('assembly clearance and contact rules', () => {
  it('checks every unordered pair in file order, including stationary pairs during motion', async () => {
    const placements = [...track, pose('bracket', 60, 3, 1)];
    // Only the fixed bracket and right stop overlap.
    expect(await run(placements, { motion: slide(10), required_gap_mm: 1 })).toMatchObject({
      result: 'fail', pairs: [
        { parts: ['left', 'slider'], result: 'pass' }, { parts: ['left', 'right'], result: 'pass' },
        { parts: ['left', 'bracket'], result: 'pass' }, { parts: ['slider', 'right'], result: 'pass' },
        { parts: ['slider', 'bracket'], result: 'pass' }, { parts: ['right', 'bracket'], result: 'fail' },
      ],
    });
  });

  it('applies clearance overrides to the named pair in either order and retains the global minimum elsewhere', async () => {
    // The moving cube starts 2 mm from the left and finishes 3 mm from the right.
    const args = { motion: slide(10), required_gap_mm: 2.5 };
    const relaxed = gap('slider', 'left', 1.5);
    const strict = gap('right', 'slider', 3.5);
    expect((await run(track, args)).pairs.map(p => p.result)).toEqual(['fail', 'pass', 'pass']);
    expect((await run(track, { ...args, rules: [relaxed] })).result).toBe('pass');
    for (const rules of [[relaxed, strict], [strict, relaxed]]) {
      const report = await run(track, { ...args, rules });
      expect(report.result).toBe('fail');
      expect(report.pairs.map(p => p.result)).toEqual(['pass', 'pass', 'fail']);
    }
  });

  it('admits a declared static bearing face without extending permission to adjacent pairs', async () => {
    const stack = [left, pose('slider', 20), pose('right', 40)];
    const rules = [touch('slider', 'left')];
    const partial = await run(stack, { rules });
    expect(partial.result).not.toBe('pass');
    expect(partial.pairs[0]!.result).toBe('pass');
    expect(partial.pairs[2]!.result).not.toBe('pass');
    expect((await run(stack, { rules: [...rules, touch('slider', 'right')] })).result).toBe('pass');
  });

  it('cannot exempt coincident geometry, overlapping solids or a transverse crossing', async () => {
    const rules = [touch('slider', 'left')];
    for (const x of [0, 10]) {
      expect((await run([left, pose('slider', x)], { rules })).result).not.toBe('pass');
    }
    expect((await run([left, pose('slider', 10, 3, 1)], { rules })).result).toBe('fail');
    // Neither endpoint nor the midpoint overlaps. A permission to touch must still detect the crossing.
    const sweep = [pose('slider', -35, 3, 1), left];
    expect((await run(sweep, { rules, motion: slide(145) })).result).toBe('fail');
    // Stopping exactly on the far face does not permit passage through the block.
    expect((await run(sweep, { rules: [touch('left', 'slider', 'end')], motion: slide(55) })).result).toBe('fail');
  });

  it('requires permission throughout for a slide along a bearing face', async () => {
    const parts = [left, pose('slider', 0, 0, 20)];
    for (const at of ['start', 'end', 'throughout']) {
      const report = await run(parts, { motion: slide(10), rules: [touch('left', 'slider', at)] });
      expect(report.result === 'pass').toBe(at === 'throughout');
    }
    const transforms = [left, { ...parts[1]!, axis: [0, 0, 0] }];
    expect((await run(parts, { transforms, rules: [touch('left', 'slider')] })).result).toBe('unverified');
  });

  it('allows a slider to depart one stop and arrive at another only at the declared endpoints', async () => {
    const stops = [left, pose('slider', 20), pose('right', 50)];
    const start = touch('slider', 'left', 'start'), end = touch('right', 'slider', 'end');
    for (const parts of [stops, [...stops].reverse()]) {
      const motion = slide(10);
      expect((await run(parts, { motion, rules: [end, start] })).result).toBe('pass');
      for (const rules of [[{ ...start, at: 'end' }, end], [start, { ...end, at: 'start' }]]) {
        expect((await run(parts, { motion, rules })).result).not.toBe('pass');
      }
    }
  });

  it('keeps evidence gaps local and gives observed failures precedence over missing evidence', async () => {
    for (const missing of [{ units: undefined }, { frame: undefined }, { transforms: undefined }]) {
      const report = await run(track, missing);
      expect(report.result).toBe('unverified');
      expect(report.pairs.map(p => p.result)).toEqual(['unverified', 'unverified', 'unverified']);
    }
    for (const transforms of [[left, right], [left, right, { ...slider, axis: [0, 0, 0] }]]) {
      const report = await run(track, { motion: slide(10), transforms });
      expect(report.result).toBe('unverified');
      expect(report.pairs.map(p => p.result)).toEqual(['unverified', 'pass', 'unverified']);
    }
    const mixed = await run(track, { transforms: [left, pose('right', 10, 3, 1)] });
    expect(mixed.result).toBe('fail');
    expect(mixed.pairs.map(p => p.result)).toEqual(['unverified', 'fail', 'unverified']);
  });

  it('rejects mismatched inputs, unknown names, self-pairs, conflicting rules and static endpoint rules', async () => {
    const { args } = fixture(track);
    for (const bad of [
      { files: args.files.slice(1) }, { parts: args.parts.slice(1) }, { parts: [args.parts[0], ...args.parts.slice(0, 2)] },
      { transforms: [left, left] }, { transforms: [pose('ghost', 0)] }, { motion: { ...slide(10), part: 'ghost' } },
      { rules: [gap('left', 'left', 1)] }, { rules: [gap('right', 'ghost', 1)] },
      { rules: [gap('slider', 'left', 1), touch('left', 'slider')] },
      { rules: [touch('left', 'right', 'start')] }, { motion: slide(10), rules: [touch('left', 'right', 'end')] },
    ]) {
      await expect(run(track, bad)).rejects.toMatchObject({ code: 'CAD_ASSEMBLY_INVALID' });
    }
    const parts = [...args.parts.slice(0, 2), { name: 'right', sha256: '0'.repeat(64) }];
    await expect(run(track, { parts })).rejects.toMatchObject({ code: 'CAD_HASH_MISMATCH' });
  });

  it('requires at least two meshes, a nonnegative gap and a specific contact scope and reason', () => {
    const { args } = fixture(track);
    for (const bad of [{ files: args.files.slice(0, 1) }, { parts: args.parts.slice(0, 1) },
      { rules: [gap('slider', 'left', -1)] }, { rules: [touch('slider', 'left', 'sometimes')] },
      { rules: [{ ...touch('slider', 'left'), reason: '' }] }, { rules: [{ ...touch('slider', 'left'), ignore: true }] },
    ]) expect(assemblySchema.safeParse({ ...args, ...bad }).success).toBe(false);
  });

  it('shares the computation budget across pairs, preserving failures and marking unfinished pairs unverified', async () => {
    const placements = [left, pose('slider', 10, 3, 1), ...Array.from({ length: 10 }, (_, i) => pose('post' + i, 50 + 30 * i))];
    let ms = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => ms += 500);
    try {
      const report = await run(placements);
      expect(report.result).toBe('fail');
      expect(report.pairs).toHaveLength(66);
      expect(report.pairs[0]!.result).toBe('fail');
      expect(report.pairs.map(p => p.result)).toContain('unverified');
    } finally { clock.mockRestore(); }
    expect((await run(track)).result).toBe('pass');
  });
});

describe('supporting plane certificates', () => {
  const wall = pose('stop', 0, 25, 1);
  const arm = { ...pose('slider', 0), pivot: [-5,20,0] };
  const rotation = (angle_degrees: number) => ({ part: 'slider', kind: 'rotation', angle_degrees });
  const stop = touch('stop', 'slider', 'end');

  it('proves hinge contact at a stop from either direction and retains endpoint evidence', async () => {
    // The corner (25,0) reaches y=25 at 90°. Until then all y coordinates are strictly smaller.
    for (const start of [0, 15, 60]) {
      const moving = { ...arm, angle_degrees: start };
      const checked = await run([moving, wall], { motion: rotation(90-start), rules: [stop] });
      expect(checked).toMatchObject({ result: 'pass', pairs: [{ relation: 'nonpenetrating',
        support: { evidence: 'supporting_plane', axis: 'y', direction: -1, relative_to: 'b', at: 'end' },
        endpoints: [{ t: 0, relation: 'separated' }, { t: 1, gap_mm: 0, relation: 'contact_or_overlap' }] }] });
    }
    const leaving = { ...arm, angle_degrees: 90, axis: [0,0,3] };
    expect((await run([wall, leaving], { motion: rotation(-75), rules: [{ ...stop, at: 'start' }] })).result).toBe('pass');
  });

  it('rejects a mid-arc crossing even though the arm ends flush with the declared stop', async () => {
    // (25,20) sweeps beyond the plane y=25 before returning to it.
    const through = { ...arm, pivot: [-5,0,0] };
    const checked = await run([pose('stop', -9, 25, 1), through], { motion: rotation(90), rules: [stop] });
    expect(checked).toMatchObject({ result: 'fail', pairs: [{ violation: { relation: 'intersecting' } }] });
  });

  it('uses exact coordinates for a tangency inside the sweep and never extends endpoint permission to it', async () => {
    // Maximum y is hypot(30,40) = 50 at an interior angle.
    const tangent = { ...arm, pivot: [-10,-20,0] };
    const limit = pose('stop', -9, 50, 1);
    const args = { motion: rotation(90), rules: [touch('stop', 'slider')] };
    expect(await run([limit, tangent], args)).toMatchObject({ result: 'pass', pairs: [{ support: { axis: 'y' } }] });
    expect((await run([limit, tangent], { ...args, rules: [stop] })).result).not.toBe('pass');
    const deeper = { ...tangent, position: [0, Number.MIN_VALUE, 0] };
    expect((await run([limit, deeper], args)).result).not.toBe('pass');
  });

  it('does not round an invalid transform or small overlap into a permitted touch', async () => {
    const seated = pose('slider', 20);
    const rules = [touch('left','slider')];
    for (const second of [{ ...seated, axis: [0,0,0] }, { ...seated, pivot: [1e-15,0,0] },
      { ...seated, angle_degrees: 1e-15 }]) {
      expect((await run([left, second], { rules })).result).not.toBe('pass');
    }
    expect((await run([left, { ...slider, pivot: [1e-15,0,0] }], { required_gap_mm: 2 })).result).toBe('unverified');
    const almost = { ...arm, angle_degrees: 1e-15 };
    expect((await run([wall, almost], { motion: rotation(90), rules: [stop] })).result).not.toBe('pass');
  });
});

describe('assembly resource limits', () => {
  it('rejects a manifest that cannot fit all pair rows before any download', async () => {
    const { args } = fixture(track);
    const many = Array.from({ length: 400 }, (_, i) => ({ name: 'part-' + i }));
    const input = assemblySchema.parse({ files: many.map(() => args.files[0]), parts: many });
    const call = new Execution(new AbortController().signal);
    const downloader = vi.fn(async () => cube);
    try {
      await expect(checkCadAssembly(input, { downloader }, call)).rejects.toMatchObject({ code: 'CAD_OUTPUT_TOO_LARGE' });
      expect(downloader).not.toHaveBeenCalled();
    } finally { call.close(); }
  });

  it('keeps cancellation separate from budget exhaustion and releases the CAD slot', async () => {
    const { args, meshes } = fixture(track);
    const controller = new AbortController();
    const call = new Execution(controller.signal);
    let n = 0;
    try {
      await expect(checkCadAssembly(assemblySchema.parse(args), { downloader: async url => {
        if (++n === 2) controller.abort();
        return meshes.get(url)!;
      } }, call)).rejects.toMatchObject({ code: 'RELAY_CANCELLED' });
      expect(n).toBe(2);
      expect(call.report().inference_attempts).toBe(0);
    } finally { call.close(); }
    expect((await run(track)).result).toBe('pass');
  });
});
