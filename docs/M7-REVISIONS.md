# M7 revision review

Use `mode: "revision_review"` to compare a known base with a current version.
The caller supplies prior issues directly or imports them from a saved
[review handoff](M13-HANDOFF.md). For a blind assessment without that
history, use [independent review](M4-REVIEWS.md).

## Example

Attach the two authorized source files through `files`, base first in this
example. Use the following fields alongside those files on
`estimate_claude_request` or `ask_claude`. The estimator counts the same
comparison without generating an answer.

```json
{
  "mode": "revision_review",
  "model": "claude-haiku-5-5",
  "messages": [{"role": "user", "content": "Compare the two designs and assess each criterion."}],
  "requirements": ["The bore is centered.", "The bore diameter is 6 mm."],
  "revision": {
    "base": {"version": "A", "attachments": [{"attachment": 1}]},
    "current": {"version": "B", "attachments": [{"attachment": 2}]},
    "prior_findings": [
      {"id": "F1", "requirement_id": 1, "issue": "Bore offset by 2 mm.",
       "counterargument": "The preview looks centered."}
    ],
    "tests": [
      {"id": "mesh-A", "version": "A", "requirement_id": 1, "result": "fail",
       "detail": "Rim center at X=2 mm, Y=0 mm relative to the cube center."},
      {"id": "mesh-B", "version": "B", "requirement_id": 1, "result": "pass",
       "detail": "Rim centered at the origin on both faces."}
    ]
  }
}
```

- Supply one user question, no system instructions or history, and one
  independently assessable criterion per requirement. IDs start at 1 in
  input order. Keep the meaning of each criterion stable across versions.
- Use distinct version labels. Assign every file to exactly one version
  using its one-based position in this call, even for repeated filenames.
  Each version needs at least one file. Add an optional `sha256` field next
  to `attachment` to pin the expected 64-digit hex digest. A mismatch stops
  the request before token counting or generation. Without pins the relay
  records the supplied bytes and relies on the caller's version assignment.
- Both tools return `versions.base` and `versions.current` with the measured
  SHA-256 values. Keep these alongside the report. They identify bytes,
  without proving that a test ran against those bytes.
- Assign stable unique string IDs to prior findings. Use `[]` if starting
  from a clean base. The optional `counterargument` can describe an
  objection. Include relevant facts rather than a desired conclusion.
- Optional `tests` have unique string IDs, a version label, requirement ID,
  `pass`, `fail` or `inconclusive` result, and a nonblank description of
  the observation. Use `method` for the procedure and `artifact_sha256` to
  pin a file within that version. Both fields are optional. Treat the tests
  as caller-supplied evidence. Claude and the relay do not execute them or
  verify their provenance.

## Read the comparison

Only use `review.report` when `review.status` is `valid`. Check the exact
`base_version` and `current_version` labels. The requirements assess the
current version. Each lists the IDs of all supplied tests for that criterion
in `test_ids`, including any earlier checks. Every previous ID appears once
in `prior_findings` with its requirement, status, reason and evidence.

| Prior finding status | Current criterion | Follow-up |
| --- | --- | --- |
| `resolved` | Satisfied | `next_step` is null. Verify the cited fix. |
| `open` | Violated | Inspect the proposed correction. |
| `disputed` | Unverified | Inspect both sides and the proposed check to settle the conflict. |
| `unverified` | Unverified | Identify missing evidence before deciding. |

A definite verdict requires current file evidence or a corresponding
conclusive current test cited as prompt evidence. Old tests alone cannot
close a finding. Contradictory current pass and fail results require an
unverified criterion and a disputed status for its prior findings. Every
unresolved finding needs a concrete `next_step`.

`findings` lists newly reported issues with fresh IDs, criterion IDs,
severity, evidence and a suggested fix. A newly observed issue may predate
the change. Every violated criterion must have an open or new finding.
[M6 evidence requests](M6-EVIDENCE.md) remain advisory. Check the substance
of all claims and decide locally whether to run another test.

For the next revision, carry forward unresolved findings with their IDs and
issues, update the version assignments and supply the relevant tests. To
import them automatically, set `revision.prior_findings` to `[]` and supply
`revision.handoff_json` as described in [M13](M13-HANDOFF.md). The relay
stores no history. Keep the files and handoff together and avoid reusing
an ID for another issue.

Truncated and malformed reports retain the visible answer and usage. They
provide no parsed comparison or downloadable file. A valid requested JSON
download contains the exact Claude answer. Keep the separate receipts for
the version hashes. No review retries automatically.

## Production acceptance

After merge, verify the deployment SHA, version and callable tool schemas.
Compare two synthetic cubes with identically named files, a corrected axis,
a changed diameter and conflicting inspection records. Independently verify
the geometry, both input hashes, prior IDs, new issue and proposed follow-up.
Check that swapping pinned inputs fails during estimation before inference.
Record model, usage, stop reason and connection readiness.
