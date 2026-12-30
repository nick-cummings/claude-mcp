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
const finding = { severity: 'high', issue: 'Bore center is displaced.', evidence: [source], suggested_fix: 'Remove the translation.' };
const report = { summary: 'Nominal diameter matches.', requirements: [row], findings: [], limitations: [] };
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
      type: 'object', additionalProperties: false, required: ['summary', 'requirements', 'findings', 'limitations'],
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
    ['unknown severity', { findings: [{ ...finding, severity: 'urgent' }] }],
    ['no suggested fix', { findings: [{ ...finding, suggested_fix: undefined }] }],
    ['unsubstantiated finding', { findings: [{ ...finding, evidence: [missing] }] }],
    ['invalid finding reference', { findings: [{ ...finding, evidence: [{ ...source, attachment: 2 }] }] }],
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
      model: 'test', messages: [{ role: 'user', content: 'Review' }], maxTokens: 100, independentReview: true,
    })).rejects.toMatchObject({ code: 'CLAUDE_UNAVAILABLE' });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
