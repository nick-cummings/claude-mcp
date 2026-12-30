import { validateMesh } from './mesh.js';
import type { Triangle, Vec } from './triangle-distance.js';

export type Transform = { pivot: number[]; axis: number[]; angle_degrees: number; position: number[] };
export type Solid = ReturnType<typeof prepareSolid>;
export type Placed = NonNullable<ReturnType<typeof placeSolid>>;
export type Step = () => Promise<void>;

// A positive surface separation alone does not rule out containment. Keep
// one vertex on *each* connected surface, including internal cavity walls.
export function prepareSolid(mesh: Buffer) {
  const { triangle_count, bounds_mm } = validateMesh(mesh);
  const vertices: Vec[] = [], faces: Vec[] = [];
  const index = new Map<string, number>();
  const parent: number[] = [];
  function vertex(offset: number) {
    const p: Vec = [mesh.readFloatLE(offset), mesh.readFloatLE(offset + 4), mesh.readFloatLE(offset + 8)];
    const key = p.join(',');
    let id = index.get(key);
    if (id === undefined) {
      id = vertices.length;
      index.set(key, id);
      vertices.push(p);
      parent.push(id);
    }
    return id;
  }
  function root(i: number) {
    while (i !== parent[i]) i = parent[i] = parent[parent[i]!]!;
    return i;
  }
  for (let i = 96; i < mesh.length; i += 50) {
    const a = vertex(i), b = vertex(i + 12), c = vertex(i + 24);
    parent[root(b)] = root(a);
    parent[root(c)] = root(a);
    faces.push([a, b, c]);
  }
  const samples = parent.flatMap((p, i) => p === i ? [i] : []);
  return { vertices, faces, samples, triangle_count, bounds_mm };
}

const axes = [0, 1, 2] as const;
export type Box = { min: Vec; max: Vec };
export type Node = Box & { start: number; end: number; children?: [Node, Node] };

// Split by triangle centroid, but bound every complete triangle. A box is
// only a lower bound for pruning. It cannot establish an intersection.
function tree(faces: Triangle[], start: number, end: number): Node {
  const min: Vec = [Infinity, Infinity, Infinity], max: Vec = [-Infinity, -Infinity, -Infinity];
  for (let i = start; i < end; i++) {
    for (const p of faces[i]!) for (const k of axes) {
      min[k] = Math.min(min[k], p[k]);
      max[k] = Math.max(max[k], p[k]);
    }
  }
  if (end - start <= 4) return { min, max, start, end };
  const axis = axes.reduce((a, b) => max[a] - min[a] >= max[b] - min[b] ? a : b);
  const center = (t: Triangle) => t[0][axis] + t[1][axis] + t[2][axis];
  const sorted = faces.slice(start, end).sort((a, b) => center(a) - center(b));
  for (let j = 0; j < sorted.length; j++) faces[start + j] = sorted[j]!;
  const mid = (start + end) >>> 1;
  return { min, max, start, end, children: [tree(faces, start, mid), tree(faces, mid, end)] };
}

// Normalize by the largest component first so a large finite direction cannot overflow.
export function unitAxis(axis: number[]): Vec | undefined {
  const largest = Math.max(...axis.map(Math.abs));
  if (!largest) return;
  const unit = axis.map(v => v / largest);
  const norm = Math.hypot(...unit);
  return [unit[0]! / norm, unit[1]! / norm, unit[2]! / norm];
}

