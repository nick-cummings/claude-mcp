# M12 · Check a vertical bore

Use `bore` to test one straight hole against the actual mesh. For example,
two 20 mm cubes can have identical bounds and volume even if one hole is
2 mm right of center. The X measurement distinguishes them. A separate through
check detects a floor hidden between two matching openings.

## Specify the feature

To check a saved binary STL, use [`inspect_cad`](M11-INSPECTION.md) with its
verified file reference and digest. This example assumes millimeters and
the native path adapter. It requests measurements alone.

```ts
const bore = {
  axis: "z",
  center: [10, 10],
  diameter: 6,
  through: true,
  tolerance: { center: 0.01, diameter: 0.01 },
  min_clear_diameter: 5.98
} as const

const inspection = {
  files: [savedPath],
  expected_sha256: savedDigest,
  units: "mm",
  preview: false,
  bore
} as const
```

The center is an absolute `[x, y]` coordinate. The center tolerance applies
to each axis independently. Diameter and depth have their own absolute
tolerances. Use positive dimensions and nonnegative tolerances in the same
units. For inspection, declare `mm`, `cm` or `in` according to the original
coordinates. The relay does no rescaling. With unknown units, leave `units`
out and expect `unverified`. Inspection calls no provider.

Include both `depth` and `tolerance.depth` for a blind hole. Omit both
for a through hole. Measure blind depth down from maximum Z to the first
floor. On a cube from Z = 0 to 20, the following target leaves a 5-unit floor.

```json
{
  "axis": "z",
  "center": [10, 10],
  "diameter": 6,
  "through": false,
  "depth": 15,
  "tolerance": { "center": 0.01, "diameter": 0.01, "depth": 0.01 }
}
```

For an explicitly requested design or revision, add the same `bore` object
to [`generate_cad`](M8-CAD.md#create-a-part). Generation uses millimeters.
Claude receives the design targets in the single generation request. The
relay independently checks the rendered mesh, even with `exports: []`.
Omit `bore` on either tool to skip feature checking.

## Interpret the result

Require `status: "inspected"` for inspection or `status: "validated"` for
generation. A valid mesh can still fail a design requirement. Accept the
requested feature only when `bore.result` is `pass`. For `fail` or
`unverified`, report which criteria missed their targets or lacked evidence.
Both verdicts preserve otherwise valid outputs. Neither triggers a repair
or another inference.

Read the individual comparisons in `bore.criteria`.

| Criterion | What the relay checks |
| --- | --- |
| `center_x`, `center_y` | Mean X and mean Y of the rim vertices against the requested position |
| `diameter` | Twice the mean distance from the fitted center to the rim vertices |
| `through` | Whether the opening continues to the opposite face |
| `depth` | Depth of a requested blind hole. If the bore goes through, there is no floor to measure and this criterion is unverified. |
| `min_clear_diameter` | Twice the shortest distance from the fitted center to a wall must meet or exceed this optional minimum. No tolerance applies. |

For a regular 48-sided profile with nominal diameter 6 mm, the centered
clear diameter is about 5.987 mm (`6 × cos(π/48)`). A minimum of 5.98 mm
passes. A minimum of 6 mm fails even if the nominal diameter passes. The
clear diameter describes the opening down to its floor or exit. Require
`through: true` as well when a pin must pass all the way through.

For a recognized bore, `bore.measurements` includes the facet count,
entry and end Z, opening depth, center and both diameters. Otherwise, read
`bore.reason`. Each criterion gives `expected`, `measured`, `method`, `result`
and `mesh_sha256`. Numeric comparisons give `delta` (measured minus expected).
An absolute difference equal to the supplied tolerance passes. Even small
mesh rounding errors can matter with zero tolerance.

Compare each digest with `bore.mesh_sha256` and the inspected
`mesh.sha256` or the SHA-256 of the decoded STL export. For SCAD, the source
has its own digest. Without a mesh download, the host cannot independently
recompute the intermediate mesh digest.

## Scope of the measurement

The checker looks for a single regular polygonal bore entering the top of
a straight, upright extrusion with a strictly convex outer profile. It
accounts for every triangle. Horizontal faces must lie in the end or floor
planes. Wall triangles must pair into vertical rectangles spanning each
wall's full height. Extra wall subdivisions can leave even a valid model
unverified.

The relay uses these recognition rules before applying caller tolerances.

- Each vertex radius must be within 0.001% of the mean radius. Each vertex
  must also lie within that distance of its expected position when rotating
  the leftmost vertex (lowest Y on ties) in equal angular steps about the fitted center.
- The fitted circle, including that 0.001% margin, must lie strictly inside
  the outer profile.
- The clear diameter must reach at least 98% of the nominal diameter.
  An ideal regular polygon needs at least 16 sides to qualify.

Looser caller tolerances cannot override these rules.

Two matching rims or a few clear section images alone cannot rule out a thin
obstruction. Opposing pockets with the same profile and a full separating
membrane fail a through requirement, even if the membrane is thinner than
the requested dimensional tolerances.

Treat unsupported or ambiguous geometry as `unverified`. This includes
multiple candidate bores, tapered walls and irregular openings. The checker
does not certify other features, printer accuracy, fit or printability.

The build and `relay.cad.bore_check.sample` exercise the same fixed
48-sided through hole. Its 6 mm nominal diameter passes, while a 6 mm
minimum clearance fails. If the local readiness check fails, a request
with `bore` returns `CAD_BORE_UNAVAILABLE` before inference. Requests
without the option remain available.

## Release check

Automated tests cover a centered 6 mm bore, a 2 mm X shift, a blind pocket,
an undersized hole, a thin internal obstruction and an ambiguous profile.
After CI and merge, verify the production commit, build, migrations and
health. Use the existing Claude MCP Production connection.

1. In `get_connection_status`, check `relay.cad.bore_check.ready`. Compare
   `relay.tool_requirements.cad_bore_checks` with the callable definitions
   of both CAD tools. If `bore` is missing, refresh Claude MCP Production in
   ChatGPT Plugins and check again before starting any paid request.
2. Inspect the [offset cube](M10-PREVIEWS.md#request-a-preview) with the
   centered target above. Expect X = 12 instead of 10 and a failed X check.
   Check a centered model and a blind pocket against the same through
   requirement. Expect a pass and a failed through check, respectively.
3. For an authorized generation, run the [centered cube](M8-CAD.md#create-a-part)
   with the through target and verify the returned files and measurements.
   Check for one inference attempt on generation and zero on inspection.
4. Recheck status. Record local results, deployed checks, native calls and
   verified file saves separately.
