# M9 · Long requests and failure recovery

This guide describes the M9 foreground behavior. [M21](M21-INFRASTRUCTURE.md)
adds a separate opt-in job path with encrypted storage, cancellation and
recovery. The original tools continue to run in the foreground.

For foreground calls, the relay processes each request immediately. It
keeps no job history, response cache or stored model files for those calls.
`get_connection_status` reports the active policy under `relay.execution`.

## Reading a receipt

Model listing, estimates, discussions, reviews and CAD requests include
`execution` in both structured content and its text representation. It appears
on tool errors too, once the call reaches the handler. The timing data stays
outside Claude's answer, review JSON and downloadable files.

| Inference state | What the relay observed | What to do |
| --- | --- | --- |
| `not_sent` | Zero Messages inference attempts. Metadata, attachment reads or token counting may have happened. | Resolve the indicated problem before another call. |
| `outcome_unknown` | The relay attempted inference but received no final message. A charge is possible. | Report the error and uncertainty. Do not replay automatically. |
| `response_received` | The provider returned a final message. Subsequent validation, rendering or delivery can still fail. | Check the stop reason, usage, tool error, review or artifact status before using anything. |

`inference_attempts` is zero or one. It counts dispatch to the inference
transport. It does not confirm billing. The provider SDK retains its own
transient retry handling for unbilled metadata and token counting. For
inference, including ordinary discussion, the SDK retry count is zero.
A second invocation is independent and can incur another charge. The relay
does not deduplicate separate calls. If a response is lost entirely, treat
its outcome as unknown.

`elapsed_ms` measures monotonic time in the tool handler up to receipt
construction. `phase` identifies the last stage reached. `phase_ms` groups
time by stage, rounding each independently to milliseconds. The measurement
excludes network travel to the client, final transport serialization and
host file saving. Model lookup can be omitted when an explicit output budget
is supplied. No automatic token cap, model substitution or prompt reduction
is introduced.

## Deadline and cancellation

- The production project's [Vercel function duration](https://vercel.com/docs/functions/configuring-functions/duration)
  is 300 seconds. On Vercel the relay reserves five seconds for teardown and
  response delivery. The resulting 295,000 ms budget starts at authenticated
  endpoint entry, before authorization and body parsing. This margin is an
  implementation choice. It cannot guarantee delivery before an upstream
  client, proxy or hosting deadline. Local apps without an injected deadline
  report `request_timeout_ms: null`.
- `RELAY_TIMEOUT` means this budget elapsed. `RELAY_CANCELLED` means the client
  or connected MCP transport cancelled. `CLAUDE_TIMEOUT` indicates a provider
  timeout. The existing per-file download and OpenSCAD render timeouts remain
  independent. A cancellation never marks a provider key invalid.
- [Node request cancellation](https://vercel.com/docs/functions/functions-api-reference)
  is enabled in `vercel.json`. A premature HTTP close, request abort or
  connected MCP cancellation interrupts file transfer, provider I/O and
  rendering. Synchronous validation checks the budget between stages. Shared
  credential validation and worker readiness can finish for other callers.
  An already accepted provider operation may still complete remotely.
- A disconnected client cannot receive a receipt. Vercel receives a small
  `relay_interrupted` log event for an interrupted handler when observable.
  The allowlist contains the code, stage, elapsed milliseconds, inference
  state and attempt count. No message, file data, IDs, URLs, credentials or
  raw exception are included. Database state and key lifecycle are unchanged.
- Each stateless HTTP POST has its own transport. A standalone cancellation
  POST cannot reliably locate another invocation across instances. The relay
  never cancels another POST by matching a caller-chosen JSON-RPC ID. Clients
  should close the outstanding HTTP request as well as signalling cancellation.

## Evidence and release check

Local measurements on 2026-12-30 used the pinned SDKs, a synthetic credential
and a simulated provider. For the same transient 503, M8 made three attempts
and M9 made one. Client cancellation on a connected MCP transport left M8's
provider request open. With M9 the upstream signal aborted. A stalled call
hit the unmodified MCP SDK client timeout after 60,018 ms and reached the
simulated provider's abort handler. This measures that SDK client only.
Authenticated loopback HTTP tests also exercise a disconnect with overlapping
request IDs, a partially received stream, interrupted attachments, deadline
cleanup, receipt isolation and recovery.

After an authorized merge, verify the production alias, commit, build,
migrations, health and policy. Use the Production plugin for an unbilled
estimate and a small Haiku request. Compare attempts, stages and stop reason.
Test pre-dispatch rejection without sending a second inference. Check the
connection afterward. Keep native results separate from local measurements.

These measurements did not establish a ChatGPT timeout threshold. See
[M21 worker recovery](M21-INFRASTRUCTURE.md#worker-recovery) for the later
job design, including how to handle lost results without repeating inference.
