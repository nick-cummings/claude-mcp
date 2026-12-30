import { setImmediate } from 'node:timers/promises';
import { z } from 'zod';
import { assemblyMethod } from '../cad/assembly.js';
import { measureClearance } from '../cad/clearance.js';
import { withTolerance } from '../cad/print.js';
import { readyVisualization } from '../cad/readiness.js';
import { CadError, RENDER_MS } from '../cad/render.js';
import { sceneViews, type ScenePart } from '../cad/scene.js';
import { placeSolid, type Step } from '../cad/solid.js';
import { motionImage, movieSize, reportImage, reportSize, type Diagram } from '../cad/visual.js';
import { assemblySchema, checkBudget, measurePairs, planAssembly, type Pair } from './assembly.js';
import type { AttachmentOptions } from './attachments.js';
import { pack, withCadSlot } from './cad-output.js';
import { readParts, transformSchema } from './clearance.js';
import type { Execution } from './execution.js';
import { inspectionSchema } from './inspection.js';
import { MAX_MCP_RESPONSE_BYTES, result } from './results.js';

export const visualizationSchema = assemblySchema.extend({
  focus: z.array(transformSchema.shape.part).length(2).optional().describe('Two distinct part names, either order. By default show the first failed pair, then unresolved, moving or first available. All pairs are checked.'),
  surface_tolerance_mm: z.number().nonnegative().optional().describe('Reserve this allowance on each opposing surface in addition to the specified design gap.'),
  view: z.enum(sceneViews).optional().describe('Orthographic camera. Defaults to isometric.'),
  animation: z.boolean().optional().describe('Add a sampled looping GIF to the annotated PNG. Requires nonzero motion. The continuous checks determine the result.'),
  output_name: inspectionSchema.shape.output_name.describe('Optional new filename stem without extension for -report.png and -motion.gif.'),
});
type Input = z.infer<typeof visualizationSchema>;
const delivery = 'Require visualization.status rendered. Match each artifact to one embedded resource by URI, filename and MIME type. Decode the base64 blob and verify its byte count and SHA-256. Save the verified files once as new private ChatGPT Library files and link the exact filenames. Never overwrite inputs or link claude-output: URIs.';

function validate(args: Input) {
  const { focus, motion, output_name: stem, surface_tolerance_mm: tolerance = 0 } = args;
  const plan = planAssembly(args);
  if (focus && (focus[0] === focus[1] || focus.some(name => !args.parts.some(p => p.name === name)))) {
    throw new CadError('CAD_VISUAL_INVALID');
  }
  if (args.animation && (!motion || (motion.kind === 'rotation' ? !motion.angle_degrees : !motion.offset_mm.some(Boolean)))) {
    throw new CadError('CAD_VISUAL_INVALID');
  }
  if (stem && Buffer.byteLength(stem+'-report.png')>255) throw new CadError('CAD_FILENAME_INVALID');
  let largest = args.required_gap_mm ?? 0;
  for (const rule of args.rules ?? []) if (rule.kind === 'clearance') largest = Math.max(largest,rule.required_gap_mm);
  if (tolerance) withTolerance(largest,tolerance);
  return plan;
}

function selectPair(pairs: Pair[], focus: string[] | undefined) {
  if (focus) return pairs.find(p => focus.every(name => p.parts.includes(name)))!;
  return pairs.find(p => p.result === 'fail') ?? pairs.find(p => p.result === 'unverified') ??
    pairs.find(p => p.check === 'motion') ?? pairs[0]!;
}

// Only server-generated evidence selects the highlighted pose. A complete
// sweep certificate can contain a lower bound without a closest-point pair.
// Measure its starting pose independently for this picture only.
async function observation(pair: Pair, parts: ScenePart[], motion: Input['motion'], step: Step) {
  if (pair.violation) return { source: 'violation', ...pair.violation };
  if (pair.unresolved) return { source: 'unresolved', ...pair.unresolved };
  if (pair.endpoints?.length) {
    const first = pair.endpoints[0]!, last = pair.endpoints.at(-1)!;
    const scope = pair.rule?.kind === 'allow_touch' ? pair.rule.at : undefined;
    const repeats = motion?.kind === 'rotation' && Math.abs(motion.angle_degrees) > 360;
    const useLast = scope === 'end' || (scope === 'throughout' && !repeats &&
      last.gap_mm !== null && first.gap_mm !== null && last.gap_mm < first.gap_mm);
    return { source: 'endpoint', ...(useLast ? last : first) };
  }
  if (pair.witness) return { source: 'measurement', t: pair.t ?? 0, gap_mm: pair.gap_mm,
    witness: pair.witness, relation: pair.relation };
  if (pair.check !== 'motion' || pair.result !== 'pass') return;
  const [a,b] = parts.filter(p => p.role !== 'other').map(p => placeSolid(p.solid,p.pose));
  if (!a || !b) return;
  await step();
  return { source: 'start', t: 0, ...await measureClearance(a,b,pair.required_gap_mm,step) };
}

