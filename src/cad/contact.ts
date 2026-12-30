import type { Motion } from './motion.js';
import type { Solid, Transform } from './solid.js';

export type ContactTime = 'start' | 'end' | 'throughout';
type Part = { solid: Solid; pose: Transform };
type Axis = 0 | 1 | 2;
const axes = [0, 1, 2] as const;

// Compare sums of the supplied binary coordinates without rounding a
// shallow overlap into contact. Every finite double is an integer times
// 2^-1074. Only the six box extrema, pivots and offsets need this conversion.
function exact(value: number) {
  const bits = new DataView(new ArrayBuffer(8));
  bits.setFloat64(0, Math.abs(value));
  const exponent = (bits.getUint32(0) >>> 20) & 0x7ff;
  const fraction = bits.getBigUint64(0) & ((1n << 52n) - 1n);
  const units = exponent ? ((1n << 52n) | fraction) << BigInt(exponent - 1) : fraction;
  return value < 0 ? -units : units;
}

function axial(p: Transform) {
  return axes.find(i => p.axis[i] !== 0 && axes.every(j => j === i || p.axis[j] === 0));
}

// Signed support relative to the pivot. A coordinate aligned with the
// hinge is invariant. Quarter turns about a coordinate axis permute the
// other coordinates with sign changes. Never snap an oblique orientation.
function minimum({ pose, solid }: Part, k: Axis, sign: number, extraTurns = 0) {
  const axis = axial(pose);
  let source = k;
  if (axis !== k && (pose.angle_degrees % 360 !== 0 || extraTurns !== 0)) {
    if (axis === undefined || pose.angle_degrees % 90 !== 0) return;
    const turns = (pose.angle_degrees % 360 / 90 + extraTurns) * Math.sign(pose.axis[axis]!);
    const q = (turns % 4 + 4) % 4;
    if (q === 2) sign *= -1;
    if (q === 1 || q === 3) {
      source = (3 - axis - k) as Axis;
      if ((k === (axis + 1) % 3) === (q === 1)) sign *= -1;
    }
  }
  const edge = sign > 0 ? solid.bounds_mm.min[source] : solid.bounds_mm.max[source];
  return BigInt(sign) * (exact(edge) - exact(pose.pivot[source]!));
}

// Require the entire moving solid to stay on one side of a fixed
// supporting plane. A rule at one endpoint also requires strict
// separation everywhere else. Return no certificate when inconclusive.
function supports(fixed: Part, moving: Part, k: Axis, sign: number, motion: Motion | undefined, at: ContactTime) {
  const wall = minimum(fixed, k, -sign), initial = minimum(moving, k, sign);
  if (wall === undefined || initial === undefined) return false;
  const d = wall + BigInt(sign) * (exact(moving.pose.position[k]!) - exact(fixed.pose.position[k]!));
  const start = d + initial;
  if (start < 0n || (start === 0n && at === 'end')) return false;
  if (!motion || motion.kind === 'translation') {
    const end = start + BigInt(sign) * exact(motion?.offset_mm[k] ?? 0);
    // Projected clearance is affine. Leave strictly separated pairs to
    // the ordinary checker so they still get a positive gap measurement.
    return end >= 0n && !(end === 0n && at === 'start') && (start === 0n || end === 0n);
  }

  if (axial(moving.pose) === k || motion.angle_degrees === 0) return at === 'throughout' && start === 0n;
  if (Math.abs(motion.angle_degrees) >= 360 && at !== 'throughout') return false;
  // For a partial quadrant, proving a larger interval is conservative.
  // Never allow an end exception at the padded endpoint.
  const count = Math.min(4, Math.max(1, Math.ceil(Math.abs(motion.angle_degrees) / 90)));
  let a = initial, tight = start === 0n;
  for (let i = 1; i <= count; i++) {
    const b = minimum(moving, k, sign, i * Math.sign(motion.angle_degrees));
    if (b === undefined || d + b < 0n) return false;
    if (d + b === 0n) {
      if (at !== 'throughout' && !(at === 'end' && i === count)) return false;
      tight = true;
    }
    // Within each quadrant, every point's signed distance is bounded
    // below by d + a cos(t) + b sin(t). Its minimum is at an endpoint
    // unless both coefficients are negative. In that case the interior
    // minimum is d - hypot(a,b). Compare squares in exact integer units.
    if (a < 0n && b < 0n) {
      const margin = d*d - a*a - b*b;
      if (margin < 0n || (margin === 0n && at !== 'throughout')) return false;
      if (margin === 0n) tight = true;
    }
    a = b;
  }
  return tight;
}

export function contactPlane(fixed: Part, moving: Part, motion: Motion | undefined, at: ContactTime) {
  if (fixed.pose.axis.every(v => v === 0) || moving.pose.axis.every(v => v === 0)) return;
  let scope = at;
  // A stop can be aligned at arrival even when departure is oblique.
  // Reverse the interval only if the sum is exactly a quarter turn
  // multiple. A rounded angle of 90 degrees would be unsafe here.
  if (motion?.kind === 'rotation' && motion.angle_degrees !== 0 && at !== 'start') {
    const end = (exact(moving.pose.angle_degrees) + exact(motion.angle_degrees)) % exact(360);
    if (end % exact(90) === 0n) {
      const pose = { ...moving.pose, angle_degrees: Number(end / exact(90)) * 90 };
      moving = { ...moving, pose };
      motion = { ...motion, angle_degrees: -motion.angle_degrees };
      if (at === 'end') scope = 'start';
    } else if (at === 'end') return;
  }
  for (const k of axes) for (const sign of [1, -1]) {
    if (supports(fixed, moving, k, sign, motion, scope)) {
      return { evidence: 'supporting_plane', axis: 'xyz'[k]!, direction: sign, at } as const;
    }
  }
}
