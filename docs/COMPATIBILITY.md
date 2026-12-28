# M0 compatibility report

**Status: generated-file transfer and an STL edit-and-return roundtrip PASS through the installed ChatGPT plugin. Ten executed native checks passed; one manual-upload control was not run. Claude integration remains planned.**
See [M0-FILE-TRANSFER.md](M0-FILE-TRANSFER.md) for definitions and evaluation prompts.

## December 28 native ChatGPT results

The user installed the Claude MCP plugin, and its tools were invoked in this
ChatGPT web Work session. **ChatGPT can send files generated in its executor to
this custom MCP server without a manual upload.** The server independently
reported matching byte counts and SHA-256 hashes for fresh text, binary STL,
editable source, PNG, and generated binary files up to 20 MiB.

The native run was recorded on December 28, 2026 at 4:11 p.m. MST
(23:11:25.187 UTC). It used runtime commit
`a2e4dc007c7e431cf92e5de9b7b1355657003df5` and deployment
`dpl_3mFDxfLs85m9zEpFUn1XnAzA3GTa`. Full hashes, byte receipts, invocation paths,
and observations are in [the native evidence](evidence/m0-native-2026-12-28.json).

| ID | Native check | Result | Evidence |
| --- | --- | --- | --- |
| C00 | Installed plugin connection | PASS | `ping` returned `ok: true`, `public_mode: true`, and the expected fixtures. |
| C01 | Manually user-uploaded text control | NOT RUN | No manually uploaded text fixture was supplied; generated files were tested directly. |
| C02 | Fresh executor-generated text | PASS | 229 bytes; local and server hashes match. |
| C03 | Fresh executor-generated binary STL | PASS | 684 bytes, 12 triangles, 20 × 30 × 10 mm cuboid; local and server hashes match. |
| C04 | Generated source/STL/PNG batch | PASS | 127-byte source, 684-byte STL, and 73,093-byte PNG all match independent byte counts and hashes. |
| C05a | Generated 1 MiB binary | PASS | 1,048,576 bytes; hash matches. |
| C05b | Generated 5 MiB binary | PASS | 5,242,880 bytes; hash matches. |
| C05c | Generated 20 MiB binary | PASS | 20,971,520 bytes; hash matches. The three size fixtures were transferred together through the file-array input. |
| C06 | Returned image visibility | PASS | Inline PNG was visible: red upper left, green upper right, blue lower left, yellow lower right, divided by a black cross. |
| C07 | Returned STL retrieval and inspection | PASS | The resource link was downloaded into the executor; 684 bytes, 12 triangles, 20 × 20 × 20 mm, and hash match. |
| C08 | Edit returned STL and send it back | PASS | X dimension changed from 20 to 30 mm, producing a 30 × 20 × 20 mm solid. The new hash differs from the original and matches the server receipt. |

### What the tested path establishes

The MCP server still advertises file objects with `openai/fileParams`. In this
ChatGPT session, the installed tools exposed `inspect_file.file` as an absolute
local path string and `inspect_files.files` as an array of paths. Existing
executor files were supplied through those arguments, and ChatGPT handled the
transfer. No manual upload, Library staging, pasted content, base64 fallback,
external hosting, fabricated file ID, or fabricated download URL was used.
All newly generated incoming files were unmarked ordinary files.

The returned PNG arrived as inline MCP image content. The returned STL arrived
as a standard MCP resource link and was fetched using executor HTTPS before
editing. **Automatic import of a returned file as a reusable ChatGPT attachment
was not tested.** The STL's millimeter interpretation follows the fixture's
declared units; STL itself does not encode a unit system.

These observations apply to this ChatGPT web Work session. The manual-uploaded
text control, other ChatGPT surfaces, paid Claude calls, and Claude CAD
generation remain untested. No additional approval step surfaced to the
assistant during these calls; the user's confirmation UI was not independently
observed. The probe made **zero Anthropic calls**, with **$0 in Claude API cost**.

