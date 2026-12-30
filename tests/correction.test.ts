import { describe, expect, it, vi } from 'vitest';
import { Execution } from '../src/claude/execution.js';
import { generateCad, generationSchema } from '../src/claude/generation.js';
import { ClaudeProvider } from '../src/claude/provider.js';
import { boreFixture, getFixture, sha256 } from '../src/fixtures.js';
import { vaultFixture } from './credentials-fixtures.js';

const cube = getFixture('cube.stl')!.data;
const roller = boreFixture();
const upper = { name: 'upper', attachment: 1, sha256: sha256(cube) };
const lower = { name: 'lower', attachment: 3, sha256: sha256(roller) };
const plate = (width: number) => `cube([20,${width},20]);`;
const pose = (part: string, x: number, y: number) => ({
  part, pivot: [0,0,0], axis: [0,0,1], angle_degrees: 0, position: [x,y,0],
});
const wall = { kind: 'wall', probe: 1 };
const gap = { kind: 'pair', other: 'upper' };
const probe = { axis: 'y', at_mm: [7,8] };
const slide = {
  targets: [wall], companions: [upper], transforms: [pose('upper',0,3), pose('plate',-30,0)],
  motion: { part: 'plate', kind: 'translation', offset_mm: [60,0,0] },
  profile: { printer: 'Fixture', material: 'Example', build_volume_mm: [30,30,30],
    surface_tolerance_mm: 0.125, min_wall_mm: 1, min_gap_mm: 1 },
  wall_probes: [probe],
};
// The cube starts at Y=3. The 10 mm radius roller reaches Y=-1.5.
// List the companions in reverse attachment order to exercise index binding.
const guides = {
  targets: [gap], required_gap_mm: 1, companions: [lower, upper],
  transforms: [pose('lower',10,-11.5), pose('plate',0,0), pose('upper',0,3)],
};

async function run(original: string, options: { companions: typeof upper[] } & Record<string, unknown>, candidate?: string) {
  const source = Buffer.from(original);
  const files = ['upper.stl', 'plate.scad', 'lower.stl'].slice(0, options.companions.length + 1)
    .map(file_name => ({ file_id: file_name, file_name, download_url: 'https://files.oaiusercontent.com/' + file_name }));
  const args = generationSchema.parse({
    model: 'claude-test', mode: 'revise', description: 'Correct the slider.', requirements: ['Keep the assembly fit.'],
    output_name: 'Revised', exports: ['stl'], files, source: { attachment: 2, sha256: sha256(source) },
    correction: { authorized: true, units: 'mm', part: 'plate', frame: 'assembly', ...options },
  });
  const downloader = vi.fn(async (url: string) => [cube,source,roller][files.findIndex(f => f.download_url === url)]!);
  const provider = new ClaudeProvider({ vault: vaultFixture().vault });
  const message = vi.spyOn(provider, 'message').mockImplementation(async (_, { model }, call) => {
    call!.dispatch();
    const reply = { id: 'test', model, text: candidate ?? '', stopReason: 'end_turn',
      usage: { inputTokens: 123, outputTokens: 10, cacheCreationInputTokens: 0, cacheReadInputTokens: 0 } };
    call!.received(reply);
    return reply;
  });
  const call = new Execution(new AbortController().signal);
  try {
    const reply = await generateCad(args, { provider, downloader, ownerId: 'test', origin: 'https://relay.invalid' }, call);
    expect(message).toHaveBeenCalledTimes(candidate ? 1 : 0);
    expect(call.report().inference).toBe(candidate ? 'response_received' : 'not_sent');
    if (reply.structuredContent?.error === 'CAD_INPUT_INVALID') expect(downloader).not.toHaveBeenCalled();
    if (candidate) {
      expect(downloader.mock.calls.map(([url]) => url).sort()).toEqual(files.map(f => f.download_url).sort());
      expect(reply.structuredContent).toMatchObject({ correction: {
        base: { source_sha256: sha256(source) }, candidate: { source_sha256: sha256(Buffer.from(candidate)) },
        approval: 'not_granted', finding_review: 'not_performed',
      } });
    }
    if (reply.isError) {
      expect(reply.content).toHaveLength(1);
      expect(reply.structuredContent).not.toHaveProperty('artifacts');
      if (candidate) expect(JSON.stringify(reply)).not.toContain(candidate);
    }
    return reply;
  } finally { call.close(); }
}

