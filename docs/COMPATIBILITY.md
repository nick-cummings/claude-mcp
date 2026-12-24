# M0 compatibility report

**Status: server execution pending; native tests BLOCKED on plugin connection.**
See [M0-FILE-TRANSFER.md](M0-FILE-TRANSFER.md) for definitions and evaluation prompts.

## Conclusion

Native transfer of ChatGPT-generated files to this custom MCP server has **not
yet been established**. Server tests, deployment, plugin registration, and native
file transfer must be reported separately. No result below implies Claude API
integration or CAD generation has been implemented.

## Run identity

| Field | Observed value |
| --- | --- |
| Test date/time and timezone | Not recorded |
| Repository commit tested | Not recorded |
| Deployed commit | Not recorded |
| Vercel deployment ID | Not recorded |
| Public endpoint (no credentials) | Not recorded |
| ChatGPT surface/model | Not recorded |
| Authentication/connection result | BLOCKED: browser security prevents opening chatgpt.com for registration. |
| Installed plugin/tool discovery | BLOCKED: user must connect and enable the probe. |
| Fixture manifest/evidence path | Not recorded |

## Server and deployment results

| ID | Check | Status | Evidence / limitation |
| --- | --- | --- | --- |
| S01 | SDK initialize, schemas, ping | NOT RUN | Pending execution. |
| S02 | Single and batch file integrity | NOT RUN | Pending execution. |
| S03 | Auth, expiry, marker, input validation | NOT RUN | Pending execution; this does not validate production OAuth. |
| S04 | Download limits and redacted failures | NOT RUN | Pending execution. |
| S05 | Returned bytes and inline image | NOT RUN | Pending execution. |
| S06 | Deployed HTTPS SDK checks | NOT RUN | Pending deployment and execution. |

## Native ChatGPT results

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

## Measurements and limitations

Populate this section with observed counts, hashes, durations, errors, and exact
paths to nonsecret evidence. Do not insert example values as results. Redact
tokens, signed URLs, user file IDs, private content, and raw request logs.

- **Anthropic API usage:** No calls are required by this probe; record actual usage.
- **Persistence:** The probe is designed to inspect synthetic inputs without retaining them.
- **Interpretation:** SDK success establishes server behavior only. A clickable output
  link establishes link delivery only, unless subsequent byte retrieval was observed.
- **Account limits:** A missing connection or untested surface is not a failed file transfer.
- **Temporary public test mode:** At most seven days via `PROBE_PUBLIC_TEST_UNTIL`;
  anonymous inputs must contain `CLAUDE_MCP_PROBE_V1` in their first 1,024 bytes.
  This marker is not authentication. Use synthetic files only; no Anthropic key,
  private designs, or persistent data. Default bearer mode remains fail closed.
- **Production auth:** ChatGPT requires a supported OAuth flow for authenticated
  integration; custom API-key auth is unsupported. This remains an M1 requirement.

## Next action

Record server/deployment tests. The user then connects the deployed temporary
probe from Plugins → plus → Add custom MCP server with authentication **None**,
installs it, and enables it in a fresh chat. Run the marked synthetic-file prompts
before test-mode expiration. The current browser restriction must not be bypassed.

Sources: [file inputs](https://developers.openai.com/plugins/reference),
[authentication](https://developers.openai.com/plugins/build/auth),
[connection workflow](https://developers.openai.com/plugins/deploy/connect-chatgpt).
