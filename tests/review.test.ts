import { describe, expect, it, vi } from 'vitest';
import { reviewFormat, reviewQuestion, validateReview } from '../src/claude/review.js';
import { ClaudeProvider } from '../src/claude/provider.js';
import { KEY_A, vaultFixture } from './credentials-fixtures.js';

const files = [{ interpretation: 'text' }, { interpretation: 'image' }, { interpretation: 'binary_stl_summary' }] as const;
const source = { kind: 'source', attachment: 1, detail: 'cylinder(d=6)' };
const visual = { kind: 'visual_observation', attachment: 2, detail: 'An opening is visible.' };
const bounds = { kind: 'stl_summary', attachment: 3, detail: 'The outer bounds span 20 units.' };
const missing = { kind: 'missing', attachment: null, detail: 'No printed part measurements.' };
const row = { id: 1, status: 'satisfied', evidence: [source] };
const finding = { requirement_id: 1, severity: 'high', issue: 'Bore center is displaced.', evidence: [source], suggested_fix: 'Remove the translation.' };
const report = { summary: 'Nominal diameter matches.', requirements: [row], findings: [], limitations: [], evidence_requests: [] };
const violation = { ...report, requirements: [{ ...row, status: 'violated' }], findings: [finding] };
const validate = (value: unknown, count = 1) => validateReview(JSON.stringify(value), 'end_turn', count, files);