describe('one-candidate CAD correction', { timeout: 30_000 }, () => {
  it.each([
    { reason: 'duplicate targets', options: { ...slide, targets: [wall, wall] } },
    { reason: 'missing frame', options: { ...slide, frame: undefined } },
    { reason: 'missing placement', options: { ...slide, transforms: [pose('upper',0,3)] } },
    { reason: 'zero rotation axis', options: { ...slide, transforms: [
      pose('upper',0,3), { ...pose('plate',-30,0), axis: [0,0,0] },
    ] } },
    { reason: 'companion mapped to source', options: { ...slide, companions: [{ ...upper, attachment: 2 }] } },
    { reason: 'duplicate companion index', options: { ...guides, companions: [upper, { ...lower, attachment: 1 }] } },
    { reason: 'wall minimum without probes', options: { ...slide, wall_probes: [] } },
    { reason: 'probes without wall minimum', options: { ...slide, profile: { ...slide.profile, min_wall_mm: undefined } } },
    { reason: 'gap minimum without companions', options: {
      companions: [], frame: undefined, targets: [wall], profile: slide.profile, wall_probes: [probe],
    } },
  ])('rejects $reason before downloading files or calling Claude', async ({ options }) => {
    expect(await run(plate(0.5), options)).toMatchObject({ isError: true, structuredContent: { error: 'CAD_INPUT_INVALID' } });
  });

  it('repairs a local wall and verifies the full slide against the same pinned companion', async () => {
    const reply = await run(plate(0.5), slide, plate(1.5));
    const mesh = reply.content[2];
    if (mesh?.type !== 'resource' || !('blob' in mesh.resource)) throw new Error('Missing candidate mesh');
    const digest = sha256(Buffer.from(mesh.resource.blob, 'base64'));
    expect(reply.content[1]).toMatchObject({ type: 'resource', resource: { text: plate(1.5) } });
    expect(reply.structuredContent).toMatchObject({
      status: 'validated', source: { attachment: 2 }, artifacts: [{ file_name: 'Revised.scad' }, { sha256: digest }],
      correction: { result: 'pass', candidate: { mesh_sha256: digest }, checks: expect.arrayContaining([
        expect.objectContaining({ target: wall, selected: true, change: 'improved',
          before: expect.objectContaining({ result: 'fail', measured_mm: 0.5 }),
          after: expect.objectContaining({ result: 'pass', measured_mm: 1.5 }) }),
        expect.objectContaining({ target: gap, selected: false, change: 'preserved',
          after: expect.objectContaining({ result: 'pass', check: 'motion', verified_until: 1, required_gap_mm: 1.25 }) }),
      ]) },
    });
  });

  it.each([
    // Both endpoints clear the cube. At mid-slide the nominal gap is 1.125 mm, below 1 + 2 * 0.125.
    { candidate: plate(1.875), target: gap, change: 'regressed', result: 'fail' },
    { candidate: plate(1.125), target: wall, change: 'still_failing', result: 'fail' },
    { candidate: 'translate([50,0,0])' + plate(1.5), target: wall, change: 'unverified', result: 'unverified' },
  ])('withholds both files when a check is $change', async ({ candidate, target, change, result }) => {
    expect(await run(plate(0.5), slide, candidate)).toMatchObject({
      isError: true, structuredContent: { status: 'failed', error: 'CAD_CORRECTION_REJECTED',
        correction: { result, checks: expect.arrayContaining([expect.objectContaining({ target, change })]) } },
    });
  });

  it('cannot fix the upper gap at the cost of the lower gap', async () => {
    const reply = await run(plate(2.5), guides, 'translate([0,-1,0])' + plate(2.5));
    expect(reply).toMatchObject({ isError: true, structuredContent: { error: 'CAD_CORRECTION_REJECTED',
      correction: { result: 'fail', checks: expect.arrayContaining([
        expect.objectContaining({ target: gap, change: 'improved', after: expect.objectContaining({ gap_mm: 1.5 }) }),
        expect.objectContaining({ target: { kind: 'pair', other: 'lower' }, change: 'regressed',
          after: expect.objectContaining({ gap_mm: 0.5 }) }),
        expect.objectContaining({ target: { kind: 'fixed_pair', parts: ['upper','lower'] }, change: 'preserved' }),
      ]) } } });
  });

  it.each([
    { reason: 'already passing target', original: plate(1.5), options: slide },
    { reason: 'unverified second probe', original: plate(0.5),
      options: { ...slide, wall_probes: [probe, { ...probe, at_mm: [50,8] }] } },
    { reason: 'untargeted bed contact failure', original: plate(0.5),
      options: { ...slide, profile: { ...slide.profile, min_bed_contact_mm2: 15 } } },
    { reason: 'impossible clearance between fixed parts', original: plate(2.5),
      options: { ...guides, rules: [{ parts: ['lower','upper'], kind: 'clearance', required_gap_mm: 5 }] } },
  ])('stops before inference for $reason', async ({ original, options }) => {
    expect(await run(original, options)).toMatchObject({ isError: true, structuredContent: { error: 'CAD_CORRECTION_BASELINE' } });
  });

  it('checks the second companion pin even though only the first is targeted', async () => {
    const options = { ...guides, companions: [upper, { ...lower, sha256: upper.sha256 }] };
    expect(await run(plate(2.5), options)).toMatchObject({ isError: true, structuredContent: { error: 'CAD_HASH_MISMATCH' } });
  });
});
