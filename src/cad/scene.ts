import type { Motion } from './motion.js';
import { CadError } from './render.js';
import { placeVertices, type Solid, type Step, type Transform } from './solid.js';
import { dot, sub, type Vec } from './triangle-distance.js';

export const sceneViews = ['isometric', 'top', 'front', 'right'] as const;
export type SceneView = typeof sceneViews[number];
export type ScenePart = { solid: Solid; pose: Transform; role: 'a' | 'b' | 'other' };

const a = 1 / Math.sqrt(2), b = 1 / Math.sqrt(6), c = 1 / Math.sqrt(3);
// Right, up and toward the viewer. In the right view +Y runs to the right.
const axes: Record<SceneView, [Vec,Vec,Vec]> = {
  isometric: [[a,a,0], [-b,b,2*b], [c,-c,c]],
  top: [[1,0,0], [0,1,0], [0,0,1]],
  front: [[1,0,0], [0,0,1], [0,-1,0]],
  right: [[0,1,0], [0,0,1], [1,0,0]],
};
const colors = { a: 0x117e80, b: 0xe48035, other: 0xb5c6d0 };
function invalid(): never { throw new CadError('CAD_VISUAL_INVALID'); }

export function poseAt(pose: Transform, motion: Motion | undefined, t: number): Transform {
  if (!(t >= 0 && t <= 1)) invalid();
  if (!motion) return pose;
  if (motion.kind === 'translation') {
    return { ...pose, position: pose.position.map((v,i) => v + t * motion.offset_mm[i]!) };
  }
  // Reduce only after multiplying by the fraction of signed travel.
  return { ...pose, angle_degrees: pose.angle_degrees % 360 + (t * motion.angle_degrees) % 360 };
}

// Projected coordinates have Y down and Z toward the viewer, all in
// pixels. Recover the face normal in the right-handed camera frame.
function triangle(p: Vec, q: Vec, r: Vec, base: number, pixels: Uint32Array, depth: Float64Array, width: number) {
  const [x,y,z] = p;
  const u = q[0]-x, v = q[1]-y, w = q[2]-z;
  const i = r[0]-x, j = r[1]-y, k = r[2]-z;
  const nz = v*i-u*j;
  if (nz <= 0) return 0; // back face or edge-on
  const left = Math.ceil(Math.min(x,q[0],r[0])), right = Math.floor(Math.max(x,q[0],r[0]));
  const top = Math.ceil(Math.min(y,q[1],r[1])), bottom = Math.floor(Math.max(y,q[1],r[1]));
  if (left > right || top > bottom) return 0;
  const nx = w*j-v*k, ny = w*i-u*k;
  const light = (-0.37*nx + 0.66*ny + 0.65*nz) / Math.hypot(nx,ny,nz);
  const shade = 0.63 + 0.48 * Math.max(0, light);
  const color = Math.round((base >> 16)*shade) << 16 |
    Math.round(((base >> 8) & 255)*shade) << 8 | Math.round((base & 255)*shade);
  for (let row = top; row <= bottom; row++) {
    const dy = row-y;
    for (let col = left; col <= right; col++) {
      const dx = col-x;
      const s = (dy*i-dx*j)/nz, t = (dx*v-dy*u)/nz;
      if (s < -1e-9 || t < -1e-9 || s+t > 1+1e-9) continue;
      const d = z + s*w + t*k;
      const index = row*width + col;
      if (d > depth[index]!) {
        depth[index] = d;
        pixels[index] = color;
      }
    }
  }
  return (right-left+1)*(bottom-top+1);
}

// Fit one camera to the exact vertices at every requested pose. These
// samples frame a picture only. Motion verification uses swept bounds.
export async function camera(parts: ScenePart[], view: SceneView, motion: Motion | undefined, movingIndex: number,
  times: number[], width: number, height: number, step: Step) {
  await step();
  if (!times.length || !parts.length || (motion && !parts[movingIndex]) ||
      !Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0) invalid();
  const [right,up,near] = axes[view];
  const moving = motion ? parts[movingIndex] : undefined;
  const fixed = parts.filter((_,i) => !motion || i !== movingIndex);
  function vertices(part: ScenePart, t: number) {
    const pose = poseAt(part.pose, part === moving ? motion : undefined, t);
    return placeVertices(part.solid, pose)?.points ?? invalid();
  }
  let origin: Vec | undefined;
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const part of parts) {
    for (const t of part === moving ? times : [0]) {
      await step();
      for (const p of vertices(part,t)) {
        origin ??= p;
        const d = sub(p, origin);
        const x = dot(d,right), y = dot(d,up);
        minX = Math.min(minX,x); maxX = Math.max(maxX,x);
        minY = Math.min(minY,y); maxY = Math.max(maxY,y);
      }
    }
  }
  const scale = 0.84 * Math.min(width/(maxX-minX), height/(maxY-minY));
  if (!origin || !(scale > 0) || !Number.isFinite(scale)) invalid();
  const cx = (minX+maxX)/2, cy = (minY+maxY)/2;
  // Pixel centers have integer coordinates. Project witness markers
  // through the same function as the vertices they refer to.
  function project(p: Vec): Vec {
    const d = sub(p, origin!);
    return [(width-1)/2 + scale*(dot(d,right)-cx), (height-1)/2 - scale*(dot(d,up)-cy), scale*dot(d,near)];
  }
  const depth = new Float64Array(width*height);
  async function draw(part: ScenePart, t: number, pixels: Uint32Array) {
    await step();
    const points = vertices(part,t).map(project);
    for (const [x,y,z] of points) {
      if (!(x >= -0.5 && x <= width-0.5 && y >= -0.5 && y <= height-0.5 && Number.isFinite(z))) invalid();
    }
    const color = colors[part.role];
    let area = 0, count = 0;
    for (const [i,j,k] of part.solid.faces) {
      area += triangle(points[i]!, points[j]!, points[k]!, color, pixels, depth, width);
      if (++count >= 2048 || area >= 300_000) {
        await step();
        area = count = 0;
      }
    }
  }
  // Cache the static surfaces for a sequence, including depth so that
  // a moving part can disappear behind them and reappear in front.
  let cache: { pixels: Uint32Array; depth: Float64Array } | undefined;
  if (moving && times.length > 1) {
    const pixels = new Uint32Array(depth.length);
    depth.fill(-Infinity);
    for (const part of fixed) await draw(part,0,pixels);
    cache = { pixels, depth: depth.slice() };
  }
  async function render(t: number, pixels: Uint32Array) {
    if (pixels.length !== depth.length) invalid();
    await step();
    if (cache) {
      depth.set(cache.depth);
      for (let i=0; i<depth.length; i++) if (depth[i] !== -Infinity) pixels[i] = cache.pixels[i]!;
    } else {
      depth.fill(-Infinity);
      for (const part of fixed) await draw(part,0,pixels);
    }
    if (moving) await draw(moving,t,pixels);
    if (!depth.some(Number.isFinite)) invalid();
    await step();
  }
  return { project, scale, render };
}
