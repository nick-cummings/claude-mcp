# M4 independent reviews

Use `ask_claude` for both modes. Omitting `mode` selects `discussion` and preserves
the previous request and response fields. M5 adds [cache and cost information](M5-CONTEXT.md). Use it when sharing an opinion or
discussing earlier findings. Include only the history and files needed for
that turn. The relay keeps no conversation or review state.

## Request an independent review

```json
{
  "mode": "independent_review",
  "model": "claude-haiku-4-5-20251001",
  "max_output_tokens": 900,
  "requirements": [
    "All outer dimensions are 20 mm.",
    "A centered 6 mm diameter hole runs through the cube along Z."
  ],
  "messages": [{
    "role": "user",
    "content": "Assess this OpenSCAD source in millimeters. difference(){cube(20, center=true); cylinder(d=6, h=22, center=true);}"
  }]
}
```

Select an available model supporting [Claude structured outputs](https://platform.claude.com/docs/en/build-with-claude/structured-outputs).
For attachments, use the existing [file inputs](M3-ATTACHMENTS.md) and replace
the inline source with a neutral question. Avoid labels or filenames that
suggest a conclusion. The relay rejects a custom system prompt, conversation
history, blank questions and missing or blank criteria before downloading or
calling Claude. It cannot detect every hint in user-supplied material.
Supplying `requirements` in discussion mode is an input error.

## Read the result

Read `review.status` before using the findings. All three results retain
`text`, `model`, `stop_reason`, usage and applicable attachment receipts.

| Status | Interpretation |
| --- | --- |
| `valid` | `review.report` passed the structural and reference checks. Check each claim against the evidence. |
| `incomplete` | Generation stopped early, for example at a token or context limit. Even parseable text is withheld as a report. |
| `malformed` | Claude reported failed schema enforcement, or the completed answer failed JSON, schema, coverage or evidence checks. |

For either failure, inspect `review.reason` and the original visible text.
The relay returns no parsed report or downloadable file for failed reviews.
It never fills missing fields, repairs JSON, retries the review's Messages call
or switches models. Provider errors still use the usual tool error path.

A valid report contains five fields.

- `summary` gives the overall assessment.
- `requirements` lists each one-based input `id` exactly once, with a status
  of `satisfied`, `violated` or `unverified` and supporting `evidence`.
- `findings` links each `issue` to a violated requirement by its one-based
  `requirement_id`. It includes `severity` (low, medium, high or critical),
  `evidence` and `suggested_fix`. An empty list is allowed.
- `limitations` lists what the reviewer could not establish. It can be empty.
- [`evidence_requests`](M6-EVIDENCE.md) lists specific evidence needed for
  unverified requirements. It can be empty. The caller decides which requests
  to approve, fulfill or decline within the original permissions.

Each evidence item has a nonblank `detail`, a `kind` and an `attachment`.
The index is the one-based receipt position in this call, even for duplicate
filenames. Every verdict and finding requires at least one evidence item.

| Kind | Allowed attachment |
| --- | --- |
| `source` | Text or source receipt |
| `visual_observation` | Image receipt |
| `stl_summary` | Binary STL summary receipt, limited to unitless bounds and triangle count |
| `prompt` | `null` for material in the question or caller context |
| `missing` | `null` for missing material on an unverified requirement only |

For continuity, keep the separate [M13 handoff](M13-HANDOFF.md) with its
stable IDs and artifact digests. Use distinct criteria to get a handoff.
Leave earlier findings and conclusions out of fresh blind reviews.

To download a valid JSON review, add
`"output_file": {"file_name":"review.json","mime_type":"application/json"}`.
The [M3.1 delivery steps](M3-ATTACHMENTS.md#chatgpt-downloads-m31) apply to
the exact visible JSON. The existing MCP response size limit includes the
parsed report and any requested file.

## Acceptance

The automated suite uses synthetic provider replies, including missing
evidence and invalid references. It tests the contract independently of
Claude's judgment. For production, check the deployed SHA and relay version
and refresh the ChatGPT plugin if the callable schema lacks `mode` or
`requirements`. Use two separate calls with the same neutral question,
requirements, model and output budget. Give each a file named `part.scad`.
Center one bore and shift the other by 2 mm along X. Keep the answer key
outside both prompts. Check byte receipts, verdicts, evidence, severity,
suggested fix and limitations. Record usage and distinguish native behavior
from the automated tests. Do not rerun a failed inference automatically.
