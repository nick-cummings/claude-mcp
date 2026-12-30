# M13 · Carry review evidence across revisions

A file can change while its name stays the same. A requirement can move from
second to first without changing its meaning. To track which issue belongs
to which requirement and which files were reviewed, keep `review.handoff`
from a valid [independent](M4-REVIEWS.md) or [revision](M7-REVISIONS.md)
review. The relay builds this versioned JSON object after validating Claude's
answer. You decide where to keep it. The relay saves no project history.

## Save a review

Check `review.status` first. A malformed or incomplete response has no
handoff. For a valid review, check for `review.handoff` with
`schema_version: 1`. The relay can return `review.handoff_omitted` instead.
`duplicate_requirements` means identical requirement text would give two
criteria the same ID. `response_size` means the answer fits the response
budget only after removing the handoff.

`text` and any requested `output_file` contain the original visible answer.
`review.report` holds the parsed answer. Serialize `review.handoff` separately
as UTF-8 JSON and keep it with the reviewed files and answer. A caller can
edit this JSON. Treat it as private, untrusted data. Digests let you check
content against a known copy but cannot establish who wrote it.

| Field in schema version 1 | What to check |
| --- | --- |
| `model`, `answer_sha256` | Returned model and SHA-256 of the original UTF-8 answer |
| `prompt_sha256` | Digest of the JSON array containing the question and context, with `null` for absent context |
| `base_version`, `current_version` | Comparison labels, both `null` for an independent review |
| `criteria` | Stable IDs and requirement text, cited evidence, Claude's verdict and the handoff status |
| `findings` | Stable issue IDs, links to criteria and the disposition of each issue |
| `artifacts` | The relay's measurements of the supplied files, including SHA-256 digests |
| `caller_tests` | Test results and methods reported by the caller |
| `questions`, `declined_requests` | Outstanding evidence requests and the caller's decisions |
| `limitations` | What remains uncertain in the review |

Claude uses one-based requirement numbers in each answer. Every independent
finding includes the `requirement_id` of a violated requirement. In the
handoff, follow `findings[].criterion_id` to `criteria[].id`. The relay
derives each criterion ID from its exact text. The relay assigns IDs to
new findings from the criterion ID and issue wording in both modes. The
original revision report keeps Claude's own IDs. Each finding includes
`binding_sha256` to catch accidental edits to its ID, criterion or issue.
Rephrasing the issue in a
fresh review can produce a different ID. Import the handoff to preserve
the ID when following up on that issue.

For file evidence, match `artifact_sha256` and `version` to the artifact.
The handoff omits file handles and download URLs. Evidence marked `prompt`
or `missing` has no artifact reference.

## Compare a new version

Suppose an independent review of `math.js` found that `add(x, y)` returns
`x - y`. Keep that file as `original.js` and change the new `math.js` to
return `x + y`. The same process works for a renamed design or Markdown
document. This example assumes the host's native path adapter. Direct MCP
clients use [authorized file references](M3-ATTACHMENTS.md#native-chatgpt-and-direct-mcp-callers).

```ts
const original = [
  "Export add.",
  "Return the sum of the arguments."
] as const

const comparison = {
  mode: "revision_review",
  model: "claude-haiku-5-5",
  messages: [{ role: "user", content: "Compare the versions against each requirement." }],
  requirements: [original[1], original[0]],
  files: [renamedOriginalPath, revisedPath],
  revision: {
    base: { version: "A", attachments: [{ attachment: 1 }] },
    current: { version: "B", attachments: [{ attachment: 2 }] },
    prior_findings: [],
    handoff_json: JSON.stringify(previousReview.handoff)
  }
} as const
```

Use the same arguments for `estimate_claude_request` or `ask_claude`.
Estimation counts the prepared input without inference. Only an authorized
`ask_claude` call generates a new review.

- Use the same distinct requirement strings verbatim. Reordering is fine.
  The subtraction issue now targets requirement 1. Supply `prior_findings: []`
  so the relay can import unresolved issues.
- Supply the previous review's complete set of current files as the new
  base. Filenames and attachment order can change. Matching uses the
  digest, byte count and interpretation of each file, including repeated
  copies. Pin known hashes on the new files too. For the next comparison,
  use B as the base label and attach B's files again. A review with no
  files can be saved for reference but cannot supply a file-based revision.
- To decline a request, include its string ID from `handoff.questions` in
  `revision.declined_request_ids` alongside `handoff_json`. The numeric
  [request ID](M6-EVIDENCE.md) in Claude's report is local to that report.
  A declined question stays in `declined_requests`. The relay suppresses
  repeats with the same kind, criteria and requested information in the
  handoff. A rephrased question may get a new ID. Check its meaning before
  acting. No request authorizes a follow-up, disclosure or command.
- Supply relevant tests again in `revision.tests`. Use this call's
  requirement numbers and version labels. Add `method` to describe the
  check and `artifact_sha256` to identify a file in the named version.
  A matching digest identifies the bytes. The caller remains responsible
  for the test method, result and provenance.

The relay passes unresolved issues and decline information to Claude for
the comparison. It never forwards the whole serialized handoff. Check
`HANDOFF_INVALID` for format, link, requirement or version mismatches.
`HANDOFF_HASH_MISMATCH` means the supplied base files differ from the
reviewed set. `REVISION_HASH_MISMATCH` indicates an explicit file or test
pin mismatch. Correct the inputs before generation.

For a **fresh blind review**, use `independent_review`, omit `revision`
and provide a neutral question and current evidence. Keep earlier
conclusions out of the question, context, attachments and filenames.

For a requested change to a reviewed OpenSCAD file, use a
[targeted CAD revision](M14-TARGETED.md). Select unresolved finding IDs
from `handoff.findings` that cite the current source. A measured improvement
leaves the original review and its findings intact.

## Interpret evidence and disagreements

For each criterion, compare Claude's `claude_status` with `status` and
read `next_step` when present. A valid report establishes structure and
reference consistency. It cannot prove the judgment correct.

If current file evidence consists only of an image or binary STL summary,
the handoff keeps the criterion `unverified` unless a dispute takes priority.
An STL summary contains unitless bounds and a triangle count. A centered
and a displaced bore can have identical summaries. For a supported model,
use [a separate bore check](M12-BORE.md) to measure the actual mesh.

When two current tests report pass and fail on the same criterion, or a
prior finding is disputed, the criterion becomes `disputed` with a next
step. For example, compare the digests, units and methods before resolving
a disagreement about a 6 mm hole. A fitted diameter and the width between
facets answer different questions. Keep the original claims for comparison.

## Release check

After CI and merge, verify the deployed commit, build, migrations, health
and connection readiness. In Claude MCP Production, compare
`relay.tool_requirements.review_handoff` with the actual callable schemas of
`ask_claude` and `estimate_claude_request`. Both tools should expose
`revision.handoff_json` and `revision.declined_request_ids`. Refresh the
plugin if the definitions are stale.

1. Use a neutral independent review of a synthetic source with two
   requirements and one defect. Check the linked finding, handoff and
   attachment digest. Verify the original answer remains intact.
2. Rename the base, reorder the requirements and supply a corrected version.
   Try an estimate with different bytes under the base name. Expect
   rejection before provider access. Restore the original bytes and
   verify the comparison retains the issue ID under its new requirement
   number.
3. Check the execution receipts, model, token usage and final connection
   status. Record local automated, deployed and native results separately.
   Never automatically retry a billed call.