export function visualizeCadAssembly(args: Input, options: AttachmentOptions, call: Execution) {
  return withCadSlot(async () => {
    const plan = validate(args);
    call.enter('cad_setup');
    if (!await call.wait(readyVisualization())) throw new CadError('CAD_VISUAL_UNAVAILABLE');
    const { solids, parts } = await readParts(args,options,call);
    const stem = args.output_name ?? 'assembly-'+parts[0]!.sha256.slice(0,12);
    for (const suffix of args.animation ? ['-report.png','-motion.gif'] : ['-report.png']) {
      if (args.files.some(f => f.file_name?.trim().normalize().toLowerCase() === (stem+suffix).normalize().toLowerCase())) {
        throw new CadError('CAD_FILENAME_INVALID');
      }
    }
    call.enter('clearance');
    const budget = checkBudget(call);
    const { surface_tolerance_mm = 0, motion, view = 'isometric' } = args;
    const { pairs, summary } = await measurePairs(args,plan,solids,budget,
      surface_tolerance_mm ? { surface_tolerance_mm } : undefined);
    const overall = summary.fail ? 'fail' : summary.unverified ? 'unverified' : 'pass';
    const pair = selectPair(pairs,args.focus);
    const common = {
      status: 'checked', result: overall, parts, pairs, summary, frame: args.frame ?? null, units: args.units ?? null,
      transforms: args.transforms ?? [], motion: motion ?? null, required_gap_mm: args.required_gap_mm ?? 0,
      surface_tolerance_mm, budget_exhausted: budget.expired, method: assemblyMethod,
      limitations: 'Markers project through occluding faces. A witness is a measured example, possibly after first contact. The GIF samples motion and can skip events. Only the numeric checks establish coverage. No penetration depth, flexible motion or physical fit prediction.',
    };
    function missing(reason: string) {
      call.enter('delivery');
      return result({ ...common, visualization: { status: 'unverified', parts: pair.parts, reason }, artifacts: [] });
    }
    if (!args.units || !args.frame || plan.transforms.size !== parts.length) {
      return missing('Declare millimeters, a shared frame and every part placement to draw the assembly.');
    }
    const scene: ScenePart[] = parts.map(({name},i) => ({
      pose: plan.transforms.get(name)!, solid: solids[i]!,
      role: name === pair.parts[0] ? 'a' : name === pair.parts[1] ? 'b' : 'other',
    }));
    const index = parts.findIndex(p => p.name === motion?.part);
    call.enter('preview');
    const end = performance.now()+RENDER_MS;
    async function step() {
      await setImmediate();
      call.check();
      if (performance.now() >= end) throw new CadError('CAD_VISUAL_TIMEOUT');
    }
    const sample = await observation(pair,scene,motion,step);
    if (!sample?.witness || sample.gap_mm == null || !sample.relation) {
      return missing('The selected pair has no reliable witness. Inspect the numeric results.');
    }
    const { t, witness, gap_mm, relation, source } = sample;
    const info: Diagram = {
      names: pair.parts, result: pair.result, overall, t, view, witness, relation,
      movingPair: pair.check === 'motion', verified: pair.verified_until ?? null, gap: gap_mm,
      required: pair.required_gap_mm, touch: pair.rule?.kind === 'allow_touch' ? pair.rule.at : null, reserved: 2*surface_tolerance_mm,
    };
    try {
      const image = await reportImage(scene,info,motion,index,step);
      const output = [pack(image.png,stem+'-report.png','image/png')];
      let animation;
      if (args.animation && motion) {
        const bytes = Math.floor(MAX_MCP_RESPONSE_BYTES/4)*3 - image.png.length;
        const movie = await motionImage(scene,info,motion,index,step,bytes);
        const item = pack(movie.gif,stem+'-motion.gif','image/gif');
        output.push(item);
        animation = { file_name: item.metadata.file_name, width_px: movieSize[0], height_px: movieSize[1],
          frame_times: movie.times, marked_frame: movie.times.indexOf(t), sampled: true,
          coverage: movie.times.at(-1)! < 1 ? 'first_revolution' : 'requested_travel' };
      }
      call.enter('delivery');
      return result({
        ...common,
        visualization: {
          status: 'rendered', parts: pair.parts, result: pair.result, view, t, source, witness, gap_mm, relation,
          required_gap_mm: pair.required_gap_mm, verified_until: pair.verified_until ?? null,
          mesh_sha256: parts.map(p => p.sha256), legend: { a: pair.parts[0], b: pair.parts[1], other: 'gray' },
          report: { file_name: output[0]!.metadata.file_name, width_px: reportSize[0], height_px: reportSize[1],
            witness_px: image.projected, pixels_per_mm: image.pixels_per_mm },
          ...(animation ? { animation } : {}),
        },
        artifacts: output.map(a=>a.metadata), delivery,
      },output.map(a=>a.block));
    } catch (error) {
      if (error instanceof CadError && error.code === 'CAD_VISUAL_INVALID') {
        return missing('The assembly placements or scale cannot be resolved at this view and motion.');
      }
      throw error;
    }
  });
}