describe('independent review validation', () => {
  it('distinguishes observed appearance, measured bounds, source and unknowns by input order', () => {
    const value = {
      ...report, requirements: [
        { ...row, id: 2, status: 'unverified', evidence: [visual, bounds, missing] }, row,
      ], limitations: ['Print tolerance cannot be assessed.'],
    };
    expect(validate(value, 2)).toEqual({ status: 'valid', report: value });
    expect(JSON.parse(reviewQuestion('Check it.', ['Diameter', 'Tolerance'], files))).toEqual({
      question: 'Check it.', requirements: [{ id: 1, requirement: 'Diameter' }, { id: 2, requirement: 'Tolerance' }],
      attachments: [{ attachment: 1, kind: 'source' }, { attachment: 2, kind: 'visual_observation' }, { attachment: 3, kind: 'stl_summary' }],
    });
    expect(reviewFormat).toMatchObject({ type: 'json_schema', schema: {
      type: 'object', additionalProperties: false, required: ['summary', 'requirements', 'findings', 'limitations', 'evidence_requests'],
    } });
  });

  it('accepts evidence supplied inline without requiring attachments', () => {
    const value = { ...report, requirements: [{ ...row, evidence: [{ ...source, kind: 'prompt', attachment: null }] }] };
    expect(validateReview(JSON.stringify(value), 'stop_sequence', 1, [])).toEqual({ status: 'valid', report: value });
  });

  it.each(['max_tokens', 'model_context_window_exceeded', 'refusal', 'pause_turn', 'tool_use', 'unknown', null])(
    'does not trust partial results for %s even if a whole JSON object was emitted', reason => {
      for (const text of [JSON.stringify(report), '{"summary":']) {
        const result = validateReview(text, reason, 1, files);
        expect(result.status).toBe('incomplete');
        expect(result).not.toHaveProperty('report');
      }
    },
  );

  it('reports failed schema enforcement and invalid JSON without exposing parse details', () => {
    const failure = validateReview(JSON.stringify(report), 'schema_enforcement_failed', 1, files);
    expect(failure.status).toBe('malformed');
    for (const text of ['', 'null', '{}{}', 'Unexpected synthetic canary text', '~~~json\n{}\n~~~']) {
      const result = validateReview(text, 'end_turn', 1, files);
      expect(result.status).toBe('malformed');
      expect(JSON.stringify(result)).not.toContain('canary');
    }
  });

  it.each([
    ['missing summary', { summary: undefined }], ['empty summary', { summary: '  ' }],
    ['unknown field', { debug: true }], ['no limitations field', { limitations: undefined }],
    ['blank limitation', { limitations: [''] }], ['no findings field', { findings: undefined }],
    ['empty requirements', { requirements: [] }], ['wrong id', { requirements: [{ ...row, id: 2 }] }],
    ['invalid verdict', { requirements: [{ ...row, status: 'passed' }] }],
    ['empty evidence', { requirements: [{ ...row, evidence: [] }] }],
    ['missing as proof', { requirements: [{ ...row, evidence: [missing] }] }],
  ] as const)('rejects %s', (_, patch) => {
    const result = validate({ ...report, ...patch });
    expect(result.status).toBe('malformed');
    expect(result).not.toHaveProperty('report');
  });

  it('requires exact coverage without repeated requirement IDs', () => {
    expect(validate(report, 2).status).toBe('malformed');
    expect(validate({ ...report, requirements: [row, row] }, 2).status).toBe('malformed');
  });

  it('links independent findings by requirement ID even when verdict rows are reordered', () => {
    const value = { ...violation, requirements: [{ ...row, id: 2 }, ...violation.requirements] };
    expect(validate(value, 2)).toEqual({ status: 'valid', report: value });
    expect(reviewFormat.schema).toMatchObject({ properties: { findings: { items: {
      required: expect.arrayContaining(['requirement_id']), additionalProperties: false,
    } } } });
  });

  it.each(['satisfied', 'unverified'])('rejects a finding linked to a %s requirement', status => {
    const value = { ...violation, requirements: [{ ...row, status }, { ...row, id: 2, status: 'violated' }] };
    expect(validate(value, 2)).toEqual({ status: 'malformed', reason: expect.stringContaining('violated') });
  });

  it.each([
    ['missing requirement', { requirement_id: undefined }], ['unknown requirement', { requirement_id: 2 }],
    ['zero requirement', { requirement_id: 0 }], ['fractional requirement', { requirement_id: 1.5 }],
    ['string requirement', { requirement_id: '1' }], ['model-assigned ID', { id: 'invented' }],
    ['unknown severity', { severity: 'urgent' }], ['no suggested fix', { suggested_fix: undefined }],
    ['unsubstantiated finding', { evidence: [missing] }],
    ['invalid finding reference', { evidence: [{ ...source, attachment: 2 }] }],
  ] as const)('rejects a finding with %s', (_, patch) => {
    const value = { ...violation, findings: [{ ...finding, ...patch }] };
    expect(validate(value)).toEqual({ status: 'malformed', reason: expect.any(String) });
  });

  it.each([
    { attachment: 0 }, { attachment: 1.5 }, { attachment: '1' }, { attachment: 4 }, { attachment: null },
    { attachment: 2 }, { attachment: 3 }, { kind: 'prompt' }, { kind: 'visual_observation' },
    { kind: 'missing' }, { kind: 'stl_summary' }, { detail: '\n' }, { file_id: 'invented' },
  ])('rejects invalid evidence %j', patch => {
    const evidence = [{ ...source, ...patch }];
    expect(validate({ ...report, requirements: [{ ...row, evidence }] }).status).toBe('malformed');
  });

  it('does not retry a retryable Messages error on a billed review', async () => {
    const { vault } = vaultFixture();
    await vault.save('A', { apiKey: KEY_A });
    const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({ error: { type: 'api_error' } }, { status: 500 }));
    const provider = new ClaudeProvider({ vault, fetch });
    await expect(provider.message('A', {
      model: 'test', messages: [{ role: 'user', content: 'Review' }], maxTokens: 100, reviewMode: 'independent_review',
    })).rejects.toMatchObject({ code: 'CLAUDE_UNAVAILABLE' });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

describe('missing evidence requests', () => {
  const unknown = { id: 1, status: 'unverified', evidence: [missing] };
  const request = { id: 7, requirement_ids: [1], kind: 'measurement', needed: 'Printed bore diameter in mm', reason: 'Check physical fit.' };
  const pending = { ...report, requirements: [unknown], evidence_requests: [request] };

  it('publishes only descriptive fields in the structured output contract', () => {
    expect(reviewFormat.schema).toMatchObject({ properties: { evidence_requests: {
      type: 'array', items: { additionalProperties: false, required: ['id', 'requirement_ids', 'kind', 'needed', 'reason'] },
    } } });
  });

  it.each(['clarification', 'measurement', 'source', 'image', 'stl_summary'])('accepts a %s request with a report-local ID', kind => {
    const value = { ...pending, evidence_requests: [{ ...request, kind }] };
    expect(validate(value)).toEqual({ status: 'valid', report: value });
  });

  it('supports shared evidence and multiple independent needs without relying on array order', () => {
    const value = {
      ...pending, requirements: [{ ...unknown, id: 2 }, { ...row, id: 3 }, unknown],
      evidence_requests: [{ ...request, requirement_ids: [2, 1] },
        { id: 2, kind: 'source', requirement_ids: [2], needed: 'Bore definition', reason: 'Compare nominal size.' }],
    };
    expect(validate(value, 3)).toEqual({ status: 'valid', report: value });
  });

  it('permits unverified requirements with no actionable request, without inventing one', () => {
    const value = { ...pending, limitations: ['Measurement unavailable.'], evidence_requests: [] };
    expect(validate(value)).toEqual({ status: 'valid', report: value });
    expect(validate({ ...value, evidence_requests: undefined }).status).toBe('malformed');
  });

  it.each([
    { id: 0 }, { id: 2.5 }, { id: '1' }, { id: Number.MAX_SAFE_INTEGER + 1 },
    { requirement_ids: [] }, { requirement_ids: [1, 1] }, { requirement_ids: [1, 2] },
    { requirement_ids: [0] }, { requirement_ids: [1.5] }, { requirement_ids: ['1'] },
    { needed: '  ' }, { reason: '' }, { reason: null }, { kind: 'run_command' },
    { kind: 'credentials' }, { url: 'https://example.invalid' }, { file_id: 'invented' },
    { action: 'fetch' }, { approved: true }, { attachment: 1 },
  ])('rejects malformed or executable fields %j', patch => {
    const result = validate({ ...pending, evidence_requests: [{ ...request, ...patch }] });
    expect(result).toMatchObject({ status: 'malformed' });
    expect(result).not.toHaveProperty('report');
  });

  it.each(['satisfied', 'violated'])('rejects a mixed request that also targets a %s criterion', status => {
    expect(validate({ ...pending, requirements: [unknown, { ...row, id: 2, status }],
      evidence_requests: [{ ...request, requirement_ids: [1, 2] }] }, 2).status).toBe('malformed');
  });

  it('rejects duplicate request IDs even for disjoint targets', () => {
    expect(validate({ ...pending, requirements: [unknown, { ...unknown, id: 2 }],
      evidence_requests: [request, { ...request, requirement_ids: [2] }] }, 2).status).toBe('malformed');
  });

  it('does not return an actionable request for truncated JSON even when it parses', () => {
    expect(validateReview(JSON.stringify(pending), 'max_tokens', 1, files)).toEqual({
      status: 'incomplete', reason: expect.any(String),
    });
  });
});
