# M15 · Check clearance between two parts

Starting in 0.15.0, `check_cad_clearance` measures two binary STL solids
at specified poses. The relay uses request memory only. It makes no Claude
call, compiles no source and returns measurements without files or previews.

## Place the parts

Supply two [authorized file references](M3-ATTACHMENTS.md#native-chatgpt-and-direct-mcp-callers)
and two named `parts` in the same order. Pin each part with its `sha256`
when known. A stale pin returns `CAD_HASH_MISMATCH`. Declare `units: "mm"`
and name the shared coordinate `frame`. Both files must already use
millimeters. The relay applies no scaling.

Give each part a unique, case-sensitive name. Give each pose a unique name
and a transform for each part, including the fixed part. Coordinates are
XYZ triples. A transform names its `part`, rotates it about a local `pivot`
using the right-hand rule around `axis` by `angle_degrees`, then places
that pivot at `position` in the shared frame.

For a hinge, pick a point on the pin axis in the lid file as its pivot.
Use the corresponding point on the assembled hinge as its position. Keep
both points fixed across poses. Include the rotation from print orientation
to assembled orientation when specifying each angle.

## Try two cubes

After the build, make two copies of `public/fixtures/cube.stl`. Each cube
spans 0 to 20 mm on every axis. This example assumes the native path adapter,
the two copy paths and the SHA-256 calculated from their identical bytes.

```ts
const fixed = {
  part: "body", pivot: [0, 0, 0], axis: [1, 0, 0],
  angle_degrees: 0, position: [0, 0, 0]
}
const lid = (position: number[]) => ({ ...fixed, part: "lid", position })
const request = {
  files: [bodyPath, lidPath],
  parts: [{ name: "body", sha256: digest }, { name: "lid", sha256: digest }],
  units: "mm", frame: "assembly", required_gap_mm: 1,
  poses: [
    { name: "clear", transforms: [fixed, lid([22, 0, 0])] },
    { name: "collision", transforms: [fixed, lid([10, 3, 1])] },
    { name: "missing", transforms: [fixed] }
  ]
} as const
```

| Pose | Expected relation | Gap in mm | Result |
| --- | --- | --- | --- |
| clear | `separated` | 2 | `pass` |
| collision | `intersecting` | 0 | `fail` |
| missing | `unverified` | `null` | `unverified` |

## Read the measurements

Require `status: "checked"`. Verify both hashes in `parts`, then read each
pose's transforms, `relation`, `gap_mm` and `result`. The method and part
hashes apply to every pose. A pose passes only when the solids are separated
and the gap meets or exceeds `required_gap_mm`, which defaults to zero.

- `witness.a` and `witness.b` locate the closest points or the interference
  in the shared frame, in file order. A zero gap gives no penetration depth.
- `contact_or_overlap` covers touching or numerically indistinguishable
  surfaces. The reported gap is zero. If the required gap exceeds the
  numerical threshold `epsilon_mm`, the result is `fail`. Otherwise it
  remains `unverified`. This threshold accounts for numerical precision,
  independent of any design margin.
- Missing units or frame, an omitted transform or a zero-length axis leaves
  the affected pose `unverified`. No identity placement is assumed. The gap
  and witness are `null`.
- The numerical threshold is 10⁻¹² times the largest absolute input
  coordinate, pivot or position component across both parts, with a minimum
  scale of 1 mm. Exact equality with a positive minimum passes when the gap
  is resolved. A nonzero difference within this threshold leaves the result
  `unverified`, with both the measured gap and closest points available.

The relay checks triangle distances, pruning triangle groups using a hierarchy
of bounding boxes. When surfaces are apart, winding checks on each connected
shell detect containment. Use properly oriented solids without self-intersections.
Each input must pass the [binary mesh checks](M8-CAD.md#worker-and-checks)
and fit the 3,375,000-byte mesh limit. All poses share one 30-second computation
budget. For large cases, check fewer poses per call.

A few clear hinge angles cannot certify the full sweep. Printer tolerances,
material flex and physical fit require separate evaluation.

## Release check

After CI and merge, verify the deployed commit, build, migrations and health.
Check `relay.cad.clearance.ready` in Production and compare
`relay.tool_requirements.cad_clearance` with the callable tool. Refresh
Claude MCP Production in ChatGPT Plugins if discovery is stale.

Run the cube example and compare both digests, all three results and the
witness locations. For the collision, the common region spans X = 10–20,
Y = 3–20 and Z = 1–20 mm. Check `execution.inference_attempts` is zero
and recheck connection status. Record automated and native results separately.
