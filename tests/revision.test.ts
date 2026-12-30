import { describe, expect, it, vi } from 'vitest';
import { bindRevision, revisionInputError, revisionSchema, type Revision } from '../src/claude/revision.js';
import { revisionFormat, validateReview } from '../src/claude/review.js';
import { ClaudeProvider } from '../src/claude/provider.js';
import { KEY_A, vaultFixture } from './credentials-fixtures.js';

const files = [{ interpretation: 'text', sha256: 'a'.repeat(64) }, { interpretation: 'text', sha256: 'b'.repeat(64) }] as const;
const base = { version: 'A', attachments: [{ attachment: 1 }] };
const current = { version: 'B', attachments: [{ attachment: 2 }] };
const finding = { id: 'axis', requirement_id: 1, issue: 'Bore offset by 2 mm', counterargument: 'The preview looks centered.' };
const check = { id: 'axis-A', version: 'A', requirement_id: 1, result: 'fail' as const, detail: 'Axis x=2' };
const fixed = { ...check, id: 'axis-B', version: 'B', result: 'pass' as const, detail: 'Axis x=0' };
const revision: Revision = { base, current, prior_findings: [finding], tests: [check, fixed] };
const before = { kind: 'source', attachment: 1, detail: 'x=2' };
const after = { kind: 'source', attachment: 2, detail: 'x=0' };
const test = { kind: 'prompt', attachment: null, detail: 'Independent check axis-B found x=0.' };
const missing = { kind: 'missing', attachment: null, detail: 'No current test.' };
const row = { id: 1, status: 'satisfied', evidence: [after], test_ids: [check.id, fixed.id] };
const resolved = { id: finding.id, requirement_id: 1, status: 'resolved', evidence: [before, after], reason: 'Translation removed.', next_step: null };
const regression = { id: 'diameter', requirement_id: 2, severity: 'high', issue: '5 mm bore', suggested_fix: 'Use d=6', evidence: [{ ...after, detail: 'd=5' }] };
const report = {
  base_version: 'A', current_version: 'B', summary: 'Centered but too small.',
  requirements: [row, { id: 2, status: 'violated', evidence: regression.evidence, test_ids: [] }],
  prior_findings: [resolved], findings: [regression], limitations: [], evidence_requests: [],
};
const validate = (patch: Record<string, unknown> = {}, input = revision) =>
  validateReview(JSON.stringify({ ...report, ...patch }), 'end_turn', 2, files, input);

describe('revision inputs', () => {
  it('binds multiple files by ordinal, verifies optional pins and returns only computed hashes', () => {
    const manifest = { ...revision, base: { ...base, attachments: [{ attachment: 3 }, { attachment: 1, sha256: files[0].sha256.toUpperCase() }] } };
    expect(revisionInputError(manifest, 2, 3)).toBeUndefined();
    expect(bindRevision(manifest, [...files, files[1]])?.base.attachments).toEqual([
      { attachment: 3, sha256: files[1].sha256 }, { attachment: 1, sha256: files[0].sha256 },
    ]);
    expect(bindRevision(manifest, [files[1], files[0], files[1]])).toBeUndefined();
  });

  it.each([
    { base: { ...base, version: ' ' } }, { current: { ...current, attachments: [] } },
    { current: { ...current, attachments: [{ attachment: 2, sha256: 'invalid' }] } },
    { base: { ...base, attachments: [{ attachment: 0 }] } },
    { prior_findings: [{ ...finding, issue: ' ' }] }, { prior_findings: [{ ...finding, counterargument: ' ' }] },
    { prior_findings: [{ ...finding, id: ' padded' }] }, { tests: [{ ...check, detail: '' }] },
    { tests: [{ ...check, result: 'approved' }] }, { tests: [{ ...check, command: 'external' }] },
    { connection_id: 'untrusted' },
  ])('rejects invalid schema %j', patch => {
    expect(revisionSchema.safeParse({ ...revision, ...patch }).success).toBe(false);
  });

  it.each([
    { current: { ...current, version: 'A' } }, { current: { ...current, attachments: [{ attachment: 1 }] } },
    { base: { ...base, attachments: [{ attachment: 3 }] } }, { prior_findings: [finding, finding] },
    { prior_findings: [{ ...finding, requirement_id: 3 }] }, { tests: [check, check] },
    { tests: [{ ...check, version: 'C' }] }, { tests: [{ ...check, requirement_id: 3 }] },
  ])('rejects ambiguous or dangling input references %j', patch => {
    expect(revisionInputError({ ...revision, ...patch }, 2, 2)).toBeTruthy();
  });
});

