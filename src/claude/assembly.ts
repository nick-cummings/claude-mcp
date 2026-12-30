import type { Vec } from '../cad/triangle-distance.js';
import { setImmediate } from 'node:timers/promises';
import { z } from 'zod';
import { assessPair, assemblyMethod } from '../cad/assembly.js';
import { MotionBudgetExceeded } from '../cad/motion.js';
import { withTolerance, type PrintProfile } from '../cad/print.js';
import type { Solid } from '../cad/solid.js';
import { readyAssembly } from '../cad/readiness.js';
import { CadError, RENDER_MS } from '../cad/render.js';
import type { AttachmentOptions } from './attachments.js';
import { withCadSlot } from './cad-output.js';
import { motionSchema, readParts, transformSchema } from './clearance.js';
import type { Execution } from './execution.js';
import { MAX_MCP_RESPONSE_BYTES, result } from './results.js';

const base = motionSchema.shape;
const names = z.array(transformSchema.shape.part).length(2).describe('Two different part names in either order.');
export const contactTimes = ['start', 'end', 'throughout'] as const;
export const ruleSchema = z.union([
  z.strictObject({ parts: names, kind: z.literal('clearance'), required_gap_mm: z.number().nonnegative() }),
  z.strictObject({ parts: names, kind: z.literal('allow_touch'), at: z.enum(contactTimes),
    reason: z.string().trim().min(1).describe('Identify the intended stop or bearing. This rule cannot permit penetration.') }),
]);
export const assemblySchema = z.strictObject({
  files: z.array(base.files.element).min(2).describe('Authorized binary STLs in the same order as parts, one per component.'),
  parts: z.array(base.parts.element).min(2).describe('Distinct part names. Pin each original file by SHA-256 when known.'),
  frame: base.frame, units: base.units,
  required_gap_mm: base.required_gap_mm.describe('Default minimum gap in mm for every pair. Omit for positive separation.'),
  transforms: z.array(transformSchema).optional().describe('Starting transform for every part. Missing placements remain unverified.'),
  motion: base.motion.optional().describe('Optionally rotate or slide one part continuously. Other pairs are checked statically.'),
  rules: z.array(ruleSchema).optional().describe('One override per unordered pair. allow_touch replaces its gap with nonpenetration. Use throughout for static pairs.'),
});

type Input = z.infer<typeof assemblySchema>;
type Rule = z.infer<typeof ruleSchema>;

export function planAssembly(args: Input) {
  const invalid = () => { throw new CadError('CAD_ASSEMBLY_INVALID'); };
  const indices = new Map(args.parts.map((p, i) => [p.name, i]));
  const transforms = new Map((args.transforms ?? []).map(t => [t.part, t]));
  if (indices.size !== args.parts.length || indices.size !== args.files.length ||
      transforms.size !== (args.transforms?.length ?? 0) || args.transforms?.some(t => !indices.has(t.part)) ||
      (args.motion && !indices.has(args.motion.part))) invalid();
  const rules = new Map<string, Rule>();
  for (const rule of args.rules ?? []) {
    const i = indices.get(rule.parts[0]!), j = indices.get(rule.parts[1]!);
    if (i === undefined || j === undefined || i === j) return invalid();
    const key = i < j ? i + ':' + j : j + ':' + i;
    if (rules.has(key) || (rule.kind === 'allow_touch' && rule.at !== 'throughout' &&
        (!args.motion || !rule.parts.includes(args.motion.part)))) invalid();
    rules.set(key, rule);
  }
  // At a minimum each pair needs both names and a result in both
  // representations. Reject impossible manifests before downloading.
  const n = args.parts.length;
  const nameBytes = args.parts.reduce((sum, p) => sum + Buffer.byteLength(JSON.stringify(p.name)), 0);
  if ((n - 1) * (2 * nameBytes + n * 30) > MAX_MCP_RESPONSE_BYTES) throw new CadError('CAD_OUTPUT_TOO_LARGE');
  return { rules, transforms };
}

export function checkBudget(call: Execution) {
  const end = performance.now() + RENDER_MS;
  let expired = false, bytes = 0;
  return {
    get expired() { return expired; },
    async step() {
      await setImmediate();
      call.check();
      if (performance.now() >= end) {
        expired = true;
        throw new MotionBudgetExceeded();
      }
    },
    account(row: unknown) {
      bytes += 2 * Buffer.byteLength(JSON.stringify(row));
      if (bytes > MAX_MCP_RESPONSE_BYTES) throw new CadError('CAD_OUTPUT_TOO_LARGE');
    },
  };
}

type Sample = { gap_mm: number | null; witness?: { a: Vec; b: Vec } | null;
  relation?: string; t: number; evidence?: string };
export type Pair = {
  parts: string[]; required_gap_mm: number; t?: number; relation?: string;
  witness?: Sample['witness']; evidence?: string; unresolved?: Sample | null;
  reserved_mm?: number; residual_gap_mm?: number | null;
  result: 'pass' | 'fail' | 'unverified'; rule: Rule | null; check: string;
  endpoints?: (Sample & { epsilon_mm: number })[];
  gap_mm?: number | null; lower_bound_mm?: number | null; verified_until?: number | null;
  violation?: Sample | null; epsilon_mm?: number | null;
};

