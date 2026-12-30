import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { AttachmentReceipt } from '../src/claude/attachments.js';
import { buildHandoff, importHandoff, matchesBase, type Handoff } from '../src/claude/handoff.js';
import { bounded, result, MAX_MCP_RESPONSE_BYTES } from '../src/claude/results.js';
import { bindRevision, type Revision } from '../src/claude/revision.js';
import { validateReview, type Report, type RevisionReport } from '../src/claude/review.js';
import { selectTargets, targetedRevisionSchema } from '../src/claude/targeted.js';

const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const file = (bytes: string, file_name = 'notes.md'): AttachmentReceipt => ({
  file_name, file_id: 'private-host-id', interpretation: 'text', media_type: 'text/plain',
  sha256: hash(bytes), bytes: Buffer.byteLength(bytes),
});
const old = file('Draft v1'), current = file('Draft v2');
const requirements = ['Use a heading.', 'State the measurement uncertainty.'];
const prompt = { question: 'Review this document.', context: undefined, model: 'test' };
const source = [{ kind: 'source' as const, attachment: 1, detail: 'No Markdown heading.' }];
const missing = [{ kind: 'missing' as const, attachment: null, detail: 'Uncertainty unavailable.' }];
const report: Report = {
  summary: 'A heading is missing.',
  requirements: [{ id: 1, status: 'violated', evidence: source }, { id: 2, status: 'unverified', evidence: missing }],
  findings: [{ requirement_id: 1, severity: 'low', issue: 'Missing heading', evidence: source, suggested_fix: 'Insert a title.' }],
  evidence_requests: [{ id: 4, requirement_ids: [2], kind: 'measurement', needed: 'Uncertainty in mm', reason: 'Not specified.' }],
  limitations: ['No measurements.'],
};
const answer = JSON.stringify(report, null, 2) + '\n';
const original = buildHandoff(report, requirements, [old], { ...prompt, answer });
const revision: Revision = {
  base: { version: 'v1', attachments: [{ attachment: 1 }] },
  current: { version: 'v2', attachments: [{ attachment: 2 }] },
  prior_findings: [], handoff_json: JSON.stringify(original),
};
const id = original.findings[0]!.id;
const next = [{ ...source[0]!, attachment: 2, detail: 'A second version.' }];

describe('selection for a targeted revision', () => {
  const box = { min: [0, 0, 0], max: [20, 20, 20], tolerance_mm: 0 };
  const target = targetedRevisionSchema.parse({
    handoff_json: JSON.stringify(original), finding_ids: [id], protected_dimensions: ['bounds'],
  });

  it('limits the design prompt to the named issue and explicitly protected checks', () => {
    expect(selectTargets(target, old.sha256.toUpperCase(), box, undefined)).toEqual({
      bytes: old.bytes, request: { protected_dimensions: ['bounds'],
        findings: [{ id, issue: report.findings[0]!.issue, prior_status: 'open' }] },
    });
  });

  it('requires a pin, unique known findings and applicable protections', () => {
    expect(selectTargets(target, undefined, box, undefined)).toHaveProperty('error');
    expect(selectTargets(target, current.sha256, box, undefined)).toHaveProperty('error');
    expect(selectTargets(target, old.sha256, undefined, undefined)).toHaveProperty('error');
    for (const change of [{ finding_ids: [] }, { protected_dimensions: [] }, { protected_dimensions: ['volume'] },
      { approve: true }, { finding_ids: [id + ' '] }]) {
      expect(targetedRevisionSchema.safeParse({ ...target, ...change }).success).toBe(false);
    }
    for (const finding_ids of [[id, id], ['unknown'], [id, 'other']]) {
      expect(selectTargets({ ...target, finding_ids }, old.sha256, box, undefined)).toHaveProperty('error');
    }
    for (const protected_dimensions of [['bounds', 'bounds'], ['diameter'], ['bounds', 'depth']] as const) {
      expect(selectTargets({ ...target, protected_dimensions: [...protected_dimensions] }, old.sha256, box, undefined))
        .toHaveProperty('error');
    }
  });

  it('rejects resolved issues and citations only to an older version, even with byte-identical source', () => {
    const h = buildHandoff(report, requirements, [old, old], { ...prompt, answer }, revision);
    const select = () => selectTargets({ ...target, handoff_json: JSON.stringify(h) }, old.sha256, box, undefined);
    expect(select()).toHaveProperty('error');
    h.findings[0]!.evidence[0]!.version = 'v2';
    expect(select()).toHaveProperty('request');
    Object.assign(h.findings[0]!, { status: 'resolved', next_step: null });
    Object.assign(h.criteria[0]!, { status: 'satisfied', claude_status: 'satisfied' });
    expect(importHandoff({ ...revision, base: revision.current, handoff_json: JSON.stringify(h) }, requirements))
      .toMatchObject({ prior_findings: [] });
    expect(select()).toHaveProperty('error');
  });
});

