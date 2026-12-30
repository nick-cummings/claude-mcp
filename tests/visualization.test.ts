import { inflateSync } from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';
import { Execution } from '../src/claude/execution.js';
import { visualizationSchema, visualizeCadAssembly } from '../src/claude/visualization.js';
import { bounded, MAX_MCP_RESPONSE_BYTES } from '../src/claude/results.js';
import { getFixture, sha256 } from '../src/fixtures.js';
import { readyVisualization } from '../src/cad/readiness.js';
import { schedule } from '../src/cad/visual.js';
import { Gif } from '../src/cad/gif.js';

const cube = getFixture('cube.stl')!.data;
const parts = ['fixed','moving'].map(name => ({ name, sha256: sha256(cube) }));
const files = parts.map(({name}) => ({ file_id: name, download_url: 'https://files.oaiusercontent.com/'+name }));
const pose = (part: string, x: number, y=0, z=0) => ({
  part, position: [x,y,z], pivot: [0,0,0], axis: [0,0,1], angle_degrees: 0,
});
const fixed = pose('fixed',0);
const slide = (x: number) => ({ part: 'moving', kind: 'translation', offset_mm: [x,0,0] });
const touch = [{ parts: ['moving','fixed'], kind: 'allow_touch', at: 'end', reason: 'Stop' }];

async function run(extra: Record<string,unknown> = {}, controller = new AbortController()) {
  const args = visualizationSchema.parse({ files, parts, units: 'mm', frame: 'test',
    transforms: [fixed,pose('moving',22)], view: 'top', ...extra });
  const call = new Execution(controller.signal);
  try {
    const reply = await visualizeCadAssembly(args,{ downloader: async () => cube },call);
    expect(reply.isError).not.toBe(true);
    return reply;
  } finally {
    call.close();
    expect(call.report().inference_attempts).toBe(0);
  }
}

function report(reply: Awaited<ReturnType<typeof run>>) {
  const block = reply.content[1];
  if (block?.type !== 'resource' || !('blob' in block.resource)) throw new Error('Expected report PNG');
  return Buffer.from(block.resource.blob,'base64');
}

