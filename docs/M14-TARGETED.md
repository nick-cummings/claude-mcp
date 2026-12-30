# M14 · Verify a targeted CAD revision

A 20 mm cube has a 6 mm through-hole at (12, 10) mm. Move it to (10, 10)
and keep the diameter and outer dimensions. A candidate with a centered
5 mm hole fixes one problem and creates another. Starting in 0.14.0,
`generate_cad` can check both outcomes in a single revision request.

Here is the original `cube.scad` for this example.

```openscad
// Millimeters
difference() {
  cube([20, 20, 20]);
  translate([12, 10, -1]) cylinder(d=6, h=22, $fn=48);
}
```

## Select the change

Use `targeted_revision` only when the user requests the revision and
authorizes rendering the original. Keep the original and the
[review handoff](M13-HANDOFF.md) together. Choose one or more unresolved
findings from `handoff.findings`. Each must have `source` evidence citing
the current SCAD digest. A citation to a screenshot, a mesh summary or an
older version alone is insufficient. Check the evidence yourself. A handoff
can be edited by its owner.

This example uses the native path adapter, the original file's independently
verified SHA-256 and the finding selected for the offset. Direct MCP clients
use [authorized file references](M3-ATTACHMENTS.md#native-chatgpt-and-direct-mcp-callers).

```ts
const revision = {
  mode: "revise",
  model: "claude-haiku-5-5",
  files: [originalScadPath],
  source: { attachment: 1, sha256: originalSha256 },
  description: "Move the bore to the center. Keep all other features.",
  requirements: [
    "20 mm cube with its minimum corner at the origin",
    "6 mm through-hole along Z at (10, 10) mm, with 48 segments"
  ],
  expected_bounds_mm: { min: [0, 0, 0], max: [20, 20, 20], tolerance_mm: 0.001 },
  bore: {
    axis: "z", center: [10, 10], diameter: 6, through: true,
    tolerance: { center: 0.01, diameter: 0.01 }
  },
  targeted_revision: {
    handoff_json: JSON.stringify(previousReview.handoff),
    finding_ids: [offsetFinding.id],
    protected_dimensions: ["bounds", "center_y", "diameter", "through"]
  },
  output_name: "cube-recentered",
  exports: ["stl"]
} as const
```

Select at least one protected dimension. List each ID and dimension once. Use
`bounds` with `expected_bounds_mm` to check all six extremes. The
[vertical bore check](M12-BORE.md) supplies `center_x`, `center_y`,
`diameter` and `through`. Add `depth` for a blind bore or `min_clear_diameter`
when the request includes that minimum. Protection uses the supplied
targets and tolerances. Two different measured values can both pass.

Before inference, the relay checks the selection, source pin and handoff
links. The [isolated worker](M8-CAD.md#worker-and-checks) renders and
validates the original. An invalid source stops the request. Other attachments
remain references. Claude receives the requested design, supplied attachments
and each selected issue with its ID and prior status. The rest of the
handoff stays out of the design prompt.
The relay generates at most once and applies the same checks to the candidate.

## Read the comparison

Match `comparison.base.source_sha256` to the original and
`comparison.candidate.source_sha256` to the returned SCAD. Each version has
its own `mesh_sha256`. Verify the candidate mesh against the decoded STL
when requested. Follow the [delivery checks](M8-CAD.md#delivery-and-acceptance)
and save new files under distinct names.

Read `comparison.criteria` for every applicable dimension, including those
outside the protected list. Check `before`, `after`, `protected` and `change`.

| Results before and after | Change | Example |
| --- | --- | --- |
| Fail then pass | `improved` | X moves from 12 to 10 mm |
| Pass then fail | `regressed` | Diameter drops from 6 to 5 mm |
| Both pass | `preserved` | The cube stays inside the specified bounds tolerance |
| Both fail | `still_failing` | X moves from 12 to 11 mm |
| Either measurement unknown | `unverified` | The checker cannot identify a unique bore |

Check `comparison.regressions`, `still_failing` and `unverified` even when
`status` is `validated`. Failed or uncertain bore checks preserve valid files.
A candidate outside explicit bounds returns `CAD_BOUNDS_MISMATCH` with the
comparison and no files.

`comparison.finding_ids` records the requested issues. Measurements alone
cannot settle a review opinion or prove that every other feature survived.
The relay reports `finding_review: "not_performed"` inside the comparison.
`comparison.approval` remains `not_granted`. The caller decides whether to
adopt the candidate. There is no automatic retry, repair or second reviewer.
For a separately requested [independent review](M4-REVIEWS.md), send only
the candidate, neutral requirements and question, without prior findings.
This is a separate billed call.

## Release check

1. After CI and merge, verify the production commit, build, migrations,
   health, credentials and CAD worker. Compare
   `relay.tool_requirements.targeted_revision` with the actual callable
   `generate_cad` schema. If stale, refresh Claude MCP Production in ChatGPT
   Plugins and recheck before billing.
2. Use the offset cube and its handoff. A stale source pin must stop the
   request with zero inference attempts. Submit the authorized revision
   with the correct pin. Expect one attempt. Verify the original stayed
   intact, X improved, and the protected dimensions passed on both meshes.
   Exercise the 5 mm regression with a synthetic provider in automated tests.
3. Verify file bytes and hashes, check usage and recheck connection status.
   Record automated, deployed and native results separately.