function printPair(row: Pair, design_gap_mm: number, tolerance: number) {
  const reserved_mm = 2 * tolerance;
  // A tight supporting plane can bound a pair separated along another
  // axis. Only a static pair's sole observation covers the whole check.
  const observation = row.check === 'static' ? row.endpoints?.[0] : undefined;
  const measured = row.gap_mm ?? observation?.gap_mm;
  const gap = measured ?? row.lower_bound_mm ?? row.violation?.gap_mm;
  const residual = { design_gap_mm, reserved_mm, residual_gap_mm: gap == null ? null : gap - reserved_mm,
    residual_basis: gap == null ? null : measured != null ? 'measured' : row.lower_bound_mm != null ? 'bound' : 'witness' };
  // An authorized nominal stop is never evidence that printed parts will
  // remain nonpenetrating. Preserve the original result and coverage.
  if (row.rule?.kind === 'allow_touch' && tolerance > 0 &&
      (row.result !== 'pass' || gap == null || gap - reserved_mm <= (row.epsilon_mm ?? observation?.epsilon_mm ?? 0))) {
    const nominal = { ...row, ...residual, nominal_result: row.result,
      nominal_verified_until: row.verified_until ?? null, verified_until: null };
    if (row.result !== 'pass') return nominal;
    return { ...nominal, result: 'unverified',
      reason: 'Nominal touch is allowed. The available gap does not establish nonpenetration under the surface tolerance.' } as const;
  }
  return { ...row, ...residual };
}

export async function measurePairs(args: Input, plan: ReturnType<typeof planAssembly>, solids: Solid[],
  budget: ReturnType<typeof checkBudget>, profile?: Pick<PrintProfile, 'min_gap_mm' | 'surface_tolerance_mm'>) {
  const { rules, transforms } = plan;
  const n = args.parts.length;
  const summary = { pass: 0, fail: 0, unverified: 0 };
  const pairs: Pair[] = [];
  const unknown = (reason: string) => ({ result: 'unverified', reason } as const);
  const timeout = unknown('The assembly computation budget expired before this pair could be verified.');
  const required_gap_mm = args.required_gap_mm ?? 0;
  for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) {
    const a = args.parts[i]!.name, b = args.parts[j]!.name;
    const rule = rules.get(i + ':' + j);
    const motion = args.motion && [a,b].includes(args.motion.part) ? args.motion : undefined;
    const first = motion?.part === a;
    const design = !rule ? required_gap_mm : rule.kind === 'clearance' ? rule.required_gap_mm : 0;
    const allow = rule?.kind === 'allow_touch' ? rule.at : undefined;
    const gap = !profile || allow ? design : withTolerance(Math.max(design, profile.min_gap_mm ?? 0), profile.surface_tolerance_mm);
    const x = transforms.get(a), y = transforms.get(b);
    let measurement;
    if (!args.frame || !args.units) measurement = unknown('Declare a common frame and millimeters for all inputs.');
    else if (!x || !y) measurement = unknown('A transform for each part in this pair is required.');
    else if (budget.expired) measurement = timeout;
    else {
      const left = { solid: solids[i]!, pose: x }, right = { solid: solids[j]!, pose: y };
      try {
        await budget.step();
        measurement = await assessPair(first ? right : left, first ? left : right, first, motion, gap, allow, budget.step);
      } catch (error) {
        if (!(error instanceof MotionBudgetExceeded)) throw error;
        measurement = timeout;
      }
    }
    const row = { parts: [a,b], check: motion ? 'motion' : 'static', required_gap_mm: gap, rule: rule ?? null, ...measurement };
    const assessed = profile ? printPair(row, design, profile.surface_tolerance_mm) : row;
    budget.account(assessed);
    summary[assessed.result]++;
    pairs.push(assessed);
  }
  return { pairs, summary };
}

export function checkCadAssembly(args: Input, options: AttachmentOptions, call: Execution) {
  return withCadSlot(async () => {
    const plan = planAssembly(args);
    call.enter('cad_setup');
    if (!await call.wait(readyAssembly())) throw new CadError('CAD_ASSEMBLY_UNAVAILABLE');
    const { solids, parts } = await readParts(args, options, call);
    call.enter('clearance');
    const budget = checkBudget(call);
    const { pairs, summary } = await measurePairs(args, plan, solids, budget);
    call.enter('delivery');
    return result({
      status: 'checked', result: summary.fail ? 'fail' : summary.unverified ? 'unverified' : 'pass',
      frame: args.frame ?? null, units: args.units ?? null, parts, transforms: args.transforms ?? [],
      motion: args.motion ?? null, required_gap_mm: args.required_gap_mm ?? 0, pairs, summary, budget_exhausted: budget.expired,
      method: assemblyMethod,
      limitations: 'Witness points a and b follow each pair in file order. Time t is the fraction of signed travel. A permitted touch proves nonpenetration only, without requiring actual contact. Bounds are conservative. No self-intersection certification, flex, tolerances or physical fit prediction.',
    });
  });
}
