# M16 · Continuous hinge and slide checks

Starting in 0.16.0, `check_cad_motion` checks the gap between two rigid
binary STL parts throughout a rotation or straight slide. It runs in the
relay with no Claude calls, source execution or file storage. For individual
poses or independent measurements at a reported witness, use
[`check_cad_clearance`](M15-CLEARANCE.md).

## Define the motion

Supply the two authorized files and matching `parts` in file order.
Pin known SHA-256 values. Use the same [placement convention](M15-CLEARANCE.md#place-the-parts)
as for static checks, including one starting transform per part. Name the
shared right-handed `frame` and declare `units: "mm"`. STL files do not
encode units. The relay never guesses a placement or rescales the mesh.

One named part moves. The other stays fixed. The parameter `t` runs
from 0 to 1 and measures the fraction of requested travel.

| Motion | Placement at t |
| --- | --- |
| `{part: "lid", kind: "rotation", angle_degrees: -75}` | Subtract 75 × t degrees from the lid's starting angle about its own axis through the placed pivot. Keep its position fixed. |
| `{part: "bolt", kind: "translation", offset_mm: [15,0,0]}` | Add 15 × t mm to the bolt's starting X position in the shared frame. Keep its orientation fixed. |

Rotation follows the right-hand rule around the normalized starting axis.
The angle is a signed change. For example, +270° travels through +90°.
A sweep of at least one revolution covers the entire circle. The checker
only needs to analyze the first signed turn and maps observations back
to the original travel fraction. Zero travel checks the starting pose.

## Try a hidden obstruction

Use two copies of the [20 mm fixture cube](M15-CLEARANCE.md#try-two-cubes).
This example uses paths for the native adapter. Direct MCP clients use
[authorized file references](M3-ATTACHMENTS.md#native-chatgpt-and-direct-mcp-callers).

```ts
const base = {
  part: "base", pivot: [0, 0, 0], position: [0, 0, 0],
  axis: [1, 0, 0], angle_degrees: 0
}
const request = {
  files: [basePath, boltPath],
  parts: [{ name: "base", sha256: digest }, { name: "bolt", sha256: digest }],
  frame: "assembly", units: "mm", required_gap_mm: 1,
  transforms: [base, { ...base, part: "bolt", position: [40, 3, 1] }],
  motion: { part: "bolt", kind: "translation", offset_mm: [-160, 0, 0] }
}
```

The start, midpoint and end are clear. The leading face moves from
X = 40 to −120 mm. Its gap from the base first reaches 1 mm after
19 mm of travel. Expect a failure with `verified_until` at or below
19/160 and a measured violation just beyond it. With a zero minimum,
the first contact lies at 20/160. A transverse crossing confirms overlap.

## Read the result

Check `status: "checked"`, the hashes, starting transforms and requested
motion before using `result`. Invalid inputs, stale hashes and failed
readiness checks return tool errors.

- **Pass** requires `verified_until: 1`. The smallest conservative
  `lower_bound_mm` across certified intervals can be smaller than the
  actual minimum. A zero minimum still requires positive separation.
- **Fail** requires a measured violation. Read `violation.t`, `relation`,
  `gap_mm`, and the common-frame witness points `a` and `b` in file
  order. A positive gap below the requested margin can fail before
  parts touch. A zero gap gives no penetration depth.
- **Unverified** covers missing alignment, insufficient numerical margin,
  ambiguous contact or unfinished coverage without a known violation.
  Inspect `reason` and any `unresolved` measurement. At zero required gap
  a touch alone cannot establish penetration. No stop is silently exempted.

`verified_until` ends the uninterrupted clear prefix. A null value means
even the start lacks a certificate. If present, the prefix endpoint and
`violation.t` bracket the transition to a violation. The witness need
not be the first point of contact. Refinement targets at most 0.001 mm
of point travel across the bracket once a violation is known. Read the
actual bracket because limited precision or time can leave it wider.
This target never qualifies an interval for a pass.

## How coverage is established

The initial pose is tested for surface separation and containment in both
directions. Separated solids cannot become nested without their surfaces
meeting. Each interval uses a bounding box hierarchy at its midpoint.
Boxes expand to cover the full motion. Where boxes are too close, the
midpoint closest points suggest a separating direction. The checker
projects all six triangle vertices and bounds their excursions in either
part's frame. Either frame can establish a separating gap.

For translation the projection changes linearly. For rotation through
a half-interval of h radians, a vertex at radius r has acceleration of
magnitude r with respect to angle. Its displacement along a unit direction
is bounded by the absolute projected tangent times h plus the projected
radius times h²/2, and also by the projected diameter. These bounds include
the curved travel between endpoints. Convexity extends vertex bounds to
the entire triangle. The checker subtracts a scale-dependent numerical
guard (`epsilon_mm`) and requires a gap strictly above the requested
minimum, so equality within numerical resolution can stay unverified.

Uncertain intervals are split in travel order. A failed bound alone
cannot establish a collision. Only a direct measurement can do that.
`observations` counts direct pose checks. `certified_intervals` counts
intervals covered by bounds. The existing 30-second clearance budget
applies to the sweep. Expiry preserves any witnessed failure and clear
prefix. Caller cancellation stops the request.

Use properly oriented, closed, non-self-intersecting solids that pass
the [mesh checks](M8-CAD.md#worker-and-checks). Each STL is limited to
3,375,000 bytes. This verifies the declared pair of rigid meshes only.
It cannot validate assembly alignment, deformation, allowed contacts,
manufacturing tolerances, or a printed mechanism.

## Release check

After CI and merge, verify the deployed commit, build, migrations and
health. Check `relay.cad.motion.ready` and compare the callable tool with
`relay.tool_requirements.cad_motion`. Refresh Claude MCP Production in
ChatGPT Plugins if discovery is stale.

Run the hidden obstruction, a clear rotation and an incomplete placement.
Check both hashes, coverage, witness location, and zero inference attempts.
Recheck connection status and report native results separately from local
or SDK tests.
