# M19 visual assembly reports

Use `visualize_cad_assembly` to locate a clearance problem or illustrate
how parts move. It measures the supplied binary STLs, returns the numeric
results for **every pair**, and draws a selected pair on a PNG. Request
`animation: true` for a looping GIF as well. The relay runs no source,
calls no Claude model and retains no files or reports.

## Example

Attach three 20 mm cubes spanning [0,0,0] to [20,20,20] in the order
below as native `files`. Add each original file's `sha256` to its entry
in `parts` when known. Supply these remaining arguments.

```json
{
  "parts":[{"name":"stop"},{"name":"slider"},{"name":"guide"}],
  "units":"mm",
  "frame":"track",
  "transforms":[
    {"part":"stop","pivot":[0,0,0],"axis":[0,0,1],"angle_degrees":0,"position":[0,0,0]},
    {"part":"slider","pivot":[0,0,0],"axis":[0,0,1],"angle_degrees":0,"position":[100,0,0]},
    {"part":"guide","pivot":[0,0,0],"axis":[0,0,1],"angle_degrees":0,"position":[60,20.5,1]}
  ],
  "motion":{"part":"slider","kind":"translation","offset_mm":[-80,0,0]},
  "rules":[
    {"parts":["slider","stop"],"kind":"allow_touch","at":"end","reason":"The slider seats against the stop."},
    {"parts":["slider","guide"],"kind":"clearance","required_gap_mm":1}
  ],
  "animation":true,
  "view":"top",
  "output_name":"Guide"
}
```

Both endpoints clear the guide. The gap drops below 1 mm about 19.134 mm
into the 80 mm slide. The diagram identifies the still-separated slider
and guide, and the GIF pauses at the measured violation. The permitted
stop and the fixed pair still pass. Moving the guide to Y = 22 mm clears
the slide. Set `focus` to `["slider","stop"]` to inspect the stop.

## Choosing the view

- Use the [M17 assembly inputs](M17-ASSEMBLY.md) for a static arrangement
  or continuous rotation or translation of one part. Optional
  `surface_tolerance_mm` reserves twice that amount for ordinary pairs,
  following [M18](M18-PRINT.md). Specify the desired residual minimum
  using `required_gap_mm` globally or per pair. Print orientation, build
  volume, wall and angle checks remain in `check_cad_print`.
- The first failing pair in file order takes priority, then the first
  unverified pair, moving pair or remaining pair. Override with two
  distinct `focus` names in either order. The legend and witnesses
  follow file order. A is teal, B orange, and other parts gray. The
  full names and original digests are retained in the structured report.
  Long or unsupported labels use a letter key.
- Choose `isometric` (default), `top`, `front` or `right`. Views are
  orthographic. The latter three look from +Z, −Y and +X respectively.
  Shaded surfaces use depth testing. Ring markers and the connecting
  line are projected through surfaces so hidden points can be located.
  Change views if the two markers coincide in projection.
- `output_name` is an optional filename stem using letters, digits,
  spaces, underscores or hyphens. Start with a letter or digit and omit
  trailing spaces. The filename including its suffix must fit 255 UTF-8
  bytes. Without a stem the first mesh digest supplies a default.

## Reading the evidence

`status: checked` describes execution. Use `result` for overall clearance
and `visualization.result` for the selected pair. A clear focus can coexist
with a failing assembly. A zero measured gap may represent unresolved
contact. Only proven intersection or containment gets a collision label.
A containment witness can lie inside the enclosing part. No result gives
a penetration depth or simulates deformation.

The renderer uses the same rigid placements as the numeric checker.
`visualization.t` is the fraction of requested travel at the pictured
pose. The PNG shows signed rotation from the start or distance along a
slide. For a moving pair inspect `verified_until` and the violation time
to bound the onset. An observed violation need not be the exact first
contact or the minimum gap. A gray timeline segment gives no claim of
continuous clearance. Distances and coordinates in the picture are
rounded. Use the machine-readable measurements for calculations.

| Source | Meaning |
| --- | --- |
| `measurement` | A static pair or directly measured pose |
| `violation` | A violation found by the continuous checker |
| `unresolved` | An ambiguous observation, with uncertainty preserved |
| `endpoint` | A measurement accompanying a supporting plane proof. A stop uses its declared endpoint. For contact allowed throughout, prefer the tighter endpoint within a single traversal. |
| `start` | A separate measurement at the start of a clear sweep. The sweep's lower bound remains in the pair report. |

Without units, a frame, complete placements, a resolvable view or a usable
witness, `visualization.status` is `unverified` with a reason and no images.
Existing pair results remain available. A valid picture of an uncertain
contact still carries an unverified pair result.

## Returned files

The 1200 × 680 PNG includes the measured scene, legend, dimensions and
marker coordinates. `report.witness_px` uses the top left image edge as
the origin with Y increasing downwards. `mesh_sha256` identifies the
original STLs in order. The optional 704 × 464 GIF needs nonzero motion.
It uses a fixed camera for 25 evenly spaced poses plus the pictured
observation if between samples. Repeated turns retrace the same geometry,
so the animation shows the first revolution. `animation.frame_times` gives
the travel fractions and `marked_frame` the zero-based report frame. A
fixed pair's markers stay visible throughout. Frames may skip other events.
The continuous algorithm determines the verdict independently of sampling.

The [M17 size and computation limits](M17-ASSEMBLY.md) apply. Image
production has a separate 30-second budget. Cancellation, timeout or
exceeding the full 4.5 MB JSON-RPC budget fails the request without
returning partial files. For a smaller request, omit animation or use
simpler meshes. Match each manifest entry to exactly one embedded
resource by URI, filename and MIME type. Decode the blob, verify byte
count and SHA-256, then save the bytes as a new private file and link it.
Never overwrite inputs or forward files to Claude automatically.

## Release check

After automated CI and merge, verify the production revision, build,
migrations and health. Check `relay.cad.visualization.ready` and compare
`relay.tool_requirements.cad_visualization` with the callable tool.

Run the guide example, a permitted stop, an overtravel collision and
missing alignment on synthetic geometry. Verify file receipts, witness
locations, image decoding, the highlighted GIF frame and zero inference
attempts. Confirm connection status afterward. Keep native results
separate from local and browser tests.
