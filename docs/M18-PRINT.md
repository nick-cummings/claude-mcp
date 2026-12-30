# M18 print profiles and assembly tolerances

`check_cad_print` checks binary STLs against one caller-supplied printer
and material profile. It runs geometry calculations in request memory.
It makes no Claude call, executes no source and stores no profile or file.

## Example

Attach two 20 mm cubes in the order shown. Use real native file inputs in
`files` and add a `sha256` to each part when the digest is known. The
remaining arguments below use illustrative settings.

```json
{
  "parts": [{"name":"stop"},{"name":"slider"}],
  "units":"mm",
  "profile":{
    "printer":"Synthetic 30 mm",
    "material":"Test",
    "build_volume_mm":[30,30,30],
    "surface_tolerance_mm":0.1,
    "min_gap_mm":1.9,
    "min_bed_contact_mm2":300,
    "max_overhang_degrees":45,
    "min_wall_mm":1
  },
  "wall_probes":[
    {"part":"stop","axis":"z","at_mm":[5,7]},
    {"part":"slider","axis":"z","at_mm":[5,7]}
  ],
  "frame":"track",
  "transforms":[
    {"part":"stop","pivot":[0,0,0],"axis":[0,0,1],"angle_degrees":0,"position":[0,0,0]},
    {"part":"slider","pivot":[0,0,0],"axis":[0,0,1],"angle_degrees":0,"position":[22,0,0]}
  ]
}
```

Each cube fits individually. Both have 400 mm² of bed contact and 20 mm
of material on the requested line. The 2 mm gap leaves 1.8 mm after both
allowances, below the required 1.9 mm. Set `surface_tolerance_mm` to zero
to check nominal geometry. The same pair then passes.

For a single part, omit the frame, placement, motion, pair rules and
assembly gap request. Each mesh must be a properly oriented, closed solid
without self-intersections. The relay applies the [mesh validation
checks](M8-CAD.md#worker-and-checks) but cannot certify these assumptions.
Declare `units` only when the coordinates are in millimeters.

## How to choose and read the limits

Supply `printer` and `material` labels, usable `build_volume_mm` in XYZ
order and a nonnegative `surface_tolerance_mm` (t). Obtain the limits
from your process or calibration. The labels never select presets.
The other limits are optional. A result of `not_requested` means no
threshold was evaluated for that check.

| Check | What is measured |
| --- | --- |
| Build volume | Compare each original extent plus 2t with its usable dimension. The part may translate onto the bed. The tool does not rotate it or pack several parts together. |
| `min_bed_contact_mm2` | Sum the areas of downward horizontal triangles at the mesh's minimum Z. Nearby horizontal facets are reported separately. |
| `max_overhang_degrees` | For downward faces above the bed, 0° is vertical and 90° is a flat underside. The report includes the steepest angle, a face centroid and the total area above the limit. |
| `min_wall_mm` | Along each requested line, compare the shortest continuous material interval with the minimum plus 2t. The witness gives its two endpoints. |
| `min_gap_mm` | For ordinary pairs, take the larger of this minimum and the design gap, then add 2t before the static or continuous check. |

Print coordinates always come from the original Z-up STL. For `wall_probes`
supply a part name, `axis` and the other two coordinates in XYZ order.
For example a Y probe uses [X,Z]. Choose lines normal to the walls of
interest. Oblique chords can overstate thickness. No line proves a global
minimum. The checker orders oriented triangle crossings and counts an
interior coplanar diagonal once. Misses, grazing lines, ambiguous crossings
or a missing probe for a part with a wall minimum remain unverified.

A near-bed band of 2⁻²³ times the largest of absolute Z coordinates and Z
span flags possible STL rounding. A bed result that depends on those
facets stays unverified. The angle check treats these facets as ambiguous
when they could fail the limit. Within 10⁻¹⁰ degrees of a limit it also
withholds uncertain conclusions, resolving exact 45° equality from the
face normal. A 90° limit admits every downward face. These are geometric
screens. They do not simulate bridging, supports, adhesion, slicing,
shrinkage, deformation or printer calibration.

## Assemblies and missing evidence

Use [M17 placements, motion and pair rules](M17-ASSEMBLY.md). A pair's
`clearance` rule replaces the default design gap. The profile floor still
applies. Threshold sums round upward when necessary. Ordinary pairs need
positive separation even when both minima are zero. A missing frame or
transform leaves the affected pairs unverified. Missing units leave all
profile comparisons unverified.

For `allow_touch`, verify nominal nonpenetration under the declared scope.
This rule overrides ordinary gap minima. A nominal pass with positive t
still needs enough separation to cover both allowances. Otherwise it
becomes unverified. Nominal violations stand. The report separates
nominal motion coverage from any coverage established under tolerance.

Inspect `print_checks` by part and `pairs` by file order. A residual gap
subtracts 2t from a static measurement, a conservative bound or a violation
witness as indicated by `residual_basis`. A negative residual alone cannot
prove penetration. The first observed violation during motion need not be
the smallest gap on the path. Any failure takes precedence over unknowns.
A pass applies only to the requested checks and supplied geometry.

The shared 30-second computation budget covers print checks and pairs.
Unfinished work remains unverified and prior failures survive. Cancellation
stops the request. Each mesh must fit 3,375,000 bytes, the batch 50 MiB and
the complete MCP response 4.5 MB. Oversized responses fail without silently
dropping evidence. Invalid names, conflicting rules, unsupported units and
invalid limits are input errors. Probes require `min_wall_mm`.

## Release check

After CI, merge and production deployment, verify the commit, build checks,
migrations and health. Compare the callable tool with
`relay.tool_requirements.cad_print` and check `relay.cad.print.ready`.
Refresh Claude MCP Production in ChatGPT Plugins if needed.

Run the two cube cases above. Omit units to check uncertainty. Then use
a 10 mm cube with a 20 × 10 × 1 mm cap extending 10 mm to one side.
Check for a 100 mm² flat underside, a 1 mm Z chord through the extension,
and a build failure at a 19 mm X limit. Verify the file receipts, measured
values, zero inference attempts and connection status. Report native and
automated results separately.
