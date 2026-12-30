# M10 · Preview a generated CAD model

Use `generate_cad` for an explicitly requested design or revision. The relay
draws one PNG from the exact binary STL buffer that passed validation. This
adds no Claude request, OpenSCAD compilation or external rendering service.
The relay retains no files. The option also works when you skip STL delivery.

## Check discovery before billing

Use `get_connection_status` on Claude MCP Production. Check the connection,
`relay.cad.ready` and `relay.cad.preview.ready`. Compare
`relay.tool_requirements.cad_preview` with the schema the client can actually
call. It should have a `generate_cad` tool with a `preview` argument accepting
`required` and `best_effort`. A chat may cache older tools even when the
server is ready. If the requested option is missing, stop before inference,
refresh Claude MCP Production in ChatGPT Plugins and check the callable
schema again.

Starting in 0.10.0, `relay.cad.preview.cube_check` reports the input mesh
digest, PNG digest and PNG byte count for a fixed local fixture. It exercises
the deployed renderer without sending anything to Claude. If that check
fails, `required` blocks inference and `best_effort` allows generation with
an explicit omission. Requests without a preview use the existing CAD path.

## Request a preview

Use an available model from `list_claude_models` and a fresh filename stem.
For example, this request places the bore 2 mm right of center in the top view.

```json
{
  "mode": "create",
  "model": "claude-haiku-5-5",
  "description": "Make a parametric cube with a vertical through-hole.",
  "requirements": [
    "20 mm cube with its minimum corner at the origin",
    "6 mm diameter bore parallel to Z at X = 12 mm and Y = 10 mm",
    "Extend the cutter beyond both faces and use 48 segments"
  ],
  "expected_bounds_mm": {
    "min": [0, 0, 0],
    "max": [20, 20, 20],
    "tolerance_mm": 0.001
  },
  "output_name": "cube-offset",
  "exports": ["stl"],
  "preview": "required"
}
```

| `preview` | Successful delivery |
| --- | --- |
| Omitted | Existing behavior. Editable SCAD and any requested STL. |
| `"required"` | SCAD, any requested STL and PNG together. If any required file fails, no files are returned. |
| `"best_effort"` | Same files when possible. If only the preview fails or makes the reply too large, keep SCAD and any requested STL and report the omission. |

Set `exports` to `[]` for SCAD plus the requested preview without a mesh
download. Keep PNG out of `exports`. The same options apply when
[revising an existing design](M8-CAD.md#revise-an-existing-part).

## Inspect and verify the result

Require `status: "validated"`. When `preview.status` is `included`, the final
artifact is `cube-offset.png` for this example. The preview receipt reports
`policy`, `mesh_sha256`, `width_px`, `height_px` and `views`. The 1200 × 460
sheet fits each view independently. Top has +X right and +Y up, front has
+X right and +Z up, and isometric looks from +X, −Y, +Z. Units assume millimeters.
Pixel distances across views may differ. The 1200 × 460 image can hide
subpixel features. The renderer fails if any panel contains no visible
geometry. Check hidden features and dimensions independently.

The status check also draws a fixed public cube fixture without inference.
Its mesh and PNG digests in `relay.cad.preview.cube_check` let the operator
compare the live renderer with the build. This is separate from a native
generation and download test. Only successful readiness receipts are cached.

1. Match each artifact to exactly one embedded resource by URI, filename
   and MIME type. Use unchanged UTF-8 for SCAD. Decode the STL and
   `image/png` blobs from base64. Verify each file's byte count and SHA-256
   against its own entry in `artifacts`.
2. Compare `preview.mesh_sha256` with the digest of the decoded STL when
   included. With no STL download, this field identifies the intermediate
   mesh and the host cannot independently recompute its digest.
3. Verify the PNG decodes at the reported dimensions. Follow the
   [delivery steps](M8-CAD.md#delivery-and-acceptance) for private copies and
   links. Report failed checks. Never link a resource URI or execute source.

## Omission and failure

A `best_effort` omission sets `preview.status` to `omitted` with a `reason`.
Report it alongside the verified CAD downloads.

| Reason | Meaning |
| --- | --- |
| `CAD_PREVIEW_FAILED` | The preview renderer could not produce the image. |
| `CAD_PREVIEW_TIMEOUT` | The preview exceeded its local 30-second cooperative execution guard. |
| `CAD_OUTPUT_TOO_LARGE` | The image would push the complete encoded response above 4,500,000 bytes. JSON, metadata, base64 and batch partners count. |

The [existing CAD checks](M8-CAD.md#worker-and-checks), overall deadline
and cancellation still apply. A failure of a required artifact, including
a reply that remains too large without the PNG, prevents file delivery.
Check `execution.phase_ms.preview` for time spent on the preview stage and
the [execution receipt](M9-RELIABILITY.md#reading-a-receipt) for possible
charges. Never retry a paid request automatically.

## Release check

Use automated tests for centered and shifted holes, omission paths and
failures. After merge, verify the deployed commit, build, migrations, health
and native discovery. Run the small example once using the Production
connection. Confirm one inference attempt, usage and completion, verify all
three resources and inspect the visible offset. Independently check both
bore rims against the requested position and radius in the STL. Recheck
readiness afterward. Record dated local tests, deployed checks, native
delivery and confirmed host saves separately.