describe('revision reports', () => {
  it('retains stable IDs, checks and a newly discovered issue without accepting revisions in blind reviews', () => {
    expect(validate()).toEqual({ status: 'valid', report });
    expect(validateReview(JSON.stringify(report), 'end_turn', 2, files).status).toBe('malformed');
    expect(revisionFormat.schema).toMatchObject({ additionalProperties: false, required: expect.arrayContaining(['prior_findings', 'findings']) });
    expect(JSON.stringify(revisionFormat)).not.toContain(finding.counterargument);
  });

  it('accepts a conclusive current test and orders results by ID rather than position', () => {
    expect(validate({ requirements: [report.requirements[1], { ...row, evidence: [test], test_ids: [fixed.id, check.id] }],
      prior_findings: [{ ...resolved, evidence: [test] }] }).status).toBe('valid');
  });

  it('keeps an issue open without duplicating it as a new finding', () => {
    const unresolved = { ...resolved, status: 'open', next_step: 'Center the bore.' };
    expect(validate({ requirements: [{ ...row, status: 'violated' }, report.requirements[1]], prior_findings: [unresolved] },
      { ...revision, tests: [check, { ...fixed, result: 'fail' }] }).status).toBe('valid');
  });

  it('preserves disagreement with a discriminating check and withholds a verdict on conflicting current tests', () => {
    const tests = [{ ...check, version: 'B' }, fixed];
    const conflict = { ...revision, tests };
    const patch = { requirements: [{ ...row, status: 'unverified' }, report.requirements[1]] };
    const disputed = { ...resolved, status: 'disputed', reason: 'The two measurements disagree.', next_step: 'Measure the axis from the same datum.' };
    expect(validate({}, conflict).status).toBe('malformed');
    expect(validate({ ...patch, prior_findings: [disputed] }, conflict).status).toBe('valid');
    expect(validate({ ...patch, prior_findings: [{ ...disputed, next_step: null }] }, conflict).status).toBe('malformed');
    expect(validate({ ...patch, prior_findings: [{ ...disputed, status: 'unverified' }] }, conflict).status).toBe('malformed');
  });

  it('allows insufficient evidence and a targeted M6 request when there is no test', () => {
    expect(validate({
      requirements: [{ ...row, status: 'unverified', evidence: [missing], test_ids: [] }, report.requirements[1]],
      prior_findings: [{ ...resolved, status: 'unverified', reason: 'Missing data', evidence: [missing], next_step: 'Measure the axis.' }],
      evidence_requests: [{ id: 1, requirement_ids: [1], kind: 'measurement', needed: 'Axis location', reason: 'Check center.' }],
    }, { base, current, prior_findings: [finding] }).status).toBe('valid');
  });

  it.each([
    { base_version: 'B' }, { current_version: 'stale' }, { prior_findings: [] }, { prior_findings: [resolved, resolved] },
    { prior_findings: [{ ...resolved, id: 'invented' }] }, { prior_findings: [{ ...resolved, requirement_id: 2 }] },
    { prior_findings: [{ ...resolved, status: 'open', next_step: 'Fix' }] }, { prior_findings: [{ ...resolved, reason: ' ' }] },
    { prior_findings: [{ ...resolved, next_step: ' ' }] }, { prior_findings: [{ ...resolved, next_step: 'Fix' }] },
    { prior_findings: [{ ...resolved, evidence: [before] }] }, { prior_findings: [{ ...resolved, evidence: [missing] }] },
    { prior_findings: [{ ...resolved, evidence: [{ ...after, kind: 'visual_observation' }] }] },
    { findings: [] }, { findings: [regression, regression] }, { findings: [{ ...regression, id: finding.id }] },
    { findings: [{ ...regression, requirement_id: 1 }] }, { findings: [{ ...regression, requirement_id: 3 }] },
    { findings: [{ ...regression, evidence: [before] }] },
  ])('withholds an inconsistent revision report (%#)', patch => {
    const result = validate(patch);
    expect(result.status).toBe('malformed');
    expect(result).not.toHaveProperty('report');
  });

  it.each([{ test_ids: [] }, { test_ids: [check.id, check.id] }, { test_ids: [check.id, 'unknown'] }, { evidence: [before] }])(
    'rejects partial or invented support %j', patch => {
      expect(validate({ requirements: [{ ...row, ...patch }, report.requirements[1]] }).status).toBe('malformed');
    });

  it('does not count base or inconclusive tests as current proof or move tests to other requirements', () => {
    const patch = { prior_findings: [{ ...resolved, evidence: [test] }] };
    expect(validate(patch, { ...revision, tests: [check, { ...fixed, version: 'A' }] }).status).toBe('malformed');
    expect(validate(patch, { ...revision, tests: [check, { ...fixed, result: 'inconclusive' }] }).status).toBe('malformed');
    expect(validate({}, { ...revision, tests: [check, { ...fixed, requirement_id: 2 }] }).status).toBe('malformed');
  });

  it('never retries a billed revision after a provider failure', async () => {
    const { vault } = vaultFixture();
    await vault.save('A', { apiKey: KEY_A });
    const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({ error: { type: 'api_error' } }, { status: 503 }));
    const provider = new ClaudeProvider({ vault, fetch });
    await expect(provider.message('A', { model: 'test', maxTokens: 100, reviewMode: 'revision_review',
      messages: [{ role: 'user', content: 'Compare.' }] })).rejects.toMatchObject({ code: 'CLAUDE_UNAVAILABLE' });
    expect(fetch).toHaveBeenCalledOnce();
  });
});
