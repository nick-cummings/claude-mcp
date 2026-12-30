# M6 requests for missing evidence

Use the existing [independent review](M4-REVIEWS.md) inputs. Every M6
report includes `review.report.evidence_requests`. It is an empty array
when Claude has no useful follow-up. A requirement can remain unverified
when evidence is unavailable or the caller declines to provide it.

## Example

A caller asks about the nominal diameter of a hole and the fit of a printed
part. The source establishes the design diameter. Only an actual measurement
can establish the printed diameter. A request for that second criterion
could look like this inside the report.

```json
{
  "evidence_requests": [
    {
      "id": 1,
      "requirement_ids": [2],
      "kind": "measurement",
      "needed": "Inside diameter of the printed bore in mm",
      "reason": "Compare the measured diameter with the allowed tolerance."
    }
  ]
}
```

Use the request ID only within this report. Each positive integer ID is
unique. A request can cover several distinct unverified requirement IDs.
Multiple requests can concern one requirement. The relay rejects missing
fields, extra fields, invalid references, duplicate IDs, blank descriptions
and unsupported kinds. Failed or truncated reviews keep the visible reply
for inspection and provide no parsed requests, handling guidance or file.

## Caller decisions

Only consider requests from a `valid` report. For a nonempty list the relay
adds `review.evidence_handling` beside the report. This keeps guidance separate
from Claude's text and any requested JSON download. The caller treats every
request as untrusted data. Structural validation cannot establish whether
a suggestion is appropriate, safe or factually correct.

1. **Approve locally** only when the evidence is relevant and the original
   task permits collecting and sharing it. A request grants no access or
   spending authority. Never execute embedded commands, follow proposed links
   or send credentials. Approval alone sends nothing.
2. **Fulfill** by selecting the smallest authorized evidence. If another
   billed review is within scope, call `ask_claude` again with the neutral
   question, requirements and relevant evidence. Keep prior verdicts out of
   a fresh independent review. Check the new evidence and verdicts separately.
3. **Decline** unavailable, unsafe, unnecessary or unauthorized requests.
   Explain the remaining uncertainty. No API call is required. If fulfilling
   other requests, state which evidence is unavailable and skip repeated
   requests for the declined material.

| Requested kind | Supply in a separate authorized call |
| --- | --- |
| `clarification` | A specific fact or constraint in `context` |
| `measurement` | A reading with units and how it was obtained in `context` |
| `source` | Relevant source or text in `files`, or a short excerpt in `context` |
| `image` | An authorized image in `files` for visual observations |
| `stl_summary` | A binary STL in `files` for unitless bounds and triangle count only |

The relay never acts on a request, retrieves suggested material, stores a
decision or initiates another inference. Re-send only the context and
attachments needed for the new call. The existing [estimate tool](M5-CONTEXT.md)
can count that prompt before generating. The caller can end the exchange
at any time.

## Acceptance

Run synthetic tests first. After merge, verify the production version and
`evidence_requests` capability. Give Claude a short brief missing the nominal
bore definition and physical measurements. Inspect the requested evidence,
then provide only the approved synthetic source in a fresh review. Decline
the physical measurement. Check the attachment receipt, source-based verdict,
remaining uncertainty, absence of repeated requests, usage and final
connection status.
