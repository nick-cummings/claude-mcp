# M21 · Connection maintenance and resumable jobs

**Dormant connections are reported by default.** Maintenance counts eligible
connections and expired protocol rows without deleting them. Ordinary foreground calls
keep their existing execution and privacy rules. Use a background job only
with permission to retain encrypted input and output for that request.

## Maintenance policy

Vercel Cron schedules `GET /api/maintenance` daily at 01:00 UTC. Allow
for scheduling delays. Set a dedicated random `CRON_SECRET` of at least
24 characters (hex or base64url) in production. Missing or invalid scheduler
configuration on Vercel disables new submissions. Existing results and
foreground calls remain available. A build runs the report query without
deletion or job processing. Only a maintenance sweep updates the sweep timestamp.
The endpoint requires that secret as a bearer
token. Keep it out of chat, tool arguments, URLs, logs
and version control. Neither the public probe nor an MCP access token
authorizes maintenance.

| Setting | Meaning |
| --- | --- |
| `RELAY_CLEANUP_MODE=report` | Default. One read-only query counts dormant connections and expired protocol rows. No credentials, grants, codes, tokens or browser sessions are removed. |
| `RELAY_INACTIVITY_DAYS` | Whole number of 24-hour days from 1 through 90,000,000, limited for timestamp arithmetic. Reports use 30 when unset. |
| `RELAY_CLEANUP_MODE=delete` | Destructive opt-in. Requires an explicit `RELAY_INACTIVITY_DAYS`. Leave this disabled unless the operator has authorized deletion. |

Check `relay.lifecycle` in `get_connection_status` for `mode`,
`inactivity_days`, `last_activity_at`, `eligible_at` and `last_sweep_at`.
A null sweep time means no completed run was recorded. The operator can
inspect the single latest aggregate report in `relay_maintenance`. It
contains policy, counts, expired jobs removed and the number of recovery
candidates. It contains no candidate IDs or job contents.

The first migration gives every existing connection a full inactivity
period. Rerunning migrations preserves its activity timestamp. The latest
of these events starts the clock.

- Connection creation or initial migration.
- An authenticated tool call other than `get_connection_status`, including
  a job poll or local CAD check. Activity is recorded before work begins.
- Successful key validation or provider use.

Passive connection diagnostics and automatic OAuth refresh do not extend
this period. The setup browser still expires after 24 hours and the
provider key still follows its [separate validation schedule](M2.1-DIAGNOSTICS.md).
Eligibility is a reporting date. Changing to deletion mode does not reset
the clock. Review the counts and chosen threshold before switching.

In deletion mode, maintenance locks the parent connection first, skips
busy connections, and checks activity again after locking the credential.
Deleting a dormant connection also removes its saved key, grants, tokens,
browser sessions, authorization codes and jobs. The user must reconnect
and supply a key again. The original key remains under the user's control
at Anthropic. The sweep separately prunes expired enrollment requests,
codes, management sessions and access tokens. It preserves consumed refresh
hashes for replay detection on retained connections. Counts for expired
rows exclude rows covered by a connection cascade.

**Job expiry is independent of connection cleanup.** Even in report mode,
maintenance purges expired job rows and looks for recoverable work. A delay
in the cron run can delay physical removal. Expired results are already
inaccessible through MCP. Each sweep considers up to 32 recovery candidates
in creation order. Polling a job can also resume it independently.

## Submit and retrieve a job

Check `relay.tool_requirements.background_jobs` against the callable tool
schemas first. If a tool is missing, refresh Claude MCP Production before
submitting. New jobs require a ready credential, including local CAD checks.
Generate and save a fresh UUID v4 locally **before** submitting. The client
can disconnect and poll later. Recover the job with that ID on the same
authenticated connection and OAuth grant, including after ordinary token
rotation. New connections cannot retrieve old jobs.

| Tool | Arguments | Behavior |
| --- | --- | --- |
| `start_relay_job` | `job_id`, `tool`, `arguments_json`, optional `files` | Validate the selected tool's inputs, take a snapshot of the files and queue one request. |
| `get_relay_job` | `job_id`, optional `include_result` | Return job state, inference state and timestamps. By default, include the finished tool reply and its embedded resources when available. Polling can restart eligible work. |
| `cancel_relay_job` | `job_id` | Cancel queued or running work and discard pending input and checkpoints. An already terminal job keeps its recorded outcome. |

The supported operations are `ask_claude`, `estimate_claude_request`,
`generate_cad`, `inspect_cad`, `check_cad_clearance`, `check_cad_motion`,
`check_cad_assembly`, `check_cad_print` and `visualize_cad_assembly`.
The original tool's permissions, billing, validation, model and file
delivery rules still apply. Jobs cannot enqueue other jobs.

