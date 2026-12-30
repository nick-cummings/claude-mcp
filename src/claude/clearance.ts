import { setImmediate } from 'node:timers/promises';
import { z } from 'zod';
import { clearanceMethod, measureClearance, unverified } from '../cad/clearance.js';
import { readyClearance } from '../cad/readiness.js';
import { CadError, MAX_MESH_BYTES, RENDER_MS } from '../cad/render.js';
import { placeSolid, prepareSolid, type Solid, type Transform } from '../cad/solid.js';
import { sha256 } from '../fixtures.js';
import { fileSchema } from '../probe.js';
import { readAttachment, type AttachmentOptions } from './attachments.js';
import { withCadSlot } from './cad-output.js';
import type { Execution } from './execution.js';
import { MAX_MCP_RESPONSE_BYTES, result } from './results.js';

const label = z.string().min(1).refine(s => s.trim() === s);
const vector = z.array(z.number()).length(3);
export const transformSchema = z.strictObject({
  part: label.describe('Exact case-sensitive part name. Include a transform for each part, even when stationary.'),
  pivot: vector.describe('XYZ pivot in the original STL coordinates, in mm.'),
  axis: vector.describe('Nonzero XYZ direction of the rotation axis. The relay normalizes it.'),
  angle_degrees: z.number().describe('Right-handed rotation about the axis through the pivot, in degrees.'),
  position: vector.describe('XYZ position of this pivot in the shared frame, in mm.'),
});
export const clearanceSchema = z.strictObject({
  files: z.array(fileSchema).length(2).describe('Two authorized binary STLs, in the same order as parts. No source execution.'),
  parts: z.array(z.strictObject({
    name: label,
    sha256: z.string().regex(/^[a-f0-9]{64}$/i).optional().describe('Pin the original STL bytes when known.'),
  })).length(2).describe('Distinct component names. The first part is witness.a, the second witness.b.'),
  frame: label.optional().describe('Name the shared right-handed Cartesian frame. Omit if alignment is unknown.'),
  units: z.enum(['mm']).optional().describe('Declare mm only if both files and all transforms use millimeters. No rescaling.'),
  required_gap_mm: z.number().nonnegative().optional().describe('Minimum acceptable separation in mm. Omit for a positive gap of any resolved size.'),
  poses: z.array(z.strictObject({
    name: label,
    transforms: z.array(transformSchema).max(2).optional().describe('Each pose is independent. Missing transforms leave this pose unverified.'),
  })).min(1).describe('Distinct named poses to measure. No interpolation or continuous sweep.'),
});
type Input = z.infer<typeof clearanceSchema>;
type Pose = Input['poses'][number];

function checkNames({ parts, poses }: Input) {
  const names = new Set(parts.map(p => p.name));
  if (names.size !== 2 || new Set(poses.map(p => p.name)).size !== poses.length) throw new CadError('CAD_ALIGNMENT_INVALID');
  for (const { transforms = [] } of poses) {
    if (transforms.some(t => !names.has(t.part)) || new Set(transforms.map(t => t.part)).size !== transforms.length) {
      throw new CadError('CAD_ALIGNMENT_INVALID');
    }
  }
}

// Reuse a stationary part's hierarchy across successive poses, retaining
// at most one placement per part within this invocation.
function placer(solid: Solid) {
  let key: string | undefined, last: ReturnType<typeof placeSolid>;
  return (transform: Transform) => {
    const next = JSON.stringify(transform);
    if (next !== key) {
      last = placeSolid(solid, transform);
      key = next;
    }
    return last;
  };
}

async function checkPose(args: Input, pose: Pose, place: ReturnType<typeof placer>[], step: () => Promise<void>) {
  if (!args.frame || !args.units) return unverified('Declare a common frame and millimeters for both inputs.');
  const transforms = args.parts.map(part => pose.transforms?.find(t => t.part === part.name));
  if (!transforms[0] || !transforms[1]) return unverified('A transform for each named part is required. No identity pose inferred.');
  const a = place[0]!(transforms[0]);
  await step();
  const b = place[1]!(transforms[1]);
  await step();
  if (!a || !b) return unverified('Check for a zero rotation axis or coordinates too large to resolve the mesh.');
  return measureClearance(a, b, args.required_gap_mm ?? 0, step);
}

// No provider, owner ID or compiler in this path. Each file is downloaded,
// pinned and validated once. Only measurements leave the request.
export function checkCadClearance(args: Input, options: AttachmentOptions, call: Execution) {
  return withCadSlot(async () => {
    checkNames(args);
    call.enter('cad_setup');
    if (!await call.wait(readyClearance())) throw new CadError('CAD_CLEARANCE_UNAVAILABLE');
    const solids: Solid[] = [], parts = [];
    for (const [i, part] of args.parts.entries()) {
      call.enter('attachments');
      const mesh = await call.wait(readAttachment(args.files[i]!, { ...options, signal: call.signal }, MAX_MESH_BYTES));
      const digest = sha256(mesh);
      if (part.sha256 && part.sha256.toLowerCase() !== digest) throw new CadError('CAD_HASH_MISMATCH');
      call.enter('validation');
      const solid = prepareSolid(mesh);
      solids.push(solid);
      parts.push({ name: part.name, sha256: digest, bytes: mesh.length, triangle_count: solid.triangle_count });
    }
    call.enter('clearance');
    const end = performance.now() + RENDER_MS;
    async function step() {
      await setImmediate();
      call.check();
      if (performance.now() >= end) throw new CadError('CAD_CLEARANCE_TIMEOUT');
    }
    const place = solids.map(placer);
    const poses = [];
    let bytes = 0;
    for (const pose of args.poses) {
      const row = { name: pose.name, transforms: pose.transforms ?? [], ...await checkPose(args, pose, place, step) };
      // Both text and structuredContent include the rows. The exact
      // JSON-RPC budget is enforced again with the final execution receipt.
      bytes += 2 * Buffer.byteLength(JSON.stringify(row));
      if (bytes > MAX_MCP_RESPONSE_BYTES) throw new CadError('CAD_OUTPUT_TOO_LARGE');
      poses.push(row);
      await step();
    }
    call.enter('delivery');
    return result({
      status: 'checked', frame: args.frame ?? null, units: args.units ?? null, parts, required_gap_mm: args.required_gap_mm ?? 0,
      method: clearanceMethod, poses,
      limitations: 'Only supplied poses of the declared rigid meshes. Witness points a and b follow file order in the common frame. Zero gap is not penetration depth. No continuous sweep, self-intersection certification, material, tolerance or print-fit prediction.',
    });
  });
}
