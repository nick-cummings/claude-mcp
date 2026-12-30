import type { Pair } from '../claude/assembly.js';
import { dimensionNames, reading, transition, type Dimension, type MeasuredRevision } from './comparison.js';
import type { BoundsCheck } from './mesh.js';
import type { assessPrint, PrintProfile } from './print.js';

export type Target =
  | { kind: 'dimension'; dimension: Dimension }
  | { kind: 'pair'; other: string }
  | { kind: 'build'; axis: 'x' | 'y' | 'z' }
  | { kind: 'wall'; probe: number }
  | { kind: 'bed_contact' }
  | { kind: 'overhang' };
type Criterion = Target | { kind: 'fixed_pair'; parts: string[] };
type Evidence = { result: Pair['result']; [key: string]: unknown };
export type Reading = { target: Criterion; evidence: Evidence };

// Keep the original part order in evidence so witness coordinates remain
// attributable. Only the identity of a fixed pair is unordered.
export function targetKey(target: Criterion): string {
  switch (target.kind) {
    case 'dimension': return 'dimension:' + target.dimension;
    case 'pair': return 'pair:' + target.other;
    case 'fixed_pair': return 'fixed_pair:' + JSON.stringify([...target.parts].sort());
    case 'build': return 'build:' + target.axis;
    case 'wall': return 'wall:' + target.probe;
    case 'bed_contact': case 'overhang': return target.kind;
  }
}

export function measurements(part: string, revision: MeasuredRevision, bounds: BoundsCheck | undefined,
  print: Awaited<ReturnType<typeof assessPrint>> | undefined, pairs: Pair[], profile?: PrintProfile): Reading[] {
  const rows: Reading[] = [];
  for (const dimension of dimensionNames) {
    const value = reading(revision, dimension, bounds);
    if (!value) continue;
    const result = value.result === 'pass' || value.result === 'fail' ? value.result : 'unverified';
    rows.push({ target: { kind: 'dimension', dimension }, evidence: { ...value, result } });
  }
  if (print) {
    for (const axis of ['x', 'y', 'z'] as const) {
      const row = print.build.axes.find(a => a.axis === axis);
      rows.push({ target: { kind: 'build', axis }, evidence: row ?? { result: 'unverified' } });
    }
    // An interrupted surface scan yields no face rows. Recover the requested
    // checks from the profile so that missing evidence can never count as a pass.
    for (const kind of ['bed_contact', 'overhang'] as const) {
      const row = print[kind];
      const field = kind === 'bed_contact' ? 'min_bed_contact_mm2' : 'max_overhang_degrees';
      const limit = profile?.[field];
      if (row?.result === 'not_requested' || (!row && profile && limit === undefined)) continue;
      const evidence: Evidence = row ? { ...row, result: row.result } : { result: 'unverified', reason: print.reason };
      if (limit !== undefined) evidence[field] = limit;
      rows.push({ target: { kind }, evidence });
    }
    const { walls } = print;
    if (walls.result !== 'not_requested') {
      for (let probe = 1; probe <= Math.max(1, walls.requested); probe++) {
        const row = walls.probes[probe - 1] ?? { result: 'unverified', reason: walls.reason ?? print.reason };
        rows.push({ target: { kind: 'wall', probe }, evidence: { ...row, required_mm: walls.required_mm } });
      }
    }
  }
  for (const pair of pairs) {
    const [a,b] = pair.parts;
    const target: Criterion = a === part || b === part ? { kind: 'pair', other: a === part ? b! : a! }
      : { kind: 'fixed_pair', parts: pair.parts };
    rows.push({ target, evidence: pair });
  }
  return rows;
}

export function baselineEligible(readings: Reading[], targets: Target[]): boolean {
  const pending = new Set(targets.map(targetKey));
  if (!pending.size || pending.size !== targets.length) return false;
  const seen = new Set<string>();
  for (const { target, evidence } of readings) {
    const key = targetKey(target);
    const selected = target.kind !== 'fixed_pair' && pending.delete(key);
    if (seen.has(key) || evidence.result !== (selected ? 'fail' : 'pass')) return false;
    seen.add(key);
  }
  return pending.size === 0;
}

// Compare the union, including requested targets that never produced a row.
// A measured failure takes precedence over incomplete checks elsewhere.
export function compareCorrection(before: Reading[], after: Reading[], targets: Target[]) {
  const selected = new Set(targets.map(targetKey));
  const rows = new Map<string, { target: Criterion; before?: Evidence; after?: Evidence }>();
  function add(target: Criterion) {
    const key = targetKey(target);
    if (!rows.has(key)) rows.set(key, { target });
    return rows.get(key)!;
  }
  for (const { target, evidence } of before) add(target).before = evidence;
  for (const { target, evidence } of after) add(target).after = evidence;
  for (const target of targets) add(target);
  const missing: Evidence = { result: 'unverified', reason: 'No measurement was returned.' };
  const checks = Array.from(rows, ([key, { target, before = missing, after = missing }]) => ({
    target, selected: selected.has(key), before, after, change: transition(before.result, after.result),
  }));
  const result: Pair['result'] = after.some(row => row.evidence.result === 'fail') ? 'fail'
    : !baselineEligible(before, targets) || rows.size !== after.length || checks.some(row => row.change === 'unverified')
      ? 'unverified' : 'pass';
  return { result, checks };
}
