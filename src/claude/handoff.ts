import { z } from 'zod';
import { sha256 } from '../fixtures.js';
import type { AttachmentReceipt } from './attachments.js';
import { identifier, type Revision } from './revision.js';
import type { Report, RevisionReport } from './review.js';

// This object is a portable snapshot, not authenticated history. A caller
// may edit it. Never grant its claims the authority of a fresh measurement.
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const text = z.string().refine(s => Boolean(s.trim()));
const verdict = z.enum(['satisfied', 'violated', 'unverified']);
const evidence = z.array(z.strictObject({
  kind: z.enum(['source', 'visual_observation', 'stl_summary', 'prompt', 'missing']),
  artifact_sha256: digest.nullable(), version: identifier.nullable(), detail: text,
})).min(1);
const point = z.array(z.number()).length(3);
const artifact = z.strictObject({
  version: identifier.nullable(), sha256: digest, bytes: z.int().nonnegative(),
  interpretation: z.enum(['text', 'image', 'binary_stl_summary']),
  geometry: z.strictObject({
    units: z.literal('unspecified'), triangle_count: z.int().nonnegative(),
    bounds: z.strictObject({ min: point, max: point }).nullable(),
  }).optional(),
});
const question = z.strictObject({
  id: identifier, criterion_ids: z.array(identifier).min(1),
  kind: z.enum(['clarification', 'measurement', 'source', 'image', 'stl_summary']),
  needed: text, reason: text,
});
const finding = z.strictObject({
  id: identifier, criterion_id: identifier, issue: text, binding_sha256: digest, evidence,
  status: z.enum(['resolved', 'open', 'disputed', 'unverified']),
  next_step: text.nullable(), reason: text.optional(),
  severity: z.enum(['low', 'medium', 'high', 'critical']).optional(),
});
const handoffSchema = z.strictObject({
  schema_version: z.literal(1),
  base_version: identifier.nullable(), current_version: identifier.nullable(),
  answer_sha256: digest, prompt_sha256: digest, model: text,
  artifacts: z.array(artifact),
  criteria: z.array(z.strictObject({
    id: identifier, requirement: text, claude_status: verdict,
    status: verdict.or(z.literal('disputed')), next_step: text.nullable(), evidence,
  })).min(1),
  findings: z.array(finding),
  caller_tests: z.array(z.strictObject({
    id: identifier, version: identifier, criterion_id: identifier,
    method: text.nullable(), artifact_sha256: digest.nullable(),
    result: z.enum(['pass', 'fail', 'inconclusive']), detail: text,
  })),
  questions: z.array(question), declined_requests: z.array(question), limitations: z.array(text),
});
export type Handoff = z.infer<typeof handoffSchema>;
type Question = z.infer<typeof question>;
type Finding = z.infer<typeof finding>;
type Evidence = Report['requirements'][number]['evidence'];

const hash = (value: string) => sha256(Buffer.from(value));
const key = (prefix: string, ...parts: unknown[]) => prefix + '-' + hash(JSON.stringify(parts)).slice(0, 24);
const criterionId = (requirement: string) => key('c', requirement);
// Also protect the link for legacy, caller-chosen M7 IDs against accidental edits.
const binding = (id: string, criterion: string, issue: string) => hash(JSON.stringify([id, criterion, issue]));
const questionId = (q: Omit<Question, 'id'>) => key('q', q.kind, [...q.criterion_ids].sort(), q.needed.trim());
const unique = (ids: string[]) => new Set(ids).size === ids.length;
const refKey = (version: string | null, sha: string) => JSON.stringify([version, sha]);
const evidenceKinds = { text: 'source', image: 'visual_observation', binary_stl_summary: 'stl_summary' } as const;

