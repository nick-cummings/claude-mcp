# M5 context, caching and cost estimates

Use `list_claude_models` to check the connection's available IDs and input and
output limits. Each model's `capabilities` includes `imageInput` and
`structuredOutputs` from the Models API and `minimumCacheTokens` from the
published caching table. A null field means unknown. For an independent
review choose a model that supports structured outputs.

## Plan and send a request

Pass the following arguments to `estimate_claude_request` to check the input
count and cost scenarios. Then send them to `ask_claude` when you want a
billed answer. The estimate is optional. Neither tool changes the model,
trims inputs, or reduces your chosen output budget.

```json
{
  "model": "claude-haiku-5-5",
  "max_output_tokens": 256,
  "context": "All dimensions are in mm. The box and lid share a 2 mm pin.",
  "messages": [{ "role": "user", "content": "What measurements would let you check hinge clearance?" }],
  "cache": "off"
}
```

- `context` is reference text on the last user turn, before any file blocks
  and the question. In independent review, supply neutral facts and use
  `prompt` evidence with a null attachment for those facts. Use discussion
  for a prior opinion or explicit message history.
- The relay stores no project state. Re-send relevant context, history and
  files every time. The estimate downloads and prepares the same authorized
  files, returns their receipts, and sends the prepared prompt to Anthropic.
  Only `ask_claude` accepts `output_file`.
- Enable provider caching with `cache: "5m"` or `cache: "1h"` for repeated
  requests with a long common prefix. The default is `off`. Context, files and
  caching require a final user message. The breakpoint covers the system
  instructions, earlier turns, context and files, leaving the final question
  and review criteria free to change. With neither context nor files, the
  breakpoint includes the question for exact repeats.
- Anthropic manages the temporary cache in its workspace. Connections using
  the same Anthropic workspace can share matching prefixes there. Keep the
  same model, prefix, file order, names and content. Writes cost extra.
  Requests below the model minimum may succeed with no caching. There is no
  automatic warm-up, fallback request or retry of cache-enabled generation.

## Interpret the numbers

The estimate uses Anthropic token counting on the full prompt and, when the
cache boundary precedes the question, once more on the prefix. Counting does
not generate a message or fill a cache. Counts include framing and can differ
slightly from actual usage. Prefix tokens are bounded by the full count.
`estimate.cache.eligible` compares this estimate to the published minimum.
It cannot tell whether the provider has a matching entry.

`estimate.pricing` compares `uncached`, `cold` (write) and `warm` (read).
Each includes the estimated input cost plus the **entire** output budget,
which defaults to the published model maximum if omitted. For a short prompt
like the example, or when caching is off, cold and warm are null. If the
price is unknown, pricing is null and the token estimate remains available.
An estimate gives neither an invoice nor a spending guarantee.

In an answer, `usage` reports ordinary input, cache creation, cache reads and
output separately. `cache.totalInputTokens` sums the first three. Check
`cache.result` for `write`, `read`, `read_and_write` or `none`. The
`cost` estimate uses the returned model, each input category at its own rate,
and actual output once, including any hidden reasoning tokens. Cache write
rates use the reported duration breakdown when present and the requested
duration otherwise. Unknown prices or inconsistent counts yield
`cost.status: "unavailable"` without losing the answer.

[Rates and minimums](../src/claude/pricing.ts) are a 2026-12-30 snapshot of
standard global direct API list prices in USD per million tokens. They
exclude account discounts, credits, taxes and special service tiers.
Update exact model IDs, rates, thresholds, date and tests together. Compare
against Anthropic's [pricing](https://platform.claude.com/docs/en/about-claude/pricing),
[prompt caching](https://platform.claude.com/docs/en/build-with-claude/prompt-caching),
[token counting](https://platform.claude.com/docs/en/build-with-claude/token-counting)
and [Models API](https://platform.claude.com/docs/en/api/models/list).

## Production check

Verify the deployed SHA, version and callable schema. Use a fresh synthetic
reference longer than the model minimum, a short question and a small explicit
output budget. Count first, then send two sequential requests with the same
prefix inside five minutes. Compare measured writes and reads, total input,
actual output and recomputed USD against the projections. A second successful
answer alone does not prove a hit. Record the final connection status.
