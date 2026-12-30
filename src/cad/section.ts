import { CadError } from './render.js';

export type Cut = { axis: 'x' | 'y' | 'z'; position: number };
type Point = [number, number];
type Vertex = [number, number, number];
const axes = { x: [1, 2, 0], y: [0, 2, 1], z: [0, 1, 2] } as const;

function ambiguous(): never { throw new CadError('CAD_SECTION_AMBIGUOUS'); }

// Interpolate from the nearer endpoint, always ordering the same shared
// edge identically in both triangles. No spatial epsilon or vertex welding.
function intersect(low: Vertex, high: Vertex, position: number): Point {
  if (low[2] === position) return [low[0], low[1]];
  const [a, b] = position - low[2] <= high[2] - position ? [low, high] : [high, low];
  const t = (position - a[2]) / (b[2] - a[2]);
  return [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])];
}

// Input is a validated oriented binary mesh. Each segment points along the
// section boundary with material on its left in the displayed coordinate frame.
export async function sliceMesh(mesh: Buffer, { axis, position }: Cut, check: () => Promise<void>) {
  const [u, v, w] = axes[axis];
  const read = (i: number): Vertex => [
    mesh.readFloatLE(i + u * 4), mesh.readFloatLE(i + v * 4), mesh.readFloatLE(i + w * 4),
  ];
  const outgoing = new Map<string, { point: Point; next: string }>();
  const contacts = new Set<string>();
  const planeEdges = new Map<string, boolean>();
  await check();
  for (let i = 96, facet = 0; i < mesh.length; i += 50) {
    if (++facet % 1024 === 0) await check();
    const triangle = [read(i), read(i + 12), read(i + 24)];
    const on = triangle.filter(p => p[2] === position);
    if (on.length === 3) ambiguous();
    for (const p of on) contacts.add(p[0] + ',' + p[1]);
    if (on.length === 2) {
      // A plane through a shared edge cuts material only when the adjacent
      // faces straddle it. Reject tangent edges instead of moving the cut.
      const key = on.map(p => p.join(',')).sort().join('|');
      const positive = triangle.some(p => p[2] > position);
      if (planeEdges.get(key) === positive) ambiguous();
      if (planeEdges.has(key)) planeEdges.delete(key);
      else planeEdges.set(key, positive);
    }

    // Half-open classification emits a straddling edge just once.
    let up: Point | undefined, down: Point | undefined;
    for (let j = 0; j < 3; j++) {
      const a = triangle[j]!, b = triangle[(j + 1) % 3]!;
      if (a[2] <= position && b[2] > position) up = intersect(a, b, position);
      if (a[2] > position && b[2] <= position) down = intersect(b, a, position);
    }
    if (!up || !down) continue;
    if (on.length === 1 && triangle.filter(p => p[2] > position).length === 2) continue;
    // XZ faces -Y. XY and YZ face their positive axes.
    const [point, end] = axis === 'y' ? [up, down] : [down, up];
    const start = point.join(','), next = end.join(',');
    if (start === next || outgoing.has(start)) ambiguous();
    outgoing.set(start, { point, next });
  }
  if (planeEdges.size) ambiguous();
  for (const key of contacts) if (!outgoing.has(key)) ambiguous();

  // Walk every directed segment exactly once. Signed triangle fans about
  // local origins subtract holes without a quadratic loop containment test.
  const loops: Point[][] = [];
  let twiceArea = 0, steps = 0;
  for (const start of outgoing.keys()) {
    const loop: Point[] = [];
    let key = start, sum = 0;
    do {
      if (++steps % 1024 === 0) await check();
      const edge = outgoing.get(key);
      if (!edge) ambiguous();
      outgoing.delete(key);
      if (loop.length >= 2) {
        const [x, y] = loop[0]!, a = loop.at(-1)!, b = edge.point;
        sum += (a[0] - x) * (b[1] - y) - (a[1] - y) * (b[0] - x);
      }
      loop.push(edge.point);
      key = edge.next;
    } while (key !== start);
    if (!sum) ambiguous();
    loops.push(loop);
    twiceArea += sum;
  }
  if (!Number.isFinite(twiceArea) || (loops.length && twiceArea <= 0)) ambiguous();
  return { loops, area: twiceArea / 2 };
}
