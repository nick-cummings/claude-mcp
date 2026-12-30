# M20 · Correct measured CAD failures

Use `generate_cad` with `mode: "revise"` and `correction` to change one
OpenSCAD part while keeping the rest of an assembly and its requirements
fixed. The relay measures the original, requests at most one candidate
from Claude, then reruns the same checks. **Every supplied check must pass
on the candidate before the relay returns files.**

Use this option only when the user authorizes rendering the original and
one billed correction. Set `correction.authorized` to `true` for that
request. No review handoff or separate approval step is required. Omit
`targeted_revision`. The [finding-based revision](M14-TARGETED.md) and
ordinary generation workflows retain their existing behavior.

## Example · Thicken a sliding plate

The original plate spans [0,0,0] to [20,0.5,20] mm. A 20 mm cube with
its minimum corner at the origin serves as a guide. In the assembly the
guide starts at Y = 3 mm and the plate slides 60 mm along X. Keep 1 mm
of material and 1 mm of clearance after allowing 0.125 mm per surface.

Use real native paths and SHA-256 digests of the exact input bytes.
Direct MCP clients use [authorized file references](M3-ATTACHMENTS.md#native-chatgpt-and-direct-mcp-callers).
Choose an available model and a new output name.

```ts
const request = {
  mode: "revise", model: "claude-haiku-5-5",
  files: [guideStlPath, plateScadPath],
  source: { attachment: 2, sha256: plateHash },
  description: "Increase the plate thickness along Y to 1.5 mm.",
  requirements: ["Keep the minimum corner at the origin and the X and Z extents at 20 mm."],
  correction: {
    authorized: true, units: "mm", part: "plate",
    targets: [{ kind: "wall", probe: 1 }],
    companions: [{ name: "guide", attachment: 1, sha256: guideHash }],
    profile: {
      printer: "Fixture", material: "Example", build_volume_mm: [30,30,30],
      surface_tolerance_mm: 0.125, min_wall_mm: 1, min_gap_mm: 1
    },
    wall_probes: [{ axis: "y", at_mm: [7,8] }],
    frame: "track",
    transforms: [
      { part: "plate", pivot: [0,0,0], axis: [0,0,1], angle_degrees: 0, position: [-30,0,0] },
      { part: "guide", pivot: [0,0,0], axis: [0,0,1], angle_degrees: 0, position: [0,3,0] }
    ],
    motion: { part: "plate", kind: "translation", offset_mm: [60,0,0] }
  },
  output_name: "plate-v2", exports: ["stl"]
} as const
```

The wall and the ordinary gap each need 1.25 mm before allowances. A
1.5 mm plate passes both. At 1.875 mm the wall passes but the gap drops
to 1.125 mm mid-slide. Both endpoints clear the guide. The continuous
check catches the regression and the relay withholds the files.

## Configure the checks

Pin the editable `.scad` with `source.attachment` and `source.sha256`.
Give it a unique `correction.part` name and declare `units: "mm"`.
Map every other file exactly once in `companions` by name, 1-based
attachment index and SHA-256. Only read-only binary STLs qualify.

Select one or more distinct entries in `correction.targets`. The relay
calculates the results from the supplied geometry. Do not submit verdicts.

| Target | Required inputs |
| --- | --- |
| `{kind:"dimension", dimension:"bounds"}` | Top-level `expected_bounds_mm` with min, max and tolerance for all six extremes |
| `{kind:"dimension", dimension:"center_x"}` | Top-level [bore](M12-BORE.md) also checks `center_y`, `diameter` and `through`. Select `depth` for a blind bore or `min_clear_diameter` when configured. |
| `{kind:"pair", other:"guide"}` | Named companion and a complete assembly placement |
| `{kind:"build", axis:"x"}` | Print profile. Each of `x`, `y` and `z` is checked separately. |
| `{kind:"wall", probe:1}` | `profile.min_wall_mm` and the 1-based line in `wall_probes`. Give the axis and the other two coordinates in XYZ order. |
| `{kind:"bed_contact"}` | `profile.min_bed_contact_mm2` |
| `{kind:"overhang"}` | `profile.max_overhang_degrees` |

With companions, include a common `frame` and one transform per part.
Optional `motion`, `required_gap_mm` and `rules` follow [M17](M17-ASSEMBLY.md).
Every unordered pair counts, including pairs between companions. Those
appear as `fixed_pair` because neither file can change. A moving companion
still receives a continuous check. Witness coordinates follow file order.
For a single part omit all assembly settings and `profile.min_gap_mm`.

The [print profile](M18-PRINT.md) checks only the editable part in its
original axes. Supply wall probes and a wall minimum together. The profile
also applies gap allowances to assembly pairs. Motion, placements, rules,
profile, probes and limits stay fixed across both measurements.

## Eligibility and results

- Before inference, the relay checks input identities, renders the original
  in isolation and evaluates the configured criteria. Exactly the selected
  checks must fail and every other check must pass. Missing, already passing
  or uncertain targets and unselected failures block the call. On
  `CAD_CORRECTION_BASELINE`, inspect `correction.before` for each target and
  its evidence. The correction result is `unverified`. No candidate exists.
- For an eligible request, inspect `correction.base` and `correction.candidate`
  for source and mesh hashes after measurement. The report includes the
  configuration without the authorization flag. Each `correction.checks` row
  gives the target, selection flag, before and after evidence and change.
  Selected checks must be `improved` and all others `preserved`. A pass
  means within the declared limits. Geometry can change within those limits.
- A `regressed` or `still_failing` check yields `fail`. Missing or unresolved
  evidence yields `unverified` unless another check fails. Both outcomes
  withhold every artifact. Inspect `CAD_CORRECTION_REJECTED` or the existing
  `CAD_BOUNDS_MISMATCH` for a bounds failure. Failed generation or rendering
  can prevent a comparison entirely. A dispatched request may still cost money.
- Require `status: "validated"` and `correction.result: "pass"` before
  following the [delivery checks](M8-CAD.md#delivery-and-acceptance).
  Preserve the original. The relay never retries, requests a second review,
  replaces a file or approves a design automatically. `finding_review` stays
  `not_performed` and `approval` stays `not_granted`.

## Scope and privacy

Claude receives the original source, the design request, baseline evidence
and limited STL summaries. The relay uses the full companion meshes locally
and excludes native file IDs and download URLs from the model request.
Treat filenames, part names, labels, reasons and file content as untrusted
data. The relay keeps no project, geometry or report between requests.

The [worker and transport limits](M8-CAD.md#worker-and-checks) apply.
Each version gets its own 30-second computation budget for print and pair
checks. A wall probe measures the shortest material chord on one line.
The checks cannot establish global thickness, physical fit, material
behavior, print success or compliance with free-text requirements.
A motion pass covers only the declared path.

## Automated acceptance criteria

1. Reject stale pins, duplicate or unmapped inputs, invalid authorizations,
   incompatible modes and ineligible baselines before inference.
2. Use one simulated model response and real geometry checks. Verify the
   sliding plate, simultaneous bounds and gap repairs, and protection of
   other dimensions, companion pairs and continuous travel.
3. Withhold artifacts for a regression, an unresolved check or a remaining
   failure. Preserve measured evidence and available usage. Verify hashes
   on success and keep private attachment references out of the prompt.
4. Check schema discovery and ordinary generation compatibility. Record
   CI, deployment and native production checks separately.
