import { z } from 'zod';
import { sha256 } from '../fixtures.js';
import { boreProfile } from './bore-profile.js';

export const boreSchema = z.object({
  axis: z.enum(['z']).describe('Straight vertical bore entering from maximum Z.'),
  center: z.array(z.number()).length(2).describe('Absolute [X, Y] in model coordinates.'),
  diameter: z.number().positive().describe('Nominal diameter of the fitted circle through rim vertices.'),
  through: z.boolean().describe('True requires an open passage and no depth fields. False requires depth and tolerance.depth.'),
  depth: z.number().positive().optional().describe('Blind depth down from maximum Z to the first floor.'),
  tolerance: z.object({
    center: z.number().nonnegative().describe('Absolute tolerance per axis, independently.'),
    diameter: z.number().nonnegative(),
    depth: z.number().nonnegative().optional(),
  }).strict().describe('Absolute tolerances in the same length unit as the mesh.'),
  min_clear_diameter: z.number().positive().optional().describe('Optional lower bound for centered clearance between facets over the opening depth. No tolerance applied.'),
}).strict().refine(b => b.through
  ? b.depth === undefined && b.tolerance.depth === undefined
  : b.depth !== undefined && b.tolerance.depth !== undefined,
{ message: 'Provide depth and tolerance.depth exactly when through is false.' });

type Request = z.infer<typeof boreSchema>;
type Unit = 'mm' | 'cm' | 'in' | 'unspecified';
type Profile = NonNullable<Awaited<ReturnType<typeof boreProfile>>>;

// Recognize a regular polygon independently of the requested dimensions.
// The fit is the vertex centroid and mean radius. Limit radial departure
// from the fitted circle (including chord sag) and reject irregular spacing.
// These recognition thresholds NEVER widen a caller's acceptance tolerance.
function measure({ rim, exterior, top, end, through }: Profile) {
  const count = rim.length;
  const x = rim.reduce((sum, p) => sum + p.x, 0) / count;
  const y = rim.reduce((sum, p) => sum + p.y, 0) / count;
  const radii = rim.map(p => Math.hypot(p.x - x, p.y - y));
  const radius = radii.reduce((a, b) => a + b, 0) / count;
  const allowance = radius * 1e-5;
  if (!(radius > 0) || radii.some(r => Math.abs(r - radius) > allowance)) return;

  // Keep even the largest vertex radius strictly inside the convex body.
  // This also excludes inverted or intersecting inner and outer shells.
  const distance = (a: typeof rim[number], b: typeof rim[number]) => {
    const dx = b.x - a.x, dy = b.y - a.y;
    const l = dx * (y - a.y), r = dy * (x - a.x);
    // In particular, a very long exterior edge can pass close to the
    // center. Never rely on a numerically indeterminate inside test.
    if (Math.abs(l - r) <= 8 * Number.EPSILON * (Math.abs(l) + Math.abs(r))) return 0;
    return (l - r) / Math.hypot(dx, dy);
  };
  for (let i = 0; i < exterior.length; i++) {
    if (-distance(exterior[i]!, exterior[(i + 1) % exterior.length]!) <= radius + allowance) return;
  }

  const first = rim[0]!;
  let clear = Infinity;
  for (let i = 0; i < count; i++) {
    const a = rim[i]!, b = rim[(i + 1) % count]!;
    const angle = 2 * Math.PI * i / count;
    const cos = Math.cos(angle), sin = Math.sin(angle);
    const dx = (first.x - x) * cos - (first.y - y) * sin;
    const dy = (first.x - x) * sin + (first.y - y) * cos;
    if (Math.hypot(a.x - x - dx, a.y - y - dy) > allowance) return;
    clear = Math.min(clear, distance(a, b));
  }
  if (clear < 0.98 * radius) return;
  return { center: [x, y] as const, diameter: 2 * radius, clear_diameter: 2 * clear,
    facets: count, entry_z: top, end_z: end, depth: top - end, through };
}

// Call only after validateMesh on these same bytes. A failed design criterion
// is evidence about a valid export, never grounds for a hidden regeneration.
export async function checkBore(mesh: Buffer, request: Request, units: Unit, check: () => void = () => {}) {
  check();
  const mesh_sha256 = sha256(mesh);
  const profile = units === 'unspecified' ? undefined : await boreProfile(mesh, check);
  const measured = profile && measure(profile);
  check();
  function criterion(expected: number | boolean, value: number | boolean | undefined, method: string, tolerance?: number) {
    const delta = typeof expected === 'number' && typeof value === 'number' ? value - expected : undefined;
    const matches = delta === undefined ? value === expected
      : tolerance === undefined ? delta >= 0 : Math.abs(delta) <= tolerance;
    return {
      expected, measured: value ?? null, method, mesh_sha256,
      ...(delta === undefined ? {} : { delta }), ...(tolerance === undefined ? {} : { tolerance }),
      result: value === undefined ? 'unverified' : matches ? 'pass' : 'fail',
    };
  }
  const { center, diameter, depth, through, min_clear_diameter, tolerance } = request;
  const criteria = {
    center_x: criterion(center[0]!, measured?.center[0], 'Rim vertex centroid X', tolerance.center),
    center_y: criterion(center[1]!, measured?.center[1], 'Rim vertex centroid Y', tolerance.center),
    diameter: criterion(diameter, measured?.diameter, 'Twice mean rim vertex radius', tolerance.diameter),
    through: criterion(through, measured?.through, 'Continuous vertical walls and oriented caps over the complete mesh'),
    ...(depth !== undefined ? { depth: criterion(depth, measured?.through ? undefined : measured?.depth, 'Maximum Z minus first floor Z', tolerance.depth) } : {}),
    ...(min_clear_diameter !== undefined ? { min_clear_diameter: criterion(min_clear_diameter,
      measured?.clear_diameter, 'Twice nearest wall distance from fitted center over opening depth, at least target') } : {}),
  };
  return {
    result: !measured ? 'unverified' : Object.values(criteria).every(c => c.result === 'pass') ? 'pass' : 'fail',
    axis: request.axis, units, mesh_sha256, criteria,
    ...(measured ? { measurements: measured } : { reason: units === 'unspecified'
      ? 'Declare the original mesh units to compare physical dimensions.'
      : 'Could not verify a single regular top bore with continuous vertical walls in a convex prism.' }),
    limitations: 'Faceted mesh only. Nominal diameter differs from centered clearance to the floor or exit. Require a through pass for full passage. Printer accuracy and fit are unverified.',
  };
}
