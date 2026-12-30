import { exact } from './exact.js';
import type { Solid, Step } from './solid.js';
import type { Vec } from './triangle-distance.js';

export type WallProbe = { axis: 'x' | 'y' | 'z'; at_mm: number[] };
type Point = [bigint, bigint, bigint];
type Hit = { position: bigint; entering: boolean; integral: boolean };
const method = 'Shortest material chord along this one axis line, from oriented triangle crossings in the original mesh coordinates.';
const cross = (a: Point, b: Point) => a[0]*b[1] - a[1]*b[0];

// All hits lie within the float32 mesh. Drop insignificant low bits of
// the 2^-1074 units before conversion to keep even the largest hit finite.
const mm = (units: bigint) => Number(units / (1n << 512n)) * 2 ** -562;

function coplanar(a: Point, b: Point, c: Point, d: Point) {
  const sub = (p: Point): Point => [p[0]-a[0], p[1]-a[1], p[2]-a[2]];
  const u = sub(b), v = sub(c), w = sub(d);
  return cross(u,v)*w[2] + cross(v,w)*u[2] + cross(w,u)*v[2] === 0n;
}

function unknown(reason: string, interval_count: number | null = null) {
  return { method, result: 'unverified', reason, interval_count, measured_mm: null, witness: null } as const;
}

// Use a cyclic projection so positive projected area always denotes an
// exit along the increasing axis. The caller supplies the other two
// coordinates in XYZ order, which reverses the projection for Y.
export async function measureWall(solid: Solid, probe: WallProbe, required: number, step: Step) {
  await step();
  if (probe.at_mm.length !== 2 || !probe.at_mm.every(Number.isFinite) || !Number.isFinite(required)) {
    return unknown('The line and minimum thickness must use finite coordinates.');
  }
  const k = 'xyz'.indexOf(probe.axis), u = (k + 1) % 3, v = (k + 2) % 3;
  const x = probe.at_mm[k === 1 ? 1 : 0]!, y = probe.at_mm[k === 1 ? 0 : 1]!;
  const X = exact(x), Y = exact(y);
  const { min, max } = solid.bounds_mm;
  const epsilon = Math.max(1, ...min.map(Math.abs), ...max.map(Math.abs)) * 1e-12;
  const guard = exact(epsilon) ** 2n;
  const project = (p: Vec): Point => [exact(p[u]!) - X, exact(p[v]!) - Y, exact(p[k]!)];
  const seams = new Map<string, { opposite: Point; entering: boolean }>();
  const hits: Hit[] = [];
  const grazing = 'The line grazes a face, vertex or unresolved edge. Move the probe away from the boundary.';
  for (const [i, face] of solid.faces.entries()) {
    if (i && i % 512 === 0) await step();
    const a = solid.vertices[face[0]]!, b = solid.vertices[face[1]]!, c = solid.vertices[face[2]]!;
    if (x < Math.min(a[u]!, b[u]!, c[u]!) || x > Math.max(a[u]!, b[u]!, c[u]!) ||
        y < Math.min(a[v]!, b[v]!, c[v]!) || y > Math.max(a[v]!, b[v]!, c[v]!)) continue;

    // Exact signed barycentric numerators. Never merge two physically
    // distinct walls merely because their hit positions round together.
    const p = [project(a), project(b), project(c)] as const;
    const weights = [cross(p[1],p[2]), cross(p[2],p[0]), cross(p[0],p[1])] as const;
    if (weights.some(w => w < 0n) && weights.some(w => w > 0n)) continue;
    const area = weights[0] + weights[1] + weights[2];
    if (!area) return unknown(grazing);
    const entering = area < 0n;
    let seam: string | undefined;
    for (const j of [0,1,2] as const) {
      const l = (j+1)%3, r = (j+2)%3, weight = weights[j];
      if (!weight) {
        if (seam) return unknown(grazing); // Projected vertex.
        const left = face[l]!, right = face[r]!;
        seam = left < right ? left + ':' + right : right + ':' + left;
        const previous = seams.get(seam);
        if (!previous) seams.set(seam, { opposite: p[j], entering });
        else {
          if (previous.entering !== entering || !coplanar(...p, previous.opposite)) return unknown(grazing);
          seams.delete(seam);
        }
      } else {
        const dx = p[l]![0] - p[r]![0], dy = p[l]![1] - p[r]![1];
        if (weight*weight <= guard*(dx*dx + dy*dy)) return unknown(grazing);
      }
    }
    // An interior triangulation diagonal belongs to two coplanar faces
    // with matching orientation. Count that crossing only once.
    if (seam && seams.has(seam)) continue;
    const z = p[0][2]*weights[0] + p[1][2]*weights[1] + p[2][2]*weights[2];
    hits.push({ position: z / area, entering, integral: z % area === 0n });
  }
  if (seams.size) return unknown(grazing);
  if (!hits.length) return unknown('The line crosses no material.', 0);
  await step();
  hits.sort((a,b) => a.position < b.position ? -1 : a.position > b.position ? 1 : 0);
  let measured_mm = Infinity, start = 0n, end = 0n, uncertain = false;
  const target = exact(required);
  for (const [i, hit] of hits.entries()) {
    if (i && i % 512 === 0) await step();
    if (hit.entering !== (i % 2 === 0) || (i && mm(hit.position - hits[i-1]!.position) <= epsilon)) {
      return unknown('Overlapping, coincident or inconsistently oriented crossings prevent reliable material intervals.');
    }
    if (hit.entering) continue;
    const entry = hits[i-1]!, width = hit.position - entry.position;
    const thickness = mm(width);
    if (thickness < measured_mm) {
      measured_mm = thickness;
      start = entry.position;
      end = hit.position;
    }
    // Division above loses less than one 2^-1074 unit per endpoint.
    // Accept equality only if both divisions and the comparison are exact.
    if (Math.abs(thickness - required) <= epsilon && !(entry.integral && hit.integral && width === target)) uncertain = true;
  }
  if (hits.length % 2) return unknown('The line has an unmatched material boundary.');
  const point = (position: bigint) => {
    const xyz = [...probe.at_mm];
    xyz.splice(k, 0, mm(position));
    return xyz as Vec;
  };
  const result: 'pass' | 'fail' | 'unverified' = required - measured_mm > epsilon ? 'fail' : uncertain ? 'unverified' : 'pass';
  return {
    method, measured_mm, interval_count: hits.length / 2, result,
    witness: { start_mm: point(start), end_mm: point(end) },
    reason: result === 'unverified' ? 'The thickness is within numerical resolution of the requested minimum.' : null,
  } as const;
}
