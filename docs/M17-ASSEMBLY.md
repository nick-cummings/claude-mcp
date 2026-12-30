# M17 · Assembly clearance and intentional contact

Starting in 0.17.0, `check_cad_assembly` checks every unordered pair of
two or more binary STL parts. Supply a static assembly or a single signed
rotation or straight slide. Pairs involving the moving part are checked
throughout its travel. The other pairs are checked at their fixed poses.
The relay reads each input once, stores nothing and makes no Claude call.

## Place the parts

Use [authorized file inputs](M3-ATTACHMENTS.md#native-chatgpt-and-direct-mcp-callers)
with a distinct part name for each file, in order. Pin each known SHA-256.
A stale pin rejects the request. Declare the common `frame` and `units: "mm"`.
Supply a [starting transform](M15-CLEARANCE.md#place-the-parts) for every part.
Transforms refer to names and may appear in any order. Omit `motion` for a
static check. Otherwise use the [M16 motion convention](M16-MOTION.md#define-the-motion).

## Set the rules

The default `required_gap_mm` applies to every pair without an override.
Omitting it or specifying zero asks for positive separation. Clearance
checks require a numerical margin above the requested minimum. A measured
gap at the numerical boundary can remain unverified.

Each rule replaces the default for exactly one unordered pair.

| Rule | Meaning |
| --- | --- |
| `clearance` | Supply `required_gap_mm` for this pair. |
| `allow_touch` | Give a `reason` and specify `at`. This pair needs positive separation outside the permitted scope and nonpenetration inside it. |

Use `start` for a departing stop, `end` for an arriving stop and `throughout`
for a bearing or static pair. An endpoint rule must involve the moving part.
A permission applies to the named pair of solids, including every surface
of both files. It does not require contact to occur. If different features
need different policies, provide them as separate components. Unknown names,
self-pairs, repeated pairs even in reverse order, and conflicting rules are
rejected. Missing placements leave only affected pairs unverified.

## Example with three cubes

Use three copies of the [20 mm cube](M15-CLEARANCE.md#try-two-cubes).
The native adapter takes local paths. Each digest corresponds to the
bytes at the matching path.

```ts
const pose = (part: string, position: number[]) => ({
  part, position, pivot: [0, 0, 0], axis: [0, 0, 1], angle_degrees: 0
})
const request = {
  files: [stopPath, sliderPath, guidePath],
  parts: [
    { name: "stop", sha256: stopHash },
    { name: "slider", sha256: sliderHash },
    { name: "guide", sha256: guideHash }
  ],
  frame: "track", units: "mm",
  transforms: [
    pose("stop", [0, 0, 0]), pose("slider", [100, 0, 0]),
    pose("guide", [60, 22, 1])
  ],
  motion: { part: "slider", kind: "translation", offset_mm: [-80, 0, 0] },
  rules: [
    { parts: ["slider", "stop"], kind: "allow_touch", at: "end",
      reason: "The left face seats against the end stop." },
    { parts: ["slider", "guide"], kind: "clearance", required_gap_mm: 1 }
  ]
}
```

The slider reaches X = 20 mm at the end. The guide maintains at least
2 mm of clearance. All three pairs pass. Move the guide to Y = 20.5 mm
and its gap from the slider drops to 0.5 mm during the slide. The assembly
fails even though the stop remains valid. The slider and guide first reach
a 1 mm separation after 20 − √(1 − 0.5²) mm of travel.

## Read the report

Require `status: "checked"`. Match all part receipts, transforms, the motion
and the rule on each row. `pairs` lists each pair once in file order.
Witness points `a` and `b` follow that order. The `summary` counts passes,
failures and unverified pairs. Any failure determines the overall result.
Otherwise any unverified pair prevents a pass.

- Static pairs report the [M15 measurement](M15-CLEARANCE.md#read-the-measurements).
- Swept pairs report the [M16 coverage and violation](M16-MOTION.md#read-the-result).
  A fraction `t` refers to the requested travel. A certified prefix and a
  violation bracket the transition. The witness may occur after first contact.
- A `nonpenetrating` row has an independent `support` certificate, a zero
  lower bound and `endpoints` with the direct measurements. A raw endpoint
  may say `contact_or_overlap` because the distance check alone cannot
  distinguish the two. The plane establishes nonpenetration across the
  full interval. `relative_to` identifies the fixed part in file order.
  `direction` is the sign of the axis pointing toward the other part.
- Missing alignment, inconclusive geometry or expired time can leave pairs
  unverified. The shared 30-second computation budget preserves earlier
  results and marks unfinished pairs. A caller cancellation stops the request.
  Input errors or an oversized report fail the tool instead of omitting pairs.

## How allowed contact is checked

A coordinate plane must keep the entire solids on opposite sides and
strictly apart outside the allowed time. The checker compares the input
binary coordinates as exact integers in common units for these support
bounds. It never rounds a small overlap to an allowed touch. A translation
has affine projected displacement, so both endpoint bounds cover the path.

For axis-aligned hinges, quarter turns permute coordinates and signs.
Within each quadrant a lower bound on signed distance has the form
`d + a cos(t) + b sin(t)` in local radians. The minimum lies at an endpoint
or, when both coefficients are negative, at `d − hypot(a,b)`. This catches
interior excursions even when both endpoints are flush or clear. An aligned
arrival can be checked in reverse. A partial quadrant can be bounded by a
larger one. These are sufficient conditions and may be inconclusive for
oblique or interlocking geometry.

Without a certificate the normal clearance or sweep check still runs.
A measured crossing or containment fails. An unresolved encounter cannot
pass. With an explicit touch rule, refinement of a known unresolved
contact can stop within the 0.001 mm localization target. It stays unverified
unless a violation has already been found.

The inputs must be closed, properly oriented, non-self-intersecting solids.
Each file must pass the [mesh checks](M8-CAD.md#worker-and-checks) and fit
3,375,000 bytes. The batch limit is 50 MiB and the whole MCP response must
fit 4.5 MB. Pair count grows as n(n−1)/2. The tool cannot infer alignment,
simulate flexible detents, certify print fit or solve coupled motion.

## Release check

After CI and merge, verify the production commit, build, migrations and
health. Compare `relay.tool_requirements.cad_assembly` with the callable
tool and check `relay.cad.assembly.ready`. Refresh Claude MCP Production
in ChatGPT Plugins if needed.

Run the three-cube example, its tight-guide variant and a missing-transform
case. Also verify that moving past the stop cannot pass. Check receipts,
all pair outcomes, witnesses, zero inference attempts, and connection
status afterward. Report native results separately from automated checks.
