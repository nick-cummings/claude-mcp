import { distanceSquared, type Box, type Node, type Placed, type Step } from './solid.js';
import { cross, dot, sub, triangleDistance, type Triangle, type Vec } from './triangle-distance.js';

export type Sweep =
  | { kind: 'translation'; halfOffset: Vec }
  | { kind: 'rotation'; pivot: Vec; axis: Vec; halfRadians: number };

const axes = [0, 1, 2] as const;

// Bound the motion of p projected onto n on either side of the midpoint.
// In radians, p' = axis × (p - pivot) and |p''| = |p'| = radius.
// Taylor's remainder bounds the deviation from the tangent; the diameter
// is also a bound. Neither relies on interpolating the endpoints linearly.
function extent(s: Sweep, p: Vec, n: Vec) {
  if (s.kind === 'translation') return Math.abs(dot(n, s.halfOffset));
  const v = cross(s.axis, sub(p, s.pivot));
  const radius = Math.hypot(...v), h = s.halfRadians;
  const radial = radius * Math.hypot(...cross(n, s.axis));
  return Math.min(2 * radial, Math.abs(dot(n, v)) * h + radial * h * h / 2);
}

// The midpoint closest pair merely proposes a separating direction. Check
// all six projections, including the full swept extent of each moving
// vertex. Convexity gives the same bound for the two complete triangles.
function separation(a: Triangle, b: Triangle, sweep: Sweep, epsilon: number) {
  const hit = triangleDistance(a, b, epsilon);
  if (!(hit.distance > epsilon)) return 0;
  const n = sub(hit.b, hit.a);
  for (const k of axes) n[k] /= hit.distance;
  let aMax = -Infinity, aSwept = -Infinity, bMin = Infinity, bSwept = Infinity;
  for (const p of a) {
    const x = dot(n, p);
    aMax = Math.max(aMax, x);
    aSwept = Math.max(aSwept, x + extent(sweep, p, n));
  }
  for (const p of b) {
    const x = dot(n, p);
    bMin = Math.min(bMin, x);
    bSwept = Math.min(bSwept, x - extent(sweep, p, n));
  }
  // In the moving frame the fixed triangle follows the inverse motion.
  // Our time interval is symmetric, so either frame gives a valid bound.
  return Math.max(bSwept - aMax, bMin - aSwept);
}

function midpoint(a: Vec, b: Vec): Vec {
  return [(a[0]+b[0])/2, (a[1]+b[1])/2, (a[2]+b[2])/2];
}

// Expand midpoint boxes only on demand. The largest excursion along any
// coordinate occurs within the bound for a corner of the box, since at
// each instant the rigid transform is affine. Cache within this interval.
function sweptBoxes(sweep: Sweep) {
  const boxes = new Map<Box, Box>();
  const [u, v, w] = sweep.kind === 'rotation' ? sweep.axis : [0,0,0] as const;
  const factors = [Math.hypot(v,w), Math.hypot(u,w), Math.hypot(u,v)];
  return (box: Box) => {
    const cached = boxes.get(box);
    if (cached) return cached;
    const { min, max } = box;
    const delta: Vec = [0,0,0];
    if (sweep.kind === 'translation') {
      for (const k of axes) delta[k] = Math.abs(sweep.halfOffset[k]);
    } else {
      // Bound the components of the tangent over all corners at once.
      const [x,y,z] = sub(midpoint(min, max), sweep.pivot);
      const [dx,dy,dz] = sub(max, min);
      const speed: Vec = [
        Math.abs(v*z - w*y) + (Math.abs(v)*dz + Math.abs(w)*dy)/2,
        Math.abs(w*x - u*z) + (Math.abs(w)*dx + Math.abs(u)*dz)/2,
        Math.abs(u*y - v*x) + (Math.abs(u)*dy + Math.abs(v)*dx)/2,
      ];
      const r = Math.hypot(...speed), h = sweep.halfRadians;
      for (const k of axes) {
        const radial = r * factors[k]!;
        delta[k] = Math.min(2 * radial, speed[k] * h + radial * h * h / 2);
      }
    }
    const expanded: Box = { min: sub(min, delta), max: [max[0]+delta[0], max[1]+delta[1], max[2]+delta[2]] };
    boxes.set(box, expanded);
    return expanded;
  };
}

// A positive certificate requires every pair of surface patches to be
// separated throughout the interval. Overlapping bounds only mean that we
// need to split the interval or obtain a real measurement.
export async function intervalBound(fixed: Placed, moving: Placed, sweep: Sweep, required: number, step: Step) {
  const box = sweptBoxes(sweep);
  const epsilon = Math.max(fixed.epsilon, moving.epsilon);
  const stack: [Node, Node][] = [[fixed.tree, moving.tree]];
  let lower = Infinity, work = 0;
  function clear(gap: number) {
    if (!(gap - epsilon > required)) return false;
    lower = Math.min(lower, gap - epsilon);
    return true;
  }
  while (stack.length) {
    if (++work % 512 === 0) await step();
    const [a, b] = stack.pop()!;
    const gap = Math.sqrt(distanceSquared(a, box(b)));
    if (clear(gap)) continue;
    if (a.children && (!b.children || a.end - a.start >= b.end - b.start)) {
      stack.push([a.children[0], b], [a.children[1], b]);
    } else if (b.children) {
      stack.push([a, b.children[0]], [a, b.children[1]]);
    } else {
      for (let i = a.start; i < a.end; i++) for (let j = b.start; j < b.end; j++) {
        if (++work % 512 === 0) await step();
        const d = Math.sqrt(distanceSquared(fixed.boxes[i]!, box(moving.boxes[j]!)));
        if (clear(d)) continue;
        if (!clear(separation(fixed.faces[i]!, moving.faces[j]!, sweep, epsilon))) return;
      }
    }
  }
  return lower;
}
