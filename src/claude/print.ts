import { z } from 'zod';
import { assessPrint, combine, printProfileSchema, withTolerance } from '../cad/print.js';
import { readyPrint } from '../cad/readiness.js';
import { CadError } from '../cad/render.js';
import { assemblySchema, checkBudget, measurePairs, planAssembly } from './assembly.js';
import type { AttachmentOptions } from './attachments.js';
import { withCadSlot } from './cad-output.js';
import { readParts, transformSchema } from './clearance.js';
import type { Execution } from './execution.js';
import { result } from './results.js';

const probeSchema = z.strictObject({
  part: transformSchema.shape.part,
  axis: z.enum(['x','y','z']).describe('Axis of the line in original STL print coordinates.'),
  at_mm: z.array(z.number()).length(2).describe('The other two coordinates in XYZ order. For a Y probe supply [X,Z].'),
});
export const printSchema = z.strictObject({
  ...assemblySchema.shape,
  files: z.array(assemblySchema.shape.files.element).min(1).describe('Binary STLs, each in its intended print orientation with Z up.'),
  parts: z.array(assemblySchema.shape.parts.element).min(1).describe('Unique part names in file order. Pin known SHA-256 values.'),
  units: assemblySchema.shape.units.describe('Declare mm when known. No rescaling or inferred units.'),
  profile: printProfileSchema.describe('Caller-supplied printer and material limits for all parts. No presets or calibration are inferred.'),
  wall_probes: z.array(probeSchema).optional().describe('Material chords to compare with min_wall_mm. These lines cannot establish a global minimum.'),
});
type Input = z.infer<typeof printSchema>;

function planPrint(args: Input) {
  const { profile, parts } = args;
  const probes = new Map(parts.map(p => [p.name, [] as z.infer<typeof probeSchema>[]]));
  if (parts.length === 1 && (args.motion || args.required_gap_mm !== undefined)) throw new CadError('CAD_PRINT_INVALID');
  for (const probe of args.wall_probes ?? []) {
    const list = probes.get(probe.part);
    if (!list || profile.min_wall_mm === undefined) throw new CadError('CAD_PRINT_INVALID');
    list.push(probe);
  }
  validateTolerance(profile, args);
  return { probes, plan: planAssembly(args) };
}

// Reject overflow before downloading any files.
export function validateTolerance(profile: Input['profile'], args: Pick<Input, 'rules' | 'required_gap_mm'>) {
  let largest = Math.max(profile.min_gap_mm ?? 0, profile.min_wall_mm ?? 0, args.required_gap_mm ?? 0);
  for (const rule of args.rules ?? []) if (rule.kind === 'clearance') largest = Math.max(largest, rule.required_gap_mm);
  withTolerance(largest, profile.surface_tolerance_mm);
}

export function checkCadPrint(args: Input, options: AttachmentOptions, call: Execution) {
  return withCadSlot(async () => {
    const { probes, plan } = planPrint(args);
    call.enter('cad_setup');
    if (!await call.wait(readyPrint())) throw new CadError('CAD_PRINT_UNAVAILABLE');
    const { parts, solids } = await readParts(args, options, call);
    const { profile } = args;
    call.enter('validation');
    const budget = checkBudget(call);
    const print_checks = [];
    const counts = { pass: 0, fail: 0, unverified: 0 };
    for (const [i, part] of parts.entries()) {
      const evidence = !args.units ? { result: 'unverified', reason: 'Declare millimeters to compare profile limits.' } as const
        : budget.expired ? { result: 'unverified', reason: 'The print computation budget expired.' } as const
        : await assessPrint(solids[i]!, profile, probes.get(part.name)!, budget.step, budget.account);
      counts[evidence.result]++;
      print_checks.push({ part: part.name, ...evidence });
    }
    call.enter('clearance');
    const { pairs, summary } = await measurePairs(args, plan, solids, budget, profile);
    call.enter('delivery');
    return result({
      status: 'checked', result: combine([...print_checks, ...pairs].map(r => r.result)),
      profile, units: args.units ?? null, frame: args.frame ?? null, parts, transforms: args.transforms ?? [],
      motion: args.motion ?? null, required_gap_mm: args.required_gap_mm ?? 0, print_checks, pairs,
      summary: { parts: counts, pairs: summary }, budget_exhausted: budget.expired,
      method: 'Each original STL separately, Z up and minimum Z on the bed. Reserve two surface tolerances for size, sampled wall chords and ordinary assembly gaps. Assembly poses apply only to pairs.',
      limitations: 'Caller limits only. A pass covers the configured checks and sampled lines. Overhangs are angle flags, not support predictions. No plate packing, slicing, calibration, shrinkage or flex simulation. A negative residual does not establish penetration. Pair witnesses follow file order.',
    });
  });
}
