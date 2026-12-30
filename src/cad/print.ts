import { z } from 'zod';
import { exact } from './exact.js';
import { MotionBudgetExceeded } from './motion.js';
import { CadError } from './render.js';
import type { Solid, Step } from './solid.js';
import { cross, sub, type Vec } from './triangle-distance.js';
import { measureWall, type WallProbe } from './wall.js';

export const printProfileSchema = z.strictObject({
  printer: z.string().trim().min(1).describe('Printer or calibration label. No specifications inferred from the name.'),
  material: z.string().trim().min(1).describe('Material or preset label for these supplied limits.'),
  build_volume_mm: z.array(z.number().positive()).length(3).describe('Usable XYZ build dimensions per part, after any keep-out margins.'),
  surface_tolerance_mm: z.number().nonnegative().describe('Assumed maximum deviation of each surface in mm. Use 0 for nominal geometry only.'),
  min_gap_mm: z.number().nonnegative().optional().describe('Minimum residual separation of ordinary pairs after reserving tolerance on both surfaces.'),
  min_wall_mm: z.number().positive().optional().describe('Minimum residual material thickness at requested lines. Provide wall_probes for every part to verify.'),
  min_bed_contact_mm2: z.number().nonnegative().optional().describe('Minimum nominal area of downward facets on the bed.'),
  max_overhang_degrees: z.number().min(0).max(90).optional().describe('Limit on downward faces, measured from vertical. A flat underside is 90 degrees.'),
});

export type PrintProfile = z.infer<typeof printProfileSchema>;
type Verdict = 'pass' | 'fail' | 'unverified' | 'not_requested';

export function combine(results: Verdict[]): Exclude<Verdict, 'not_requested'> {
  return results.includes('fail') ? 'fail' : results.includes('unverified') ? 'unverified' : 'pass';
}

// A threshold must never round down when the two opposing surfaces
// consume their allowances. Only round upward when the sum needs it.
export function withTolerance(minimum: number, tolerance: number) {
  const value = minimum + 2 * tolerance;
  if (!Number.isFinite(value)) throw new CadError('CAD_PRINT_INVALID');
  if (exact(value) >= exact(minimum) + 2n * exact(tolerance)) return value;
  const bits = new DataView(new ArrayBuffer(8));
  bits.setFloat64(0, value);
  bits.setBigUint64(0, bits.getBigUint64(0) + 1n);
  const next = bits.getFloat64(0);
  if (!Number.isFinite(next)) throw new CadError('CAD_PRINT_INVALID');
  return next;
}

function envelope(solid: Solid, profile: PrintProfile) {
  const { min, max } = solid.bounds_mm;
  const axes = min.map((lo, k) => {
    const size_mm = max[k]! - lo, limit_mm = profile.build_volume_mm[k]!;
    const nominal = exact(max[k]!) - exact(lo);
    const reserve = 2n * exact(profile.surface_tolerance_mm);
    return { axis: 'xyz'[k]!, size_mm, limit_mm, nominal_fits: nominal <= exact(limit_mm),
      margin_mm: limit_mm - size_mm - 2 * profile.surface_tolerance_mm,
      result: nominal + reserve <= exact(limit_mm) ? 'pass' : 'fail' } as const;
  });
  return { axes, result: combine(axes.map(a => a.result)) };
}

// Twice the XY area in squared binary units. Only horizontal bed
// triangles require an exact area comparison against the requested limit.
function area2(a: Vec, b: Vec, c: Vec) {
  return (exact(b[0])-exact(a[0])) * (exact(c[1])-exact(a[1])) -
    (exact(b[1])-exact(a[1])) * (exact(c[0])-exact(a[0]));
}

// At the common 45° limit an exact equality can be resolved without
// trusting a rounded angle. Compare squared components of the face normal.
function atFortyFive(a: Vec, b: Vec, c: Vec) {
  const u = b.map((v,i) => exact(v) - exact(a[i]!)), v = c.map((w,i) => exact(w) - exact(a[i]!));
  const square = (i: number, j: number) => (u[i]! * v[j]! - u[j]! * v[i]!) ** 2n;
  return square(0,1) === square(1,2) + square(2,0);
}