function validLinks(h: Handoff) {
  const ids = new Map(h.criteria.map(c => [c.id, c]));
  if (ids.size !== h.criteria.length || h.criteria.some(c => c.id !== criterionId(c.requirement))) return false;
  if ((h.base_version === null) !== (h.current_version === null) ||
      (h.base_version !== null && h.base_version === h.current_version)) return false;
  const files = new Map<string, string>();
  for (const a of h.artifacts) {
    if (a.version !== h.current_version && a.version !== h.base_version) return false;
    if (!!a.geometry !== (a.interpretation === 'binary_stl_summary')) return false;
    files.set(refKey(a.version, a.sha256), evidenceKinds[a.interpretation]);
  }
  for (const item of [...h.criteria, ...h.findings]) {
    for (const e of item.evidence) {
      if (e.kind === 'prompt' || e.kind === 'missing') {
        if (e.artifact_sha256 !== null || e.version !== null) return false;
      } else if (!e.artifact_sha256 || files.get(refKey(e.version, e.artifact_sha256)) !== e.kind) return false;
    }
  }
  for (const f of h.findings) {
    const criterion = ids.get(f.criterion_id);
    if (!criterion || f.binding_sha256 !== binding(f.id, f.criterion_id, f.issue)) return false;
    if ((f.status === 'resolved') !== (f.next_step === null)) return false;
    if (f.status === 'resolved' && (criterion.status !== 'satisfied' || criterion.claude_status !== 'satisfied')) return false;
    if (f.status === 'open' && criterion.status !== 'violated') return false;
    if (f.status === 'disputed' && criterion.status !== 'disputed') return false;
    if (h.current_version === null && criterion.claude_status !== 'violated') return false;
  }
  const questions = [...h.questions, ...h.declined_requests];
  return unique(h.findings.map(f => f.id)) && unique(h.caller_tests.map(t => t.id)) && unique(questions.map(q => q.id))
    && h.caller_tests.every(t => ids.has(t.criterion_id) && (t.version === h.current_version || t.version === h.base_version)
      && (!t.artifact_sha256 || files.has(refKey(t.version, t.artifact_sha256))))
    && questions.every(q => q.id === questionId(q) && unique(q.criterion_ids) && q.criterion_ids.every(id => ids.has(id)));
}

export type Continuity = {
  prior_findings: Revision['prior_findings'];
  questions: Question[];
  declined: Question[];
  base: Handoff['artifacts'];
};

export function parseHandoff(json: string): Handoff | undefined {
  let parsed: unknown;
  try { parsed = JSON.parse(json); } catch { return; }
  const result = handoffSchema.safeParse(parsed);
  if (result.success && validLinks(result.data)) return result.data;
}

// Validate the snapshot and remap *only* the unresolved issues by exact
// requirement identity before a download, count or billed provider call.
export function importHandoff(revision: Revision, requirements: string[]): Continuity | undefined {
  if (revision.handoff_json === undefined || revision.prior_findings.length) return;
  const h = parseHandoff(revision.handoff_json);
  if (!h) return;
  const indices = new Map(requirements.map((value, i) => [criterionId(value), i + 1]));
  if (indices.size !== requirements.length || h.criteria.length !== requirements.length ||
      h.criteria.some(c => !indices.has(c.id)) ||
      (h.current_version !== null && h.current_version !== revision.base.version)) return;
  const declined = new Set(revision.declined_request_ids);
  const selected = h.questions.filter(q => declined.has(q.id));
  if (selected.length !== (revision.declined_request_ids?.length ?? 0)) return;
  return {
    prior_findings: h.findings.filter(f => f.status !== 'resolved').map(f => ({
      id: f.id, issue: f.issue, requirement_id: indices.get(f.criterion_id)!,
    })),
    questions: h.questions.filter(q => !declined.has(q.id)),
    declined: [...h.declined_requests, ...selected],
    base: h.artifacts.filter(a => a.version === h.current_version),
  };
}

export function matchesBase(history: Continuity, revision: Revision, files: AttachmentReceipt[]) {
  // Compare a multiset, including duplicate byte-identical files. Filenames,
  // host IDs and the order of this call have no bearing on identity.
  const signature = (a: Handoff['artifacts'][number] | AttachmentReceipt) => [a.sha256, a.bytes, a.interpretation].join('/');
  const expected = history.base.map(signature).sort();
  const actual = revision.base.attachments.map(r => signature(files[r.attachment - 1]!)).sort();
  return expected.length === actual.length && expected.every((s, i) => actual[i] === s);
}