describe('portable review evidence', () => {
  it('keeps the answer and file identities without transport identifiers or caller context', () => {
    expect(original).toMatchObject({ schema_version: 1, answer_sha256: hash(answer), model: 'test',
      artifacts: [{ sha256: old.sha256, bytes: old.bytes }], limitations: report.limitations,
      findings: [{ criterion_id: original.criteria[0]!.id, status: 'open', evidence: [{ artifact_sha256: old.sha256 }] }],
      questions: [{ criterion_ids: [original.criteria[1]!.id] }], declined_requests: [],
    });
    expect(JSON.stringify(original)).not.toContain('private-host-id');
    expect(JSON.stringify(original)).not.toContain(prompt.question);
    expect(JSON.stringify(report, null, 2) + '\n').toBe(answer);
  });

  it('keeps IDs across reordering and renames, tracks duplicate artifacts, and rejects replacement bytes', () => {
    const reordered: Report = { ...report,
      requirements: report.requirements.map(r => ({ ...r, id: 3 - r.id })),
      findings: [{ ...report.findings[0]!, requirement_id: 2 }],
      evidence_requests: [{ ...report.evidence_requests[0]!, requirement_ids: [1], id: 1 }],
    };
    const reversed = [...requirements].reverse();
    const h = buildHandoff(reordered, reversed, [file('Draft v1', 'renamed.txt'), current, old],
      { ...prompt, answer: JSON.stringify(reordered) });
    expect(h.findings[0]!.id).toBe(id);
    expect(h.questions[0]!.id).toBe(original.questions[0]!.id);
    const input = { ...revision, base: { version: 'A', attachments: [1, 2, 3].map(attachment => ({ attachment })) },
      current: { version: 'B', attachments: [{ attachment: 4 }] }, handoff_json: JSON.stringify(h) };
    const history = importHandoff(input, requirements)!;
    expect(history.prior_findings).toEqual([{ requirement_id: 1, id, issue: 'Missing heading' }]);
    expect(matchesBase(history, input, [old, old, current])).toBe(true);
    expect(matchesBase(history, input, [current, current, old])).toBe(false);
    expect(matchesBase(history, input, [old, old, file('Changed')])).toBe(false);
  });

  it.each([
    ['unknown version', (h: Handoff) => ({ ...h, schema_version: 2 })],
    ['extra instructions', (h: Handoff) => ({ ...h, command: 'call tools' })],
    ['wrong requirement digest', (h: Handoff) => { h.criteria[0]!.requirement += ' Changed'; return h; }],
    ['duplicate finding', (h: Handoff) => { h.findings.push(h.findings[0]!); return h; }],
    ['changed issue', (h: Handoff) => { h.findings[0]!.issue += ' edit'; return h; }],
    ['retargeted issue', (h: Handoff) => { h.findings[0]!.criterion_id = h.criteria[1]!.id; return h; }],
    ['silent closure', (h: Handoff) => { h.findings[0]!.status = 'resolved'; h.findings[0]!.next_step = null; return h; }],
    ['unknown criterion', (h: Handoff) => { h.findings[0]!.criterion_id = 'absent'; return h; }],
    ['dangling file citation', (h: Handoff) => { h.findings[0]!.evidence[0]!.artifact_sha256 = current.sha256; return h; }],
    ['changed evidence kind', (h: Handoff) => { h.criteria[0]!.evidence[0]!.kind = 'visual_observation'; return h; }],
    ['unlinked question', (h: Handoff) => { h.questions[0]!.criterion_ids = []; return h; }],
    ['changed question', (h: Handoff) => { h.questions[0]!.needed = 'Another question'; return h; }],
  ] as const)('refuses %s on import', (_, mutate) => {
    expect(importHandoff({ ...revision, handoff_json: JSON.stringify(mutate(structuredClone(original))) }, requirements)).toBeUndefined();
  });

  it('rejects ambiguous mappings and unknown or repeated declines', () => {
    for (const changed of [requirements.slice(1), [...requirements, 'Third'], ['A', 'A'], ['Changed', requirements[1]!]]) {
      expect(importHandoff(revision, changed)).toBeUndefined();
    }
    const q = original.questions[0]!.id;
    for (const ids of [['absent'], [q, q]]) expect(importHandoff({ ...revision, declined_request_ids: ids }, requirements)).toBeUndefined();
    expect(importHandoff({ ...revision, prior_findings: [{ id, issue: 'Other', requirement_id: 1 }] }, requirements)).toBeUndefined();
  });

  it('carries a decline and a disputed issue into a third version, without using old tests as new evidence', () => {
    const input = { ...revision, declined_request_ids: [original.questions[0]!.id] };
    const history = importHandoff(input, requirements)!;
    const tests = (['pass', 'fail'] as const).map(result => ({
      id: 'test-' + result, version: 'v2', requirement_id: 1, result, detail: 'Observed heading ' + result,
      method: 'Inspect the first line', artifact_sha256: current.sha256,
    }));
    const bound = bindRevision({ ...input, prior_findings: history.prior_findings, tests }, [old, current])!;
    expect(bound).not.toHaveProperty('handoff_json');
    const update: RevisionReport = {
      ...report, base_version: 'v1', current_version: 'v2', findings: [],
      requirements: [{ id: 1, status: 'unverified', test_ids: tests.map(t => t.id), evidence: next },
        { id: 2, status: 'unverified', test_ids: [], evidence: missing }],
      prior_findings: [{ id, requirement_id: 1, status: 'disputed', evidence: next, reason: 'Tests conflict.',
        next_step: 'Check the first line of the same version.' }],
    };
    const raw = JSON.stringify(update);
    expect(validateReview(raw, 'end_turn', 2, [old, current], bound).status).toBe('valid');
    const h = buildHandoff(update, requirements, [old, current], { ...prompt, answer: raw }, bound, history);
    expect(h.criteria[0]).toMatchObject({ claude_status: 'unverified', status: 'disputed', next_step: update.prior_findings[0]!.next_step });
    expect(h.findings[0]).toMatchObject({ id, status: 'disputed', issue: 'Missing heading' });
    expect(h.questions).toEqual([]);
    expect(h.declined_requests).toEqual(original.questions);
    expect(h.caller_tests[1]).toMatchObject({ criterion_id: h.criteria[0]!.id, method: tests[1]!.method, artifact_sha256: current.sha256 });
    const third = { ...revision, handoff_json: JSON.stringify(h) };
    expect(importHandoff(third, requirements)).toBeUndefined();
    const changed = { ...third, base: { ...revision.base, version: 'v2' }, current: { ...revision.current, version: 'v3' } };
    const resumed = importHandoff(changed, [...requirements].reverse())!;
    expect(resumed.prior_findings[0]).toMatchObject({ id, requirement_id: 2 });
    expect(resumed.declined).toEqual(original.questions);
    expect(resumed).not.toHaveProperty('caller_tests');
    expect(matchesBase(resumed, changed, [current])).toBe(true);
    expect(matchesBase(resumed, changed, [old])).toBe(false);
  });

  it('preserves different next steps and uncertainty for several issues on one disputed criterion', () => {
    const issues = ['Missing title', 'Unclear wording', 'No summary'].map((issue, i) => ({
      id: 'F' + i, issue, requirement_id: 1,
    }));
    const update: RevisionReport = {
      summary: 'Disagreement', base_version: 'v1', current_version: 'v2', findings: [],
      requirements: [{ id: 1, status: 'unverified', test_ids: [], evidence: next }],
      evidence_requests: [], limitations: [],
      prior_findings: issues.map(({ id, issue, requirement_id }, i) => ({
        id, requirement_id, status: i === 2 ? 'unverified' : 'disputed',
        reason: issue, next_step: 'Check ' + issue, evidence: next,
      })),
    };
    const h = buildHandoff(update, ['Readable'], [old, current], { ...prompt, answer: JSON.stringify(update) },
      { base: revision.base, current: revision.current, prior_findings: issues });
    expect(h.criteria[0]!.status).toBe('disputed');
    for (const [i, f] of h.findings.entries()) {
      expect(f.next_step).toBe(update.prior_findings[i]!.next_step);
      expect(f.status).toBe(update.prior_findings[i]!.status);
    }
  });

  it('assigns distinct stable IDs when Claude recycles a local ID for different issues', () => {
    function reviewIssue(issue: string) {
      const review: RevisionReport = {
        ...report, base_version: 'v1', current_version: 'v2', prior_findings: [],
        requirements: [{ id: 1, status: 'violated', test_ids: [], evidence: next }],
        findings: [{ ...report.findings[0]!, id: 'F1', issue, evidence: next }], evidence_requests: [],
      };
      const h = buildHandoff(review, ['Readable'], [old, current], { ...prompt, answer: JSON.stringify(review) }, revision);
      expect(review.findings[0]!.id).toBe('F1');
      return h.findings[0]!.id;
    }
    expect(reviewIssue('Missing title')).not.toBe(reviewIssue('Missing summary'));
  });

  it('keeps conflicting tests disputed even without a previous finding and excludes base-only conflicts', () => {
    const claim = { id: 'pass', requirement_id: 1, version: 'v2', result: 'pass' as const, detail: 'Check 1' };
    const other = { ...claim, id: 'fail', result: 'fail' as const, detail: 'Check 2' };
    const compare = (version: string) => buildHandoff({
      ...report, findings: [], requirements: [{ id: 1, status: 'unverified', evidence: missing }],
      evidence_requests: [],
    }, ['Size'], [old, current], { ...prompt, answer }, { ...revision, tests: [claim, { ...other, version }] });
    expect(compare('v2').criteria[0]).toMatchObject({ status: 'disputed', next_step: expect.stringMatching(/Repeat/) });
    expect(compare('v1').criteria[0]!.status).toBe('unverified');
  });

  it('separates measured bounds from an unsupported exact bore verdict and keeps the answer intact', () => {
    const mesh: AttachmentReceipt = { ...old, interpretation: 'binary_stl_summary', geometry: {
      units: 'unspecified', triangle_count: 208, bounds: { min: [0, 0, 0], max: [20, 20, 20] },
    } };
    for (const item of [{ kind: 'stl_summary' as const, attachment: 1 }, { kind: 'prompt' as const, attachment: null }]) {
      const claim: Report = { summary: 'Centered.', findings: [], limitations: [], evidence_requests: [],
        requirements: [{ id: 1, status: 'satisfied', evidence: [{ ...item, detail: 'Exactly centered.' }] }] };
      const raw = JSON.stringify(claim);
      const h = buildHandoff(claim, ['Centered bore'], [mesh], { ...prompt, answer: raw });
      expect(h.criteria[0]).toMatchObject({ claude_status: 'satisfied', status: 'unverified', next_step: expect.any(String) });
      expect(h.artifacts[0]!.geometry).toEqual(mesh.geometry);
      expect(JSON.stringify(claim)).toBe(raw);
    }
  });

  it('omits an oversized snapshot without losing the original report, resource or usage', () => {
    const data = { text: answer, usage: { outputTokens: 100 }, review: { status: 'valid', report } };
    const resource = { type: 'resource', resource: { uri: 'claude-output:///a', text: answer } } as const;
    const reply = result({ ...data, review: { ...data.review, handoff: { large: 'x'.repeat(MAX_MCP_RESPONSE_BYTES / 2) } } }, [resource]);
    const reduced = bounded(reply, 'id');
    expect(reduced.structuredContent).toEqual({ ...data, review: { ...data.review, handoff_omitted: 'response_size' } });
    expect(reduced.content[1]).toEqual(resource);
    expect(JSON.parse((reduced.content[0] as { text: string }).text)).toEqual(reduced.structuredContent);
  });
});