async function surfaces(solid: Solid, profile: PrintProfile, step: Step) {
  const { min, max } = solid.bounds_mm;
  const { min_bed_contact_mm2: bed, max_overhang_degrees: limit } = profile;
  // Keep facets near the bed separate from exact bed contact. STL
  // float32 export noise must not silently turn a floating face into one
  // resting on the plate, or prove that a nominal base needs support.
  const band = Math.max(Math.abs(min[2]), Math.abs(max[2]), max[2]-min[2]) * 2 ** -23;
  let bedArea = 0, nearArea = 0, exactBed = 0n, nearBed = 0n;
  let worst = 0, flagged = 0, flaggedArea = 0, uncertain = false;
  let witness: Vec | null = null;
  for (const [i, face] of solid.faces.entries()) {
    if (i % 1024 === 0) await step();
    const a = solid.vertices[face[0]]!, b = solid.vertices[face[1]]!, c = solid.vertices[face[2]]!;
    const [x,y,z] = cross(sub(b,a), sub(c,a));
    if (z >= 0) continue;
    if (a[2] === b[2] && b[2] === c[2] && a[2] - min[2] <= band) {
      if (a[2] === min[2]) {
        bedArea -= z / 2;
        exactBed -= area2(a,b,c);
      } else {
        nearArea -= z / 2;
        nearBed -= area2(a,b,c);
        if (limit !== undefined && limit < 90) uncertain = true;
      }
      continue;
    }
    const angle = Math.atan2(-z, Math.hypot(x,y)) * 180 / Math.PI;
    if (angle > worst) {
      worst = angle;
      witness = [(a[0]+b[0]+c[0])/3, (a[1]+b[1]+c[1])/3, (a[2]+b[2]+c[2])/3];
    }
    if (limit === undefined || limit === 90) continue;
    if (Math.abs(angle - limit) <= 1e-10) {
      if (limit !== 45 || !atFortyFive(a,b,c)) uncertain = true;
    }
    else if (angle > limit) {
      flagged++;
      flaggedArea += Math.hypot(x,y,z) / 2;
    }
  }
  const target = bed === undefined ? 0n : 2n * exact(bed) * exact(1);
  const contact: Verdict = bed === undefined ? 'not_requested' : exactBed >= target ? 'pass'
    : exactBed + nearBed >= target ? 'unverified' : 'fail';
  const overhang: Verdict = limit === undefined ? 'not_requested' : flagged ? 'fail' : uncertain ? 'unverified' : 'pass';
  return {
    bed_contact: { result: contact, z_mm: min[2], area_mm2: bedArea, near_bed_area_mm2: nearArea, near_bed_band_mm: band },
    overhang: { result: overhang, max_degrees: worst, witness_mm: witness, flagged_triangles: flagged,
      flagged_area_mm2: flaggedArea, uncertain_facets: uncertain },
  };
}

export async function assessPrint(solid: Solid, profile: PrintProfile, probes: WallProbe[], step: Step,
  account: (row: unknown) => void) {
  const build = envelope(solid, profile);
  const walls = [];
  let faces: Awaited<ReturnType<typeof surfaces>> | undefined;
  let interrupted = false;
  const required = profile.min_wall_mm === undefined ? null : withTolerance(profile.min_wall_mm, profile.surface_tolerance_mm);
  try {
    faces = await surfaces(solid, profile, step);
    if (required !== null) for (const probe of probes) {
      await step();
      const reading = await measureWall(solid, probe, required, step);
      const row = { ...probe, ...reading, residual_mm: reading.measured_mm === null ? null
        : reading.measured_mm - 2 * profile.surface_tolerance_mm };
      account(row);
      walls.push(row);
    }
  } catch (error) {
    if (!(error instanceof MotionBudgetExceeded)) throw error;
    interrupted = true;
  }
  const wallResult: Verdict = required === null ? 'not_requested' : combine([
    ...walls.map(w => w.result), ...(!walls.length || walls.length < probes.length ? ['unverified' as const] : []),
  ]);
  const result = combine([build.result, faces?.bed_contact.result ?? 'unverified',
    faces?.overhang.result ?? 'unverified', wallResult, interrupted ? 'unverified' : 'pass']);
  return {
    result, build, ...faces,
    walls: { result: wallResult, required_mm: required, requested: probes.length, probes: walls,
      ...(required !== null && !probes.length ? { reason: 'No wall probe was supplied for this part.' } : {}) },
    ...(interrupted ? { reason: 'The print computation budget expired. Some checks are incomplete.' } : {}),
  };
}