// Rendering and measurement must use exactly the same rigid transform
// and reject the same collapsed geometry. Only measurement needs a BVH.
export function placeVertices(solid: Solid, t: Transform) {
  const { axis, pivot, angle_degrees, position } = t;
  const direction = unitAxis(axis);
  if (!direction) return;
  const [x, y, z] = direction;
  const angle = angle_degrees % 360 * Math.PI / 180;
  const c = Math.cos(angle), s = Math.sin(angle), f = 1 - c;
  let scale = Math.max(1, ...pivot.map(Math.abs), ...position.map(Math.abs));
  const points = solid.vertices.map(([u, v, w]): Vec => {
    scale = Math.max(scale, Math.abs(u), Math.abs(v), Math.abs(w));
    const a = u - pivot[0]!, b = v - pivot[1]!, d = w - pivot[2]!;
    const dot = f * (a*x + b*y + d*z);
    return [
      position[0]! + c*a + s*(y*d - z*b) + x*dot,
      position[1]! + c*b + s*(z*a - x*d) + y*dot,
      position[2]! + c*d + s*(x*b - y*a) + z*dot,
    ];
  });
  // Refuse collapsed facets and transforms that would overflow products
  // used by distance and winding predicates. No rescaling or vertex weld.
  const epsilon = scale * 1e-12;
  if (scale > Math.pow(Number.MAX_VALUE, 1 / 8)) return;
  for (const [ia,ib,ic] of solid.faces) {
    const a = points[ia]!, b = points[ib]!, c = points[ic]!;
    const u = b[0]-a[0], v = b[1]-a[1], w = b[2]-a[2];
    const i = c[0]-a[0], j = c[1]-a[1], k = c[2]-a[2];
    if (Math.hypot(v*k-w*j, w*i-u*k, u*j-v*i) <= epsilon * Math.max(Math.hypot(u,v,w), Math.hypot(i,j,k))) return;
  }
  return { points, epsilon };
}

export function placeSolid(solid: Solid, t: Transform) {
  const placed = placeVertices(solid, t);
  if (!placed) return;
  const { points, epsilon } = placed;
  const faces = solid.faces.map(([a,b,c]): Triangle => [points[a]!, points[b]!, points[c]!]);
  const hierarchy = tree(faces, 0, faces.length);
  const boxes = faces.map(([a,b,c]): Box => ({
    min: [Math.min(a[0], b[0], c[0]), Math.min(a[1], b[1], c[1]), Math.min(a[2], b[2], c[2])],
    max: [Math.max(a[0], b[0], c[0]), Math.max(a[1], b[1], c[1]), Math.max(a[2], b[2], c[2])],
  }));
  return { faces, boxes, samples: solid.samples.map(i => points[i]!), tree: hierarchy, epsilon };
}

export function distanceSquared(a: Box, b: Box) {
  let sum = 0;
  for (const k of axes) {
    const gap = Math.max(0, a.min[k] - b.max[k], b.min[k] - a.max[k]);
    sum += gap * gap;
  }
  return sum;
}

// Signed solid angle of an oriented triangle viewed from p. Summing the
// complete boundary cancels oppositely oriented cavity shells.
function angle([a,b,c]: Triangle, p: Vec) {
  const x = a[0]-p[0], y = a[1]-p[1], z = a[2]-p[2];
  const u = b[0]-p[0], v = b[1]-p[1], w = b[2]-p[2];
  const i = c[0]-p[0], j = c[1]-p[1], k = c[2]-p[2];
  const A = Math.hypot(x,y,z), B = Math.hypot(u,v,w), C = Math.hypot(i,j,k);
  const det = x*(v*k-w*j) + y*(w*i-u*k) + z*(u*j-v*i);
  return 2 * Math.atan2(det, A*B*C + (x*u+y*v+z*w)*C + (u*i+v*j+w*k)*A + (i*x+j*y+k*z)*B);
}

// Only after ruling out surface contact. Then one winding classification
// holds everywhere on a connected surface, however concave the other part.
export async function containedPoint(a: Placed, b: Placed, step: Step) {
  let work = 0;
  for (const p of a.samples) {
    if (axes.some(k => p[k] < b.tree.min[k] || p[k] > b.tree.max[k])) continue;
    let total = 0;
    for (const face of b.faces) {
      if (++work % 4096 === 0) await step();
      total += angle(face, p);
    }
    const turns = total / (4 * Math.PI);
    if (Math.abs(turns - 1) < 1e-6) return p;
    if (!(Math.abs(turns) < 1e-6)) return 'ambiguous';
  }
}