describe('measured assembly visualizations', {timeout:30_000}, () => {
  it('projects the exact pinned witnesses through the top camera and draws both markers', async () => {
    const reply = await run({ required_gap_mm: 3, focus: ['moving','fixed'] });
    const png = report(reply);
    expect(png.readUInt32BE(16)).toBe(1200);
    expect(png.readUInt32BE(20)).toBe(680);
    const raw = inflateSync(png.subarray(41,41+png.readUInt32BE(33)));
    const scale = 0.84 * 742 / 42;
    const data = reply.structuredContent!;
    const info = data.visualization as { witness: {a:number[]; b:number[]}; report:{witness_px:{a:number[];b:number[]}} };
    expect(data).toMatchObject({ result:'fail', visualization: { source:'measurement', gap_mm:2,
      required_gap_mm:3, mesh_sha256: parts.map(p=>p.sha256), parts:['fixed','moving'], result:'fail',
      report:{ pixels_per_mm:expect.closeTo(scale,7) } } });
    for (const key of ['a','b'] as const) {
      const [x,y] = info.report.witness_px[key];
      const [u,v] = info.witness[key];
      expect(x).toBeCloseTo(407+(u!-21)*scale,8);
      expect(y).toBeCloseTo(338-(v!-10)*scale,8);
      expect(raw.readUIntBE(Math.floor(y!)*3601+1+3*Math.floor(x!),3)).toBe(0xc52c46);
    }
    const again = await run({ required_gap_mm: 3 });
    expect(sha256(report(again))).toBe(sha256(png));
    // The delivery envelope must include the whole requested resource.
    expect(()=>bounded(reply,'a'.repeat(MAX_MCP_RESPONSE_BYTES))).toThrow();
  });

  it('retains a crossing between samples with the moving part first and both endpoints clear', async () => {
    const motion = { part: 'fixed', kind:'translation', offset_mm:[145,0,0] };
    const reply = await run({ motion, transforms:[pose('moving',0),pose('fixed',-35,3,1)], animation:true });
    const { pairs,visualization } = reply.structuredContent!;
    const v = (pairs as {violation:{t:number;witness:unknown}}[])[0]!.violation;
    expect(145*v.t).toBeGreaterThan(15);
    expect(145*v.t).toBeLessThan(15.001);
    expect(visualization).toMatchObject({ source:'violation', t:v.t, witness:v.witness, gap_mm:0, relation:'intersecting' });
    const {frame_times,marked_frame} = (visualization as {animation:{frame_times:number[];marked_frame:number}}).animation;
    expect(frame_times).toHaveLength(26);
    expect(frame_times[marked_frame]).toBe(v.t);
    expect(frame_times[0]).toBe(0);
    expect(frame_times.at(-1)).toBe(1);
    expect(frame_times).toEqual([...new Set(frame_times)].sort((a,b)=>a-b));
    expect(reply.content).toHaveLength(3);
  });

  it('uses a measured start pose for a clear sweep without relabeling its lower bound', async () => {
    const reply = await run({ motion:slide(-5),transforms:[fixed,pose('moving',30)] });
    expect(reply.structuredContent).toMatchObject({result:'pass',pairs:[{verified_until:1}],
      visualization:{source:'start',gap_mm:10,t:0,relation:'separated'}});
    const [pair] = reply.structuredContent!.pairs as {lower_bound_mm:number}[];
    expect(pair!.lower_bound_mm).toBeLessThanOrEqual(5);
  });

  it('separates nominal allowed stops from unresolved tolerance and unresolved contact', async () => {
    const args = { motion:slide(-2),rules:touch };
    expect((await run(args)).structuredContent).toMatchObject({ result:'pass',
      visualization:{source:'endpoint',gap_mm:0,t:1,verified_until:1} });
    expect((await run({ ...args,surface_tolerance_mm:0.1 })).structuredContent).toMatchObject({
      result:'unverified',visualization:{ result:'unverified',source:'endpoint',gap_mm:0,t:1,verified_until:null } });
    const throughout = [{ ...touch[0], at:'throughout' }];
    expect((await run({ ...args,rules:throughout,surface_tolerance_mm:0.1 })).structuredContent).toMatchObject({
      result:'unverified',visualization:{source:'endpoint',gap_mm:0,t:1} });
    const withoutRule = (await run({motion:slide(-2)})).structuredContent!;
    expect(withoutRule).toMatchObject({ result:'unverified',visualization:{
      result:'unverified',relation:'contact_or_overlap',source:'unresolved',t:expect.closeTo(1,8),
    } });
  });

  it('copies an unresolved sample time without snapping it to an endpoint', async () => {
    const r = (await run({motion:slide(-2)})).structuredContent!;
    const sample = (r.pairs as {unresolved:{t:number}}[])[0]!.unresolved;
    expect(r.visualization).toMatchObject({t:sample.t,source:'unresolved'});
  });

  it('includes the actual signed hinge witness and limits repeated motion pictures to one full turn', async () => {
    const moving = { ...pose('moving',0), pivot:[-5,0,0] };
    const motion = {part:'moving',kind:'rotation' as const,angle_degrees:720};
    const { structuredContent: answer } = await run({ transforms:[moving,pose('fixed',-9,25,1)],motion });
    const { t } = (answer!.pairs as { violation:{t:number} }[])[0]!.violation;
    expect(t).toBeGreaterThan(0);
    expect(t).toBeLessThan(0.125);
    expect(answer).toMatchObject({ result:'fail',visualization:{source:'violation',t,relation:'intersecting'} });
    for (const angle_degrees of [720,-720]) {
      const times = schedule({ ...motion,angle_degrees },t);
      expect(times).toContain(t);
      expect(times.at(-1)).toBe(0.5);
    }
  });

  it('never draws invented placements or accepts user-supplied collision evidence', async () => {
    const invalid = { ...fixed, axis:[0,0,0] };
    expect((await run({ transforms:[invalid,pose('moving',24)] })).structuredContent)
      .toMatchObject({ result:'unverified',visualization:{status:'unverified'},artifacts:[] });
    await expect(run({animation:true,motion:slide(0)})).rejects.toMatchObject({ code:'CAD_VISUAL_INVALID' });
    await expect(run({output_name:'a'.repeat(245)})).rejects.toMatchObject({ code:'CAD_FILENAME_INVALID' });
    await expect(run({files:[{...files[0],file_name:'MODEL-REPORT.PNG'},files[1]],output_name:'model'}))
      .rejects.toMatchObject({code:'CAD_FILENAME_INVALID'});
    await expect(run({violation:{t:0}})).rejects.toThrow();
  });

  it('cancels during GIF encoding, returns no partial PNG and releases the slot', async () => {
    await readyVisualization();
    const controller = new AbortController();
    const spy = vi.spyOn(Gif.prototype,'add').mockImplementationOnce(()=>controller.abort());
    try {
      await expect(run({animation:true,motion:slide(3)},controller)).rejects.toMatchObject({code:'RELAY_CANCELLED'});
    } finally { spy.mockRestore(); }
    expect((await run()).structuredContent).toMatchObject({result:'pass'});
  });
});