For example, a caller can inspect an existing STL without inference. The
example uses the native ChatGPT file argument. Direct MCP clients supply
[authorized file references](M3-ATTACHMENTS.md#native-chatgpt-and-direct-mcp-callers).
Keep the file order and use `JSON.stringify` on the other arguments only.

```ts
const job_id = crypto.randomUUID()
const start = {
  job_id,
  tool: "inspect_cad",
  arguments_json: JSON.stringify({
    units: "mm", expected_sha256: originalDigest, output_name: "slider-check"
  }),
  files: [authorizedStlPath]
}
const poll = { job_id, include_result: false }
const retrieve = { job_id }
const cancel = { job_id }
```

Send `start` once to `start_relay_job`. Poll `get_relay_job` with `poll`
while `job.state` is `queued` or `running`, spacing out reads. Use
`retrieve` for the full reply. Send `cancel` to `cancel_relay_job` only
to stop active work. A completed job still needs the underlying tool's
checks. For example, a completed assembly check can report a collision.
Verify each returned file's bytes and digest before saving a copy.

If submission loses its reply, look up the original ID first. While the
job is available, reusing its ID and matching request fingerprint returns
the existing job. Changed arguments or files can produce `JOB_CONFLICT`.
An inaccessible, expired or missing
job returns `JOB_NOT_FOUND`. Neither condition authorizes a new paid call.
Never automatically replay an uncertain request under a different ID or
switch to a foreground call.

## Worker recovery

PostgreSQL records ownership and a time-limited worker lease. A worker
runs via Vercel `waitUntil` after submission or a later poll. Maintenance
can also pick up eligible jobs. If a worker disappears, the next worker
must claim the job after the lease expires. The saved `job.inference`
determines which work is safe to resume.

| Inference state | Recovery after a lost lease |
| --- | --- |
| `not_sent` | Repeat preparation or local computation using the encrypted input snapshot. No inference dispatch was recorded. |
| `outcome_unknown` | The relay recorded intent to dispatch, but has no saved final message. Resolve the job as `unknown`. A charge is possible. Never resend automatically. |
| `response_received` | Reuse the encrypted checkpoint containing Claude's visible reply and usage. Continue validation, rendering or packaging without another inference. |

`completed`, `failed`, `cancelled` and `unknown` are terminal. Check the
[execution receipt](M9-RELIABILITY.md#reading-a-receipt) and any saved error
before deciding how to proceed. Cancelling after dispatch cannot guarantee
that a provider stops or waives charges. Late workers cannot overwrite a
terminal state. Closing a poll does not cancel a job.

Each worker still has the [M9 execution budget](M9-RELIABILITY.md#deadline-and-cancellation).
The five-minute lease protects a single invocation. The relay cannot resume
a partial Claude stream or an OpenSCAD render mid-instruction. A busy CAD
slot yields the lease. A saved reply allows a fresh invocation to finish
postprocessing after a timeout or an error saving usage diagnostics. A handled
timeout can end as a failed job. The Messages SDK has inference retries
disabled. Metadata calls and token counting can still retry. File snapshots
allow up to 25 MiB per file and 50 MiB in total. The selected tool can set
stricter limits. The full MCP response, including job metadata and encoded
files, must fit in 4,500,000 bytes.

## Data lifetime and rotation

- The relay encrypts the request, attachment bytes and metadata, any
  intermediate response checkpoint, and the final tool result. Workers use
  the snapshot without relying on a signed download URL remaining valid.
  The relay does not persist the attachment download URL.
- Queued or running input expires 168 hours after submission. On a terminal
  transition, the relay clears the input and checkpoint and starts a fresh
  168-hour retrieval period for the result or terminal status. Polling does
  not extend it. Check `job.expires_at` and save needed artifacts before then.
- The database also keeps operational metadata and a keyed request fingerprint.
  After payload cleanup, only the connection, grant and job ID association
  persists to prevent replay. Grant or connection revocation removes the
  associated IDs and jobs. Replacing or removing the user's key discards its
  job payloads. Keep the original ID reserved.
- Operators rotating the encryption key ring should retain prior decryption
  keys while any credential or job still uses them. Job content uses
  separately derived keys bound to the connection, grant, job, tool and
  processing stage. Rotation can change the request fingerprint. Fetch by
  job ID during a rotation.

## Release checks

1. On disposable PostgreSQL, exercise migration twice, reporting under a
   read-only role, explicit deletion, concurrent key use, rollback and
   refresh replay. Verify cross-grant isolation, duplicate submissions,
   checkpoints, cancellation, expiry, credential changes and recovery
   after a simulated worker loss. Use synthetic providers and Chromium.
2. After CI and authorized merge, check the deployed commit, migration,
   health, cron configuration and rejection of unauthorized maintenance.
   Confirm report mode and verify maintenance separately from job expiry.
   Do not delete real credentials to test this release.
3. In Claude MCP Production, check that all three job tools are callable.
   Queue a small STL inspection, retrieve its actual result, compare file
   digests and check zero inference attempts. Verify duplicate and conflict
   behavior. For an authorized paid smoke test, retrieve a single short
   reply twice and verify one inference. Check the connection afterward.
   Keep local, deployed and native observations separate.
