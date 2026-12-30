import { measureClearance, unverified } from './clearance.js';
import { contactPlane, type ContactTime } from './contact.js';
import { measureMotion, type Motion } from './motion.js';
import { placeSolid, type Solid, type Step, type Transform } from './solid.js';

type Part = { solid: Solid; pose: Transform };
export const assemblyMethod = 'All unordered pairs. Static gap and containment checks, continuous rigid sweeps, and supporting planes for explicitly permitted contact.';

// The last part in this calculation moves. Preserve the caller's original
// order for every witness, including when the first input moves.
export async function assessPair(fixed: Part, moving: Part, movingFirst: boolean, motion: Motion | undefined,
  required: number, allow: ContactTime | undefined, step: Step) {
  const plane = allow && contactPlane(fixed, moving, motion, allow);
  if (motion && !plane) {
    return measureMotion(fixed.solid, fixed.pose, moving.solid, moving.pose, motion, movingFirst, required, step, allow !== undefined);
  }

  const stationary = placeSolid(fixed.solid, fixed.pose);
  await step();
  const invalid = 'A rotation axis is zero or coordinates are too large to resolve the mesh.';
  if (!stationary) return unverified(invalid);
  const endpoints = [];
  for (const t of motion ? [0, 1] : [0]) {
    const pose = moving.pose;
    let at = pose;
    if (motion && t === 1) {
      at = motion.kind === 'translation'
        ? { ...pose, position: pose.position.map((v, i) => v + motion.offset_mm[i]!) }
        : { ...pose, angle_degrees: pose.angle_degrees % 360 + motion.angle_degrees % 360 };
    }
    const placed = placeSolid(moving.solid, at);
    await step();
    if (!placed) return unverified(invalid);
    const [a, b] = movingFirst ? [placed, stationary] as const : [stationary, placed] as const;
    const sample = await measureClearance(a, b, required, step);
    if (!plane) {
      // Like continuous checks, require a numerical margin. The discrete
      // M15 equality convention alone cannot certify a rounded threshold.
      if (sample.result === 'pass' && sample.gap_mm - sample.epsilon_mm <= required) {
        return { ...sample, result: 'unverified', reason: 'The gap is at the numerical clearance boundary.' } as const;
      }
      return sample;
    }
    // The plane is a certificate for a pair, never a waiver for adverse
    // evidence. Keep the raw endpoint measurements alongside that proof.
    if (sample.result === 'fail') return { ...sample, t };
    if (sample.relation === 'unverified') return sample;
    const { result, ...observation } = sample;
    endpoints.push({ t, ...observation });
  }
  return {
    result: 'pass', relation: 'nonpenetrating', lower_bound_mm: 0, verified_until: 1,
    support: { ...plane, relative_to: movingFirst ? 'b' : 'a' }, endpoints,
  } as const;
}
