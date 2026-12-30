export type Vec = [number, number, number];
export type Triangle = [Vec, Vec, Vec];

export const sub = (a: Vec, b: Vec): Vec => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const dot = (a: Vec, b: Vec) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const cross = (a: Vec, b: Vec): Vec => [
  a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0],
];
const along = (p: Vec, u: Vec, t: number): Vec => [p[0] + t * u[0], p[1] + t * u[1], p[2] + t * u[2]];
const squared = (d: Vec) => dot(d, d);
function unit(v: Vec): Vec {
  const length = Math.sqrt(squared(v));
  return [v[0] / length, v[1] / length, v[2] / length];
}

// Align the plane normal with the longest edge first. On thin triangles
// this keeps cross-product cancellation from tilting the long axis.
function faceNormal([a, b, c]: Triangle): Vec {
  const ab = sub(b, a), bc = sub(c, b), ca = sub(a, c);
  const x = squared(ab), y = squared(bc), z = squared(ca);
  const longest = x >= y && x >= z ? ab : y >= z ? bc : ca;
  const other = longest === ab ? bc : longest === bc ? ca : ab;
  const n = cross(longest, other);
  return unit(along(n, longest, -dot(n, longest) / squared(longest)));
}

function closestOnEdge(start: Vec, end: Vec, u: Vec, t: number): Vec {
  return t <= 0 ? start : t >= 1 ? end : along(start, u, t);
}

// Validated triangles in the same frame. An edge piercing the interior of
// a face certifies a transverse crossing. Coplanar overlap and boundary
// contact can also give zero separation, without proving penetration.
export function triangleDistance(a: Triangle, b: Triangle, epsilon: number) {
  let pa = a[0], pb = b[0], best = squared(sub(pa, pb));
  function consider(p: Vec, q: Vec) {
    const d = squared(sub(p, q));
    if (d < best) { best = d; pa = p; pb = q; }
  }

  function face(tri: Triangle, other: Triangle) {
    const n = faceNormal(tri);
    // Inward half-planes perpendicular to the face. The same inequalities
    // classify points in the plane and orthogonally projected vertices.
    const u = unit(cross(n, sub(tri[1], tri[0])));
    const v = unit(cross(n, sub(tri[2], tri[1])));
    const w = unit(cross(n, sub(tri[0], tri[2])));
    const margin = (p: Vec) => Math.min(dot(u, sub(p, tri[0])), dot(v, sub(p, tri[1])), dot(w, sub(p, tri[2])));
    let q = other[2], dq = dot(n, sub(q, tri[0]));
    for (const p of other) {
      const dp = dot(n, sub(p, tri[0]));
      if ((dp < 0 && dq > 0) || (dp > 0 && dq < 0)) {
        const edge = sub(q, p);
        const hit = along(p, edge, dp / (dp - dq));
        const inside = margin(hit);
        // At grazing incidence, an epsilon change in plane distance
        // moves the hit farther along the edge. Require that much room
        // inside the triangle before calling it a definite crossing.
        if (Math.abs(dp) > epsilon && Math.abs(dq) > epsilon &&
            inside > epsilon * Math.sqrt(squared(edge)) / Math.abs(dp - dq)) return hit;
        if (inside >= 0) consider(hit, hit);
      }
      if (dp * dp < best && margin(p) >= 0) {
        const projection = along(p, n, -dp);
        if (tri === a) consider(projection, p);
        else consider(p, projection);
      }
      q = p; dq = dp;
    }
  }
  const hit = face(a, b) ?? face(b, a);
  if (hit) return { a: hit, b: hit, distance: 0, crossing: true };

  // With no piercing, a closest pair lies on a vertex and face, or on
  // two edges. Enumerate endpoint projections as well as interior pairs,
  // so parallel segments and nested coplanar faces need no special case.
  for (let i = 0; i < 3 && best > 0; i++) {
    const p = a[i]!, pEnd = a[(i + 1) % 3]!, u = sub(pEnd, p);
    for (let j = 0; j < 3; j++) {
      const q = b[j]!, qEnd = b[(j + 1) % 3]!, v = sub(qEnd, q), r = sub(q, p);
      const vv = squared(v);
      consider(p, closestOnEdge(q, qEnd, v, -dot(r, v) / vv));
      consider(closestOnEdge(p, pEnd, u, dot(r, u) / squared(u)), q);
      // The cross product avoids subtracting nearly equal squared dot
      // products. Once s is known project back onto the second segment.
      const normal = cross(u, v), denominator = squared(normal);
      if (denominator > 0) {
        const s = dot(cross(r, v), normal) / denominator;
        if (s > 0 && s < 1) {
          const point = along(p, u, s);
          consider(point, closestOnEdge(q, qEnd, v, dot(sub(point, q), v) / vv));
        }
      }
    }
  }
  return { a: pa, b: pb, distance: Math.sqrt(best), crossing: false };
}