The generated-file compatibility objective is now established, so the project
can proceed to the planned Claude collaboration implementation. This result
does not claim that Claude review or CAD generation has already been built.

## December 28 update: persistent development access

The original deployment expired on December 27 at 5 p.m. MST. The user's next
connection attempt received HTTP 401 because of that project setting, producing
ChatGPT's "MCP server denied access" error. The endpoint URL and **No
authentication** selection were correct.

This update removes three unnecessary gates:

- `PROBE_PUBLIC_MODE=true` enables persistent anonymous file inspection. There is
  no time limit or scheduled shutdown. `PROBE_PUBLIC_TEST_UNTIL` is removed.
- Ordinary files are accepted without `CLAUDE_MCP_PROBE_V1`. Built-in fixtures
  retain the marker, and receipts report its presence only as a diagnostic.
- An `ANTHROPIC_API_KEY` environment variable does not disable the file probe.
  This phase makes no provider calls, whether that variable is present or absent.

The root response and `ping` expose `public_mode`. To disable anonymous access,
set `PROBE_PUBLIC_MODE=false` or remove it and redeploy; bearer authentication
then applies. Existing URL validation and per-download resource bounds remain
documented in [IMPLEMENTATION.md](IMPLEMENTATION.md#7-cost-and-reliability).

| Updated-code verification | Result |
| --- | --- |
| Local check and build | PASS — 60 unique tests, strict typecheck, and build |
| Production deployment | READY — source `a2e4dc007c7e431cf92e5de9b7b1355657003df5`; deployment `dpl_3mFDxfLs85m9zEpFUn1XnAzA3GTa` |
| Live no-auth SDK checks | PASS — 12/12 checks, including discovery, ping, all seven fixture downloads, STL/source/PNG batch, and negative URL cases; [measured receipts](evidence/m0-live-sdk-2026-12-28.json) |
| Direct HTTP access check | PASS — root reports `public_mode: true`; MCP initialize returns HTTP 200 with ChatGPT Origin and no Authorization header; [access evidence](evidence/m0-access-2026-12-28.json) |
| GitHub Actions | PASS — clean install, check, and build on the deployed source; [PR run](https://github.com/nick-cummings/claude-mcp/actions/runs/52404489270) |
| Native ChatGPT connection and file tests | PASS for 10 executed checks; C01 manual-uploaded text NOT RUN; see the native results above |

The Vercel project now has `PROBE_PUBLIC_MODE=true` for production and preview.
The old expiration variable was renamed rather than extended; no expiration
setting remains in the project configuration. The source revision above is the
deployed runtime; subsequent documentation commits record these measured results.
Direct HTTP and SDK checks remain separate from the later native plugin results
above; they do not by themselves establish native file handoff.

The dated December 24 results below remain historical evidence. They do not
substitute for verifying this update or establish native ChatGPT file transfer.

## December 24 conclusion

The probe is implemented and deployed. **59 unique local unit/protocol tests and all 12 live SDK checks passed**, including byte-for-byte hash verification of 1, 5, and 20 MiB files.

Native transfer of ChatGPT-generated files has **not yet been established**. Browser security blocked the ChatGPT plugin-settings page, and the custom plugin is not connected to this chat. This is a connection blocker, not evidence that the product cannot transfer generated files. No result below implies Claude API integration or CAD generation.

## December 24 run identity

| Field | Observed value |
| --- | --- |
| Test date/time and timezone | December 24, 2026, 1:08 p.m. MST (America/Boise); live run completed 20:08:48.680 UTC |
| Repository commit tested | `2d1d78e256b2e36bb3a40a55238086f70346a496` (server implementation); subsequent commit records results and improves smoke connection-error reporting |
| Deployed commit | `2d1d78e256b2e36bb3a40a55238086f70346a496` |
| Vercel deployment ID | `dpl_Dxdbrz6aSJ6RdKfPeQNL8GxgRFRx`, READY, Node.js 24, Express |
| Public endpoint (no credentials) | https://claude-mcp-plum.vercel.app/mcp |
| ChatGPT surface/model | This ChatGPT web work session; no native custom-plugin invocation was possible |
| Authentication/connection result | BLOCKED: browser security prevents opening chatgpt.com for registration. |
| Installed plugin/tool discovery | BLOCKED: user must connect and enable the probe. |
| Fixture manifest/evidence path | [Fixture manifest](evidence/m0-fixtures.json), [live SDK receipts](evidence/m0-live-sdk.json) |

## December 24 server and deployment results

| ID | Check | Status | Evidence / limitation |
| --- | --- | --- | --- |
| S01 | SDK initialize, schemas, ping | PASS | Local protocol tests and live SDK discovery; exactly four tools, both file-param schemas verified. |
| S02 | Single and batch file integrity | PASS | Seven fixtures match sizes and SHA-256; source/STL/PNG array also matches. |
| S03 | Auth, expiry, marker, input validation | PASS | Local tests cover absent/wrong credentials, warm-process expiry, excessive window, marker requirement, bad input and refusal with Anthropic credentials. Production OAuth remains unimplemented. |
| S04 | Download limits and redacted failures | PASS, scoped | Tests cover unsafe URLs/IPs, redirects, HTTP 403, announced/streamed size limits, incomplete bodies and error redaction. The configured 15-second elapsed timeout was reviewed but not time-simulated. |
| S05 | Returned bytes and inline image | PASS | Public fixture URLs download to matching bytes; inline PNG base64 decodes to matching bytes. This is not a native image-display test. |
| S06 | Deployed HTTPS SDK checks | PASS | 12/12 checks against the public production domain, no failures. |

## December 24 native ChatGPT results

| ID | Check | Status | Evidence / limitation |
| --- | --- | --- | --- |
| C00 | Invoke installed probe | BLOCKED | Plugin not connected; browser security prevents registration here. |
| C01 | Manually uploaded text | BLOCKED | Depends on C00; requires uploaded synthetic control. |
| C02 | Executor-generated text | BLOCKED | Depends on C00; native eligibility remains unknown. |
| C03 | Executor-generated binary STL | BLOCKED | Depends on C00; native eligibility remains unknown. |
| C04 | Generated source/STL/PNG batch | BLOCKED | Depends on C00 and native array input. |
| C05a | 1 MiB synthetic file | BLOCKED | Depends on successful small native transfer. |
| C05b | 5 MiB synthetic file | BLOCKED | Depends on successful small native transfer. |
| C05c | 20 MiB synthetic file | BLOCKED | Depends on successful small native transfer. |
| C06 | View returned image | BLOCKED | Depends on C00; metadata alone does not establish image access. |
| C07 | Retrieve and inspect returned STL | BLOCKED | Depends on C00; require actual bytes and matching hash. |
| C08 | Modify and return actual STL bytes | BLOCKED | Depends on C03 and C07. |

## Additional paths, kept separate

| Path | Status | Interpretation |
| --- | --- | --- |
| Library-mediated transfer | NOT RUN | Does not establish native executor-file params. |
| Manual download/re-upload | NOT RUN | User-assisted fallback only. |
| Plain source or base64 transfer | NOT RUN | Different interface; not native binary-file support. |

## December 24 SDK measurements and limitations

### Observed fixture transfers

| Fixture | Actual bytes | Original / received SHA-256 |
| --- | ---: | --- |
| probe.txt | 131 | Match |
| cube.scad | 54 | Match |
| cube.stl | 684 | Match |
| marker.png | 372 | Match |
| payload-1m.bin | 1,048,576 | Match |
| payload-5m.bin | 5,242,880 | Match |
| payload-20m.bin | 20,971,520 | Match |

The STL receipt identifies 12 triangles. The live SDK fetched each public fixture, hashed it locally, and asked the deployed server to independently fetch and hash it. The full hashes and receipts are in [m0-live-sdk.json](evidence/m0-live-sdk.json). All input IDs in that December 24 SDK evidence are explicitly synthetic test IDs, not ChatGPT file IDs.

### Build, CI and review

- Local strict typecheck, build, and 59 unique tests passed. Test discovery is limited to source tests, excluding compiled duplicates.
- [GitHub Actions PR run](https://github.com/nick-cummings/claude-mcp/actions/runs/51658486202) passed the clean install, checks, and build.
- [PR #1](https://github.com/nick-cummings/claude-mcp/pull/1) contains the implementation and report; it was held in draft at the time pending native client tests.
- Independent review found and fixed Node 24 DNS lookup callback compatibility and duplicate compiled-test discovery before deployment.
- The initial team deployment alias required Vercel Authentication. Testing uses the assigned public production domain; deployment protection was not disabled.

### Limits of this evidence

- Live input URLs belonged to the probe's own fixture domain. Downloading a host-authorized ChatGPT file URL has not been exercised yet. The allowed host list may need a narrow update based on observed native behavior.
- The live SDK run verifies transport and byte integrity, not CAD authoring, mechanical correctness, native file eligibility, or native file roundtrip.
- Large fixtures are served as static CDN assets so they do not depend on function response-body capacity.
- Application code does not log or persist uploaded contents; this is not a claim about infrastructure-provider retention.


- **Anthropic API usage:** Zero calls; no Anthropic credential configured. Claude API cost: $0.
- **Persistence:** The probe is designed to inspect synthetic inputs without retaining them.
- **Interpretation:** SDK success establishes server behavior only. A clickable output
  link establishes link delivery only, unless subsequent byte retrieval was observed.
- **Account limits:** A missing connection or untested surface is not a failed file transfer.
- **Current public probe mode:** `PROBE_PUBLIC_MODE=true` enables persistent
  anonymous inspection of ordinary files without special markers. Default bearer
  mode remains fail closed when public mode is disabled. M0 does not retain input
  contents or send them to Anthropic.
- **Production auth:** ChatGPT requires a supported OAuth flow for authenticated
  integration; custom API-key auth is unsupported. This remains an M1 requirement.

## Next implementation step

Proceed with the planned text collaboration tools, provider integration, and
session handling in [IMPLEMENTATION.md](IMPLEMENTATION.md). The file transport
needed for subsequent illustrated CAD review has now been exercised through the
installed plugin. Keep the observed file-input adaptation and resource-link
return path when extending the server; no further file-probe deployment change
is required for the tested path.

## Reproducing the native checks

The plugin is already connected in the tested session. For another session or
account, use the following setup and repeat the relevant checks:

1. Open [ChatGPT Plugins](https://chatgpt.com/plugins) and select plus → Add custom MCP server.
2. Name: **Claude MCP File Probe**. Server URL: **https://claude-mcp-plum.vercel.app/mcp**. Authentication: **No authentication** for this persistent public probe (`PROBE_PUBLIC_MODE=true` on the deployment).
3. Review the four discovered tools, create/install the plugin if needed, and enable it in the chat. Account/workspace policy still applies.
4. Run C00, then C02 from [M0-FILE-TRANSFER.md](M0-FILE-TRANSFER.md). If generated text works, continue with binary STL and the remaining tests. For C01, download [probe.txt](https://claude-mcp-plum.vercel.app/fixtures/probe.txt) and attach that synthetic control.

**The development endpoint has no expiration.** It is deployed with
`PROBE_PUBLIC_MODE=true` and stays available until the operator changes that
configuration and redeploys. Production authentication and Claude integration are
separate future work.

Suggested verification message in a connected chat:

> Call ping and report public_mode. Then create a new UTF-8 text file in your execution environment containing a unique random test identifier. Do not add a special probe marker. Compute its byte size and SHA-256 and send that exact file to inspect_file using its native file input. Compare the server's receipt with your local measurement. Do not use pasted contents, base64, a guessed file ID/URL, public hosting, or a manual download/re-upload. If native file input is unavailable, stop and report the specific blocker.

Sources: [file inputs](https://developers.openai.com/plugins/reference),
[authentication](https://developers.openai.com/plugins/build/auth),
[connection workflow](https://developers.openai.com/plugins/deploy/connect-chatgpt).
