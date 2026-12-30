import { CadError, MAX_MESH_BYTES } from './render.js';

type Point = [number, number, number];
export type BoundsCheck = { min: number[]; max: number[]; tolerance_mm: number };

export function matchesBounds(measured: { min: Point; max: Point }, expected: BoundsCheck) {
  const misses = (p: Point, target: number[]) => p.some((v, i) => Math.abs(v - target[i]!) > expected.tolerance_mm);
  return !misses(measured.min, expected.min) && !misses(measured.max, expected.max);
}

const subtract = (a: Point, b: Point): Point => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a: Point, b: Point) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: Point, b: Point): Point => [
  a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0],
];
function invalid(): never { throw new CadError('CAD_MESH_INVALID'); }

// Validate the exact binary export, independently of the renderer's exit code.
// Use exact float32 vertex equality (including +0 == -0), never weld gaps.
export function validateMesh(mesh: Buffer, expected?: BoundsCheck) {
  if (mesh.length > MAX_MESH_BYTES) throw new CadError('CAD_OUTPUT_TOO_LARGE');
  if (mesh.length < 84) invalid();
  const count = mesh.readUInt32LE(80);
  if (!count || mesh.length !== 84 + count * 50) invalid();

  const min: Point = [Infinity, Infinity, Infinity];
  const max: Point = [-Infinity, -Infinity, -Infinity];
  const vertices = new Map<string, number>();
  const edges = new Map<string, number>();
  function read(offset: number): Point {
    const point: Point = [mesh.readFloatLE(offset), mesh.readFloatLE(offset + 4), mesh.readFloatLE(offset + 8)];
    if (!point.every(Number.isFinite)) invalid();
    return point;
  }
  function vertex(p: Point) {
    const key = p.join(',');
    const id = vertices.get(key);
    if (id !== undefined) return id;
    for (const axis of [0, 1, 2] as const) {
      min[axis] = Math.min(min[axis], p[axis]);
      max[axis] = Math.max(max[axis], p[axis]);
    }
    const next = vertices.size;
    vertices.set(key, next);
    return next;
  }
  function edge(a: number, b: number) {
    const key = a < b ? a + ':' + b : b + ':' + a;
    const direction = a < b ? 1 : -1;
    const previous = edges.get(key);
    // Keep a closed pair in the map to reject three or more faces per edge.
    if (previous === undefined) edges.set(key, direction);
    else if (previous === -direction) edges.set(key, 0);
    else invalid();
  }

  // Shift the origin for numerical stability on translated models.
  const origin = read(96);
  let area = 0, volume = 0;
  for (let offset = 84; offset < mesh.length; offset += 50) {
    const normal = read(offset);
    const a = read(offset + 12), b = read(offset + 24), c = read(offset + 36);
    const product = cross(subtract(b, a), subtract(c, a));
    if (dot(normal, product) <= 0 || mesh.readUInt16LE(offset + 48) !== 0) invalid();
    const i = vertex(a), j = vertex(b), k = vertex(c);
    edge(i, j); edge(j, k); edge(k, i);
    area += Math.hypot(...product);
    volume += dot(subtract(a, origin), product);
  }
  for (const state of edges.values()) if (state !== 0) invalid();
  if (!(volume > 0) || !Number.isFinite(volume) || !Number.isFinite(area) || min.some((v, i) => v >= max[i]!)) invalid();
  if (expected && !matchesBounds({ min, max }, expected)) throw new CadError('CAD_BOUNDS_MISMATCH');
  return {
    triangle_count: count, vertex_count: vertices.size, bounds_mm: { min, max },
    signed_volume_mm3: volume / 6, surface_area_mm2: area / 2,
    opposite_edge_pairs: edges.size, expected_bounds_mm: expected ?? null,
  };
}
