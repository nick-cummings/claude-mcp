import { setImmediate } from 'node:timers/promises';
import { z } from 'zod';
import { clearanceMethod, measureClearance, unverified } from '../cad/clearance.js';
import { measureMotion, motionMethod, MotionBudgetExceeded, unknownMotion } from '../cad/motion.js';
import { readyClearance, readyMotion } from '../cad/readiness.js';
import { CadError, MAX_MESH_BYTES, RENDER_MS } from '../cad/render.js';
import { placeSolid, prepareSolid, type Solid, type Transform } from '../cad/solid.js';
import { MAX_BATCH_BYTES } from '../download.js';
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
const pair = {
  files: z.array(fileSchema).length(2).describe('Two authorized binary STLs, in the same order as parts. No source execution.'),
  parts: z.array(z.strictObject({
    name: label,
    sha256: z.string().regex(/^[a-f0-9]{64}$/i).optional().describe('Pin the original STL bytes when known.'),
  })).length(2).describe('Distinct component names. The first part is witness.a, the second witness.b.'),
  frame: label.optional().describe('Name the shared right-handed Cartesian frame. Omit if alignment is unknown.'),
  units: z.enum(['mm']).optional().describe('Declare mm only if both files and all transforms use millimeters. No rescaling.'),
  required_gap_mm: z.number().nonnegative().optional().describe('Minimum acceptable separation in mm. Omit for a positive gap of any resolved size.'),
};
export const motionSchema = z.strictObject({
  ...pair,
  transforms: z.array(transformSchema).max(2).optional().describe('Starting pose of both parts in the shared frame. Missing transforms leave the sweep unverified.'),
  motion: z.union([
    z.strictObject({ part: label, kind: z.literal('rotation'),
      angle_degrees: z.number().describe('Signed additional rotation around the starting axis through the placed pivot. No shortest-path wrapping.') }),
    z.strictObject({ part: label, kind: z.literal('translation'),
      offset_mm: vector.describe('Signed XYZ displacement in the shared frame. Orientation stays fixed.') }),
  ]).describe('One rigid part moves continuously from its starting pose. The other stays fixed.'),
});
export const clearanceSchema = z.strictObject({
  ...pair,
  poses: z.array(z.strictObject({
    name: label,
    transforms: z.array(transformSchema).max(2).optional().describe('Each pose is independent. Missing transforms leave this pose unverified.'),
  })).min(1).describe('Distinct named poses to measure. No interpolation or continuous sweep.'),
});
type Input = z.infer<typeof clearanceSchema>;
type MotionInput = z.infer<typeof motionSchema>;
type Pose = Input['poses'][number];

function checkNames(args: Input | MotionInput) {
  const { parts } = args;
  const poses = 'poses' in args ? args.poses : [args];
  const names = new Set(parts.map(p => p.name));
  if (names.size !== 2 || ('motion' in args ? !names.has(args.motion.part)
    : new Set(args.poses.map(p => p.name)).size !== args.poses.length)) throw new CadError('CAD_ALIGNMENT_INVALID');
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

export async function readParts(args: Pick<MotionInput, 'files' | 'parts'>, options: AttachmentOptions, call: Execution) {
  let remaining = MAX_BATCH_BYTES;
  const solids: Solid[] = [], parts = [];
  for (const [i, part] of args.parts.entries()) {
    call.enter('attachments');
    const mesh = await call.wait(readAttachment(args.files[i]!, { ...options, signal: call.signal }, Math.min(remaining, MAX_MESH_BYTES)));
    remaining -= mesh.length;
    const digest = sha256(mesh);
    if (part.sha256 && part.sha256.toLowerCase() !== digest) throw new CadError('CAD_HASH_MISMATCH');
    call.enter('validation');
    const solid = prepareSolid(mesh);
    solids.push(solid);
    parts.push({ name: part.name, sha256: digest, bytes: mesh.length, triangle_count: solid.triangle_count });
  }
  return { solids, parts };
}

// No provider, owner ID or compiler in this path. Each file is downloaded,
// pinned and validated once. Only measurements leave the request.
function checkPair(args: Input | MotionInput, options: AttachmentOptions, call: Execution) {
  return withCadSlot(async () => {
    checkNames(args);
    call.enter('cad_setup');
    if ('motion' in args) {
      if (!await call.wait(readyMotion())) throw new CadError('CAD_MOTION_UNAVAILABLE');
    } else if (!await call.wait(readyClearance())) throw new CadError('CAD_CLEARANCE_UNAVAILABLE');
    const { solids, parts } = await readParts(args, options, call);
    call.enter('clearance');
    const end = performance.now() + RENDER_MS;
    async function step() {
      await setImmediate();
      call.check();
      if (performance.now() >= end) {
        if ('motion' in args) throw new MotionBudgetExceeded();
        throw new CadError('CAD_CLEARANCE_TIMEOUT');
      }
    }
    const common = { status: 'checked', frame: args.frame ?? null, units: args.units ?? null, parts, required_gap_mm: args.required_gap_mm ?? 0 };
    if ('motion' in args) {
      const { motion, transforms = [] } = args;
      const index = parts.findIndex(p => p.name === motion.part);
      const moving = transforms.find(t => t.part === motion.part);
      const fixed = transforms.find(t => t.part !== motion.part);
      const report = !args.frame || !args.units ? unknownMotion('Declare a common frame and millimeters for both inputs.')
        : !moving || !fixed ? unknownMotion('A starting transform for each named part is required. No identity pose inferred.')
        : await measureMotion(solids[1-index]!, fixed, solids[index]!, moving, motion, index === 0, common.required_gap_mm, step);
      call.enter('delivery');
      return result({
        ...common, transforms, motion, ...report, method: motionMethod,
        limitations: 'Time t is the fraction of signed travel. verified_until ends the certified prefix. A violation is a measured example, not necessarily first contact. Witness a and b follow file order. A passing lower bound is not the exact minimum. Rigid meshes only. No self-intersection certification, contact exemptions, flex or print-fit prediction.',
      });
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
      ...common, method: clearanceMethod, poses,
      limitations: 'Only supplied poses of the declared rigid meshes. Witness points a and b follow file order in the common frame. Zero gap is not penetration depth. No continuous sweep, self-intersection certification, material, tolerance or print-fit prediction.',
    });
  });
}

export function checkCadClearance(args: Input, options: AttachmentOptions, call: Execution) {
  return checkPair(args, options, call);
}

export function checkCadMotion(args: MotionInput, options: AttachmentOptions, call: Execution) {
  return checkPair(args, options, call);
}
