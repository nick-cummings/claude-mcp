// Recognize a restricted class of solids by accounting for every triangle of
// an already validated, oppositely edge-paired STL. Never sample Z or infer
// continuity from two rims. Exact keys below deliberately do not weld vertices.
import { setImmediate } from 'node:timers/promises';

type Point = { x: number; y: number };
type Vertex = Point & { z: number };
type Wall = { start: Point; end: Point; high: number; low: number };
type Ring = { points: Point[]; high: number; low: number; turn: number };

const key = (p: Point) => p.x + ',' + p.y;

// Reject near-indeterminate orientations instead of classifying rounded zero.
function orientation(a: Point, b: Point, c: Point) {
  const l = (b.x - a.x) * (c.y - a.y), r = (b.y - a.y) * (c.x - a.x);
  if (Math.abs(l - r) <= 8 * Number.EPSILON * (Math.abs(l) + Math.abs(r))) return 0;
  return Math.sign(l - r);
}

// All strictly same-sign turns and exactly one full rotation of the edge
// directions. The latter rules out star polygons with locally convex turns.
function convexTurn(points: Point[]) {
  const turn = orientation(points[0]!, points[1]!, points[2]!);
  if (!turn) return 0;
  let crossings = 0;
  for (let i = 0; i < points.length; i++) {
    const a = points[i]!, b = points[(i + 1) % points.length]!, c = points[(i + 2) % points.length]!;
    if (orientation(a, b, c) !== turn) return 0;
    if (a.y >= b.y && c.y > b.y) crossings++;
  }
  return crossings === 1 ? turn : 0;
}

function rings(walls: Map<string, Wall>) {
  const result: Ring[] = [];
  for (const first of walls.values()) {
    const { low, high, start } = first;
    const points: Point[] = [];
    let current = first;
    do {
      points.push(current.start);
      walls.delete(high + ':' + key(current.start));
      if (key(current.end) === key(start)) break;
      const next = walls.get(high + ':' + key(current.end));
      if (!next || next.low !== low) return;
      current = next;
    } while (true);
    if (points.length < 3) return;
    const turn = convexTurn(points);
    if (!turn) return;
    // Fix both the fit's angular reference and summation order regardless
    // of which pair of triangles appeared first in the STL.
    const anchor = points.reduce((a, b) => b.x < a.x || (b.x === a.x && b.y < a.y) ? b : a);
    const startIndex = points.indexOf(anchor);
    result.push({ points: [...points.slice(startIndex), ...points.slice(0, startIndex)], low, high, turn });
  }
  return result;
}

async function surfaces(mesh: Buffer, check: () => void) {
  const read = (i: number): Vertex => ({ x: mesh.readFloatLE(i), y: mesh.readFloatLE(i + 4), z: mesh.readFloatLE(i + 8) });
  const caps = new Map<number, number>();
  const halves = new Map<string, { upper: boolean; repeated: string }>();
  const walls = new Map<string, Wall>();
  for (let i = 96; i < mesh.length; i += 50) {
    if ((i - 96) % (50 * 1024) === 0) {
      await setImmediate();
      check();
    }
    let a = read(i), b = read(i + 12), c = read(i + 24);
    if (a.z === b.z && b.z === c.z) {
      const sign = orientation(a, b, c);
      if (!sign || (caps.has(a.z) && caps.get(a.z) !== sign)) return;
      caps.set(a.z, sign);
      continue;
    }
    // Cyclically rotate to a horizontal edge. Pair a top and bottom triangle
    // only if they tile an entire vertical rectangle along the same diagonal.
    if (b.z === c.z) [a, b, c] = [b, c, a];
    else if (c.z === a.z) [a, b, c] = [c, a, b];
    if (a.z !== b.z || (key(c) !== key(a) && key(c) !== key(b))) return;
    const upper = a.z > c.z;
    const [start, end] = upper ? [a, b] : [b, a];
    const high = Math.max(a.z, c.z), low = Math.min(a.z, c.z);
    const from = high + ':' + key(start);
    const id = from + ':' + low + ':' + key(end);
    const half = halves.get(id);
    if (!half) halves.set(id, { upper, repeated: key(c) });
    else {
      if (half.upper === upper || half.repeated === key(c) || walls.has(from)) return;
      halves.delete(id);
      walls.set(from, { start, end, high, low });
    }
  }
  if (halves.size) return;
  return { caps, walls };
}

function sameProfile(a: Point[], b: Point[]) {
  if (a.length !== b.length) return false;
  const start = b.findIndex(p => key(p) === key(a[0]!));
  return start >= 0 && a.every((p, i) => key(p) === key(b[(start + i) % b.length]!));
}

export async function boreProfile(mesh: Buffer, check: () => void) {
  const surfacesFound = await surfaces(mesh, check);
  if (!surfacesFound) return;
  const { caps, walls } = surfacesFound;
  const loops = rings(walls);
  if (!loops) return;
  // Top edges on exterior walls run clockwise. Accept exactly one enclosing
  // prism, one top bore and optionally its opposing blind bore. All cap faces
  // on each plane must point the same way. With paired edges, their winding
  // is fixed by the wall loops: annulus, solid end or a complete flat floor.
  const exterior = loops.filter(r => r.turn < 0);
  const body = exterior[0];
  if (exterior.length !== 1 || !body) return;
  const { high, low } = body;
  if (caps.get(high) !== 1 || caps.get(low) !== -1) return;
  const openings = loops.filter(r => r.turn > 0);
  const bore = openings.find(r => r.high === high);
  if (!bore || bore.low < low) return;
  const through = bore.low === low;
  if (!through && caps.get(bore.low) !== 1) return;
  const opposite = openings.find(r => r !== bore);
  if (opposite && (opposite.low !== low || opposite.high >= bore.low ||
      caps.get(opposite.high) !== -1 || !sameProfile(bore.points, opposite.points))) return;
  if (openings.length > 2 || caps.size !== (through ? 2 : opposite ? 4 : 3)) return;
  check();
  return { exterior: body.points, rim: bore.points, top: high, end: bore.low, through };
}
