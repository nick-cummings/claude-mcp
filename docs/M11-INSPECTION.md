# M11 · Inspect an existing model

`inspect_cad` reads one authorized file in request memory and makes **zero
provider calls**. It returns measurements, a three-view PNG by default and
one filled PNG per requested section. The original stays untouched. Use
[`generate_cad`](M8-CAD.md) for a new design or revision.

## Choose the input

In ChatGPT, attach the saved binary STL and ask for a section. For example,
“Inspect this cube in millimeters. Show the views and a cut at Z = 10 mm.”
With the native path adapter, the arguments look like this when `savedPath`
and `savedDigest` come from a verified download.

```ts
const meshRequest = {
  files: [savedPath],
  expected_sha256: savedDigest,
  units: "mm",
  sections: [{ axis: "z", position: 10 }],
  output_name: "cube-check"
} as const
```

Use the [file representation your client exposes](M3-ATTACHMENTS.md#native-chatgpt-and-direct-mcp-callers).
Supply `expected_sha256` when known. A mismatch rejects the original bytes
before parsing or compilation. The default `format` is `binary_stl`.
Only a binary STL passing the [mesh checks](M8-CAD.md#worker-and-checks)
is accepted in this mode. Zero normals, nonzero facet attributes and ASCII
STL are rejected. The relay never executes input in this mode.

**Only with explicit permission to compile a self-contained UTF-8 .scad file**,
set `format: "openscad"`. The restricted OpenSCAD worker produces a temporary
mesh for the same checks. Ordinary file review never compiles attachments.
To see the floor of a blind pocket, request cuts above and below it.

```ts
const sectionRequest = {
  files: [authorizedScadPath],
  format: "openscad",
  units: "mm",
  preview: false,
  sections: [{ axis: "z", position: 1 }, { axis: "z", position: 6 }]
} as const
```

Set `preview: false` and omit `sections` for measurements alone. Add
[`bore`](M12-BORE.md) for a separate check of one vertical hole. Inspection
uses a Boolean preview switch. The [generation policies](M10-PREVIEWS.md)
apply only to `generate_cad`.

## Read the evidence

- Require `status: "inspected"`. Compare `input.sha256` with the original
  bytes. For binary STL, `mesh.sha256` is the same digest. For SCAD, it
  identifies the compiled mesh. Match every view and cut to that mesh digest.
- `geometry` reports bounds, extents, counts, area and signed volume in the
  original coordinates. Declaring `mm`, `cm` or `in` labels the coordinates
  without rescaling. Areas use squared units and volumes use cubed units.
  Omit `units` or use `unspecified` when unknown. Then
  `units.physical_dimensions` remains `unverified`.
- Each cut fixes one absolute coordinate strictly inside the model bounds.
  X cuts display Y right and Z up, Y cuts display X right and Z up, and Z
  cuts display X right and Y up. Parallel cuts share a scale. `sections`
  reports the plane, axes, closed loop count and material area in input order.
  A cut through a gap can be empty. For `CAD_SECTION_AMBIGUOUS`, choose a
  plane away from coincident faces or tangencies. Selected cuts cannot prove
  continuous clearance, feature dimensions or printability. Overlaps and
  self-intersections can make areas, fill and volumes unreliable. Fine
  details can disappear at image resolution.
- For the first example, match `cube-check-views.png` and
  `cube-check-section-1.png` to `artifacts` and their embedded `image/png`
  resources by filename and URI. Decode base64 and check each byte count
  and SHA-256 before saving new private copies. Link only confirmed saves.
  Without `output_name`, the stem uses `inspection-` and the first 12 input
  digest characters. Each filename must fit in 255 UTF-8 bytes.

## Limits and sharing

The relay bounds each input or intermediate binary mesh at 3,375,000 bytes
and SCAD input at 4,500,000 bytes. Generation and inspection share one CAD
slot per process. Local guards allow 30 seconds each for compilation, the
three-view preview and the entire set of sections. The complete encoded
response must fit Vercel's 4,500,000-byte limit. A failed request returns no
partial image set. For a large reply, request fewer cuts or skip the preview.

Only on explicit authorization, make a separate billed `ask_claude` call.
Supply selected verified PNGs in `files` and selected measurements, mesh
digest, units, cut positions and limitations in `context`. Never automatically
forward the original file or start a review.

## Release check

After merge, verify the deployed commit, build, migrations and health.
In Production, check `relay.cad.inspection.ready` and `openscad_ready`.
Compare `relay.tool_requirements.cad_inspection` to the callable schema.
Refresh Claude MCP Production in ChatGPT Plugins if discovery is stale.

1. Inspect the saved [M10 offset cube](M10-PREVIEWS.md#request-a-preview)
   with its STL digest. Check both hashes, the PNGs and the offset at Z = 10.
2. Compile an authorized synthetic 20 mm cube with a blind pocket and 5 mm
   floor. Z = 1 should show solid material and Z = 6 should show the opening.
3. Omit units and verify the physical dimensions remain unverified. Supply a
   wrong digest separately and expect `CAD_HASH_MISMATCH` with no images.
4. Check `execution.inference_attempts` is zero throughout and recheck status.
   Record local tests, deployed checks, native delivery and host saves separately.
