import { containedPoint, distanceSquared, type Node, type Placed, type Step } from './solid.js';
import { triangleDistance, type Vec } from './triangle-distance.js';

type Pair = { a: Node; b: Node; lower: number };
type Nearest = ReturnType<typeof triangleDistance>;

export const clearanceMethod = 'Rigid poses, bounding-volume hierarchy with triangle closest points and transverse crossings, then signed solid-angle containment per connected surface.';

export function unverified(reason: string) {
  return { relation: 'unverified', result: 'unverified', gap_mm: null, witness: null, reason } as const;
}

// The nearer child is visited first. After a zero gap, keep looking for a
// transverse crossing, since simple contact is weaker evidence.
async function nearest(a: Placed, b: Placed, epsilon: number, step: Step) {
  let best: Nearest | undefined, limit = Infinity, work = 0;
  const pair = (a: Node, b: Node): Pair => ({ a, b, lower: distanceSquared(a, b) });
  const stack = [pair(a.tree, b.tree)];
  while (stack.length) {
    if (++work % 512 === 0) await step();
    const { a: x, b: y, lower } = stack.pop()!;
    if (lower >= limit && lower > 0) continue;
    if (x.children || y.children) {
      let first: Pair, second: Pair;
      if (x.children && (!y.children || x.end - x.start >= y.end - y.start)) {
        first = pair(x.children[0], y);
        second = pair(x.children[1], y);
      } else {
        first = pair(x, y.children![0]);
        second = pair(x, y.children![1]);
      }
      if (first.lower < second.lower) stack.push(second, first);
      else stack.push(first, second);
      continue;
    }
    for (let i = x.start; i < x.end; i++) for (let j = y.start; j < y.end; j++) {
      if (++work % 512 === 0) await step();
      const lower = distanceSquared(a.boxes[i]!, b.boxes[j]!);
      if (lower >= limit && lower > 0) continue;
      const hit = triangleDistance(a.faces[i]!, b.faces[j]!, epsilon);
      if (!Number.isFinite(hit.distance)) return;
      if (hit.crossing) return hit;
      if (!best || hit.distance < best.distance) {
        best = hit;
        limit = hit.distance * hit.distance;
      }
    }
  }
  return best;
}

export async function measureClearance(a: Placed, b: Placed, required: number, step: Step) {
  const epsilon_mm = Math.max(a.epsilon, b.epsilon);
  const hit = await nearest(a, b, epsilon_mm, step);
  if (!hit) return unverified('The closest pair could not be measured reliably.');
  function intersection(p: Vec, evidence: string) {
    return { relation: 'intersecting', result: 'fail', gap_mm: 0, witness: { a: p, b: p }, evidence, epsilon_mm } as const;
  }
  if (hit.crossing) return intersection(hit.a, 'transverse_crossing');
  const witness = { a: hit.a, b: hit.b };
  if (hit.distance <= epsilon_mm) {
    return { relation: 'contact_or_overlap', result: required > epsilon_mm ? 'fail' : 'unverified',
      gap_mm: 0, witness, epsilon_mm, reason: 'No positive gap resolved. Contact and penetration cannot be distinguished here.' } as const;
  }
  // A completely enclosed component has no edge piercing the other
  // surface. For solid separation both directions must be outside.
  for (const [inner, outer] of [[a,b], [b,a]] as const) {
    const p = await containedPoint(inner, outer, step);
    if (p === 'ambiguous') return unverified('Could not classify a connected surface by winding number.');
    if (p) return intersection(p, 'containment');
  }
  // Never round a near miss into a pass or a near pass into a failure.
  // Exact equality still meets the caller's inclusive minimum.
  const uncertain = hit.distance !== required && Math.abs(hit.distance - required) <= epsilon_mm;
  return { relation: 'separated', result: uncertain ? 'unverified' : hit.distance >= required ? 'pass' : 'fail',
    gap_mm: hit.distance, witness, epsilon_mm, evidence: 'closest_points',
    ...(uncertain ? { reason: 'The measured gap differs from the required minimum by less than the numerical resolution.' } : {}) } as const;
}
