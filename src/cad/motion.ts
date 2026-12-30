import { measureClearance } from './clearance.js';
import { placeSolid, unitAxis, type Placed, type Solid, type Step, type Transform } from './solid.js';
import { intervalBound, type Sweep } from './sweep.js';
import { cross, sub, type Vec } from './triangle-distance.js';

export type Motion = { kind: 'rotation'; angle_degrees: number } | { kind: 'translation'; offset_mm: number[] };
type Observation = Awaited<ReturnType<typeof measureClearance>> & { t: number };

export const motionMethod = 'Initial solid containment and separation, then adaptive swept box and triangle projection bounds over the entire motion. Violations use direct pose measurements.';
export class MotionBudgetExceeded extends Error {}

// This target only stops refinement around a measured violation or an
// unresolved assembly contact.
// It never closes a gap in a passing certificate.
const localization = 0.001;

function trajectory(start: Transform, motion: Motion, moving: Placed) {
  if (motion.kind === 'translation') {
    const d = motion.offset_mm;
    return {
      fraction: 1, length: Math.hypot(...d),
      at: (t: number) => ({ ...start, position: start.position.map((p, k) => p + t * d[k]!) }),
      sweep: (half: number): Sweep => ({ kind: 'translation', halfOffset: d.map(v => v * half) as Vec }),
    };
  }
  // Repeating turns revisit the same poses. Resolve the first signed
  // revolution, then map all witnesses back to the original parameter.
  const angle = Math.sign(motion.angle_degrees) * Math.min(Math.abs(motion.angle_degrees), 360);
  const radians = Math.abs(angle) * Math.PI / 180;
  const pivot = start.position as Vec, axis = unitAxis(start.axis)!;
  let radius = 0;
  for (const tri of moving.faces) for (const p of tri) {
    radius = Math.max(radius, Math.hypot(...cross(axis, sub(p, pivot))));
  }
  return {
    fraction: angle ? angle / motion.angle_degrees : 1, length: radius * radians,
    at: (t: number) => ({ ...start, angle_degrees: start.angle_degrees % 360 + t * angle }),
    sweep: (half: number): Sweep => ({ kind: 'rotation', axis, pivot, halfRadians: radians * half }),
  };
}

export function unknownMotion(reason: string) {
  return { result: 'unverified', verified_until: null, lower_bound_mm: null, violation: null, reason,
    observations: 0, certified_intervals: 0, unresolved: null, epsilon_mm: null } as const;
}

export async function measureMotion(fixedSolid: Solid, fixedPose: Transform, movingSolid: Solid, start: Transform,
  motion: Motion, movingFirst: boolean, required: number, step: Step, localizeContact = false) {
  let violation: Observation | null = null, unresolved: Observation | null = null;
  let epsilon_mm: number | null = null;
  let verified: number | null = null, lower = Infinity, observations = 0, certified = 0;
  function report(reason?: string) {
    const result: 'pass' | 'fail' | 'unverified' = violation ? 'fail' : verified === 1 ? 'pass' : 'unverified';
    return { result, verified_until: verified, lower_bound_mm: result === 'pass' ? lower : null, violation,
      epsilon_mm, observations, certified_intervals: certified, unresolved, ...(reason ? { reason } : {}) };
  }
  const invalid = 'A rotation axis is zero or coordinates are too large to resolve the mesh.';
  try {
    const stationary = placeSolid(fixedSolid, fixedPose);
    await step();
    const initial = placeSolid(movingSolid, start);
    await step();
    if (!stationary || !initial) return report(invalid);
    const path = trajectory(start, motion, initial);
    const end = placeSolid(movingSolid, path.at(1));
    if (!end) return report(invalid);
    // Keep the numerical guard at the scale of the whole translation,
    // including intervals where a large offset cancels a large position.
    const epsilon = Math.max(stationary.epsilon, initial.epsilon, end.epsilon);
    const fixed = { ...stationary, epsilon };
    epsilon_mm = epsilon;
    let earliestIssue = Infinity, earliestFailure = Infinity;
    async function observe(moving: Placed, t: number) {
      const [a, b] = movingFirst ? [moving, fixed] as const : [fixed, moving] as const;
      const sample = { ...await measureClearance(a, b, required, step), t: t * path.fraction };
      observations++;
      if (sample.result !== 'pass') earliestIssue = Math.min(earliestIssue, t);
      if (sample.result === 'fail' && t < earliestFailure) {
        violation = sample;
        earliestFailure = t;
      }
      if (sample.result === 'unverified' && (!unresolved || sample.t < unresolved.t)) unresolved = sample;
      return sample;
    }

    const first = await observe(initial, 0);
    if (first.result === 'fail') return report();
    if (first.result === 'pass' && first.gap_mm - epsilon > required) verified = 0;
    if (path.length > 0) await observe(end, 1);

    // Process intervals in chronological order. A separated initial pose
    // plus uninterrupted positive surface separation excludes containment
    // by continuity. No interval can bridge an unresolved earlier one.
    const stack: [number, number][] = [[0, 1]];
    while (stack.length) {
      await step();
      const [lo, hi] = stack.pop()!;
      const mid = (lo + hi) / 2;
      if (mid === lo || mid === hi) return report('Subdivision reached floating-point resolution.');
      const moving = placeSolid(movingSolid, path.at(mid));
      if (!moving) return report(invalid);
      const half = (hi - lo) / 2;
      const bound = verified !== null && hi < earliestIssue
        ? await intervalBound(fixed, moving, path.sweep(half), required, step) : undefined;
      if (bound !== undefined) {
        await step();
        certified++;
        lower = Math.min(lower, bound);
        verified = hi * path.fraction;
        continue;
      }
      const sample = await observe(moving, mid);
      if (verified === null) return report('The initial pose was unresolved.');
      if (violation && (earliestFailure - lo) * path.length <= localization) return report();
      // An assembly touch rule without a supporting plane cannot certify
      // this known ambiguous pose. Preserve the prefix and any violation.
      if (localizeContact && unresolved && (earliestIssue - lo) * path.length <= localization) {
        return report('The measured contact could not be certified as nonpenetrating within the declared scope.');
      }
      if (2 * half * path.length <= epsilon) return report('Insufficient separation to certify this interval at numerical resolution.');
      if (sample.result !== 'fail') stack.push([mid, hi]);
      stack.push([lo, mid]);
    }
    // A full signed revolution also covers all later turns.
    verified = 1;
    return report();
  } catch (error) {
    if (error instanceof MotionBudgetExceeded) return report('The motion computation budget expired. Coverage may be partial.');
    throw error;
  }
}