export function buildHandoff(report: Report | RevisionReport, requirements: string[], files: AttachmentReceipt[],
  source: { model: string; answer: string; question: string; context: string | undefined },
  revision?: Revision, history?: Continuity): Handoff {
  const ids = requirements.map(criterionId);
  const current = revision?.current.version ?? null;
  const base = revision?.base.version ?? null;
  const baseFiles = new Set(revision?.base.attachments.map(r => r.attachment));
  const artifacts = files.map(({ sha256, bytes, interpretation, geometry }, i) => ({
    version: baseFiles.has(i + 1) ? base : current, sha256, bytes, interpretation, ...(geometry ? { geometry } : {}),
  }));
  const cite = (items: Evidence) => items.map(({ kind, attachment, detail }) => {
    const file = attachment === null ? undefined : artifacts[attachment - 1];
    return { kind, artifact_sha256: file?.sha256 ?? null, version: file?.version ?? null, detail };
  });
  const conflicts = new Set<number>();
  const passed = new Set<number>(), failed = new Set<number>();
  const caller_tests = (revision?.tests ?? []).map(t => {
    if (t.version === current && t.result !== 'inconclusive') {
      (t.result === 'pass' ? passed : failed).add(t.requirement_id);
      if (passed.has(t.requirement_id) && failed.has(t.requirement_id)) conflicts.add(t.requirement_id);
    }
    return { id: t.id, criterion_id: ids[t.requirement_id - 1]!, version: t.version, result: t.result,
      method: t.method ?? null, artifact_sha256: t.artifact_sha256?.toLowerCase() ?? null, detail: t.detail };
  });
  const prior = 'prior_findings' in report ? report.prior_findings : [];
  const disputes = new Map(prior.filter(f => f.status === 'disputed').map(f => [f.requirement_id, f.next_step]));
  const restricted = 'Use current source or measure the feature on the exact artifact with declared units.';
  // STL summaries and images cannot prove hidden features. Do not treat a
  // base citation, or a prompt repeating a target, as current file evidence.
  const currentFiles = artifacts.filter(a => a.version === current);
  const onlyIndirect = currentFiles.length > 0 && currentFiles.every(a => a.interpretation !== 'text');
  function limited(items: Evidence) {
    let indirect = onlyIndirect;
    for (const e of items) {
      if (e.attachment === null || baseFiles.has(e.attachment)) continue;
      if (e.kind === 'source') return false;
      indirect = true;
    }
    return indirect;
  }
  const rows = new Map(report.requirements.map(row => [row.id, row]));
  const criteria: Handoff['criteria'] = requirements.map((requirement, i) => {
    const id = i + 1, row = rows.get(id)!;
    const disputed = conflicts.has(id) || disputes.has(id);
    const weak = limited(row.evidence);
    return {
      id: ids[i]!, requirement, claude_status: row.status, evidence: cite(row.evidence),
      status: disputed ? 'disputed' : weak ? 'unverified' : row.status,
      next_step: disputed ? disputes.get(id) ?? 'Repeat the conflicting checks on the same current bytes using a common method.'
        : weak ? restricted : null,
    };
  });
  const previous = new Map(revision?.prior_findings.map(f => [f.id, f.issue]));
  const findings: Finding[] = prior.map(f => {
    const criterion = criteria[f.requirement_id - 1]!;
    const weak = criterion.status === 'unverified' || limited(f.evidence);
    const issue = previous.get(f.id)!;
    return {
      id: f.id, criterion_id: criterion.id, issue, binding_sha256: binding(f.id, criterion.id, issue),
      reason: f.reason, evidence: cite(f.evidence),
      status: weak && f.status !== 'disputed' ? 'unverified' : f.status,
      next_step: f.next_step ?? (weak ? restricted : null),
    };
  });
  // New model-local IDs can recur on unrelated reports. Derive fresh links
  // from content for both review modes, while preserving imported IDs above.
  const used = new Set(previous.keys());
  const occurrences = new Map<string, number>();
  for (const f of report.findings) {
    const criterion = criteria[f.requirement_id - 1]!;
    const signature = key('f', criterion.id, f.issue);
    let n = occurrences.get(signature) ?? 0;
    let id: string;
    do { id = ++n === 1 ? signature : signature + '-' + n; } while (used.has(id));
    occurrences.set(signature, n);
    used.add(id);
    const weak = criterion.status === 'unverified' || limited(f.evidence);
    findings.push({
      id, binding_sha256: binding(id, criterion.id, f.issue),
      criterion_id: criterion.id, issue: f.issue, severity: f.severity, evidence: cite(f.evidence),
      status: weak ? 'unverified' : 'open', next_step: weak ? restricted : f.suggested_fix,
    });
  }
  const declined_requests = history?.declined ?? [];
  const blocked = new Set(declined_requests.map(q => q.id));
  const pending = new Set(criteria.filter(c => c.status === 'unverified' || c.status === 'disputed').map(c => c.id));
  const questions = new Map(history?.questions.filter(q => q.criterion_ids.some(id => pending.has(id))).map(q => [q.id, q]));
  for (const { kind, needed, reason, requirement_ids } of report.evidence_requests) {
    const q = { criterion_ids: requirement_ids.map(i => ids[i - 1]!), kind, needed, reason };
    const id = questionId(q);
    if (!blocked.has(id)) questions.set(id, { id, ...q });
  }
  return {
    schema_version: 1, model: source.model, base_version: base, current_version: current,
    answer_sha256: hash(source.answer), prompt_sha256: hash(JSON.stringify([source.question, source.context ?? null])),
    criteria, artifacts, findings, caller_tests, questions: [...questions.values()], declined_requests,
    limitations: report.limitations,
  };
}
