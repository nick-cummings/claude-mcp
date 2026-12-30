import { waitUntil } from '@vercel/functions';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { assemblySchema, checkCadAssembly } from '../claude/assembly.js';
import { AttachmentSnapshot, readAttachment, type AttachmentOptions } from '../claude/attachments.js';
import { clearanceSchema, motionSchema, checkCadClearance, checkCadMotion } from '../claude/clearance.js';
import { PRODUCTION_DEADLINE_MS, type Execution, type RequestScope } from '../claude/execution.js';
import { generationSchema, generateCad } from '../claude/generation.js';
import { inspectionSchema, inspectCad } from '../claude/inspection.js';
import { askSchema, executeOperation, handle, promptSchema, type OperationOptions } from '../claude/operations.js';
import { checkCadPrint, printSchema } from '../claude/print.js';
import type { ClaudeMessageResult, ClaudeProvider } from '../claude/provider.js';
import { result } from '../claude/results.js';
import { visualizationSchema, visualizeCadAssembly } from '../claude/visualization.js';
import { MAX_BATCH_BYTES, MAX_FILE_BYTES } from '../download.js';
import { sha256 } from '../fixtures.js';
import { fileSchema } from '../probe.js';
import type { JobCipher } from './crypto.js';
import { JobError, type Job, type JobRef, type JobStore } from './store.js';

const schema = {
  ask_claude: askSchema, estimate_claude_request: promptSchema, generate_cad: generationSchema,
  inspect_cad: inspectionSchema, check_cad_clearance: clearanceSchema, check_cad_motion: motionSchema,
  check_cad_assembly: assemblySchema, check_cad_print: printSchema, visualize_cad_assembly: visualizationSchema,
};
export const operations = Object.keys(schema) as (keyof typeof schema)[];
const job_id = z.uuidv4().transform(value => value.toLowerCase())
  .describe('Fresh UUID v4 chosen before submitting. Keep it for recovery. Never reuse it for new work.');
export const startSchema = z.strictObject({
  job_id, tool: z.enum(operations),
  arguments_json: z.string().min(1).describe('Serialize the selected tool’s ordinary arguments as a JSON object, excluding files.'),
  files: z.array(fileSchema).min(1).optional().describe('Native files in the original order. Snapshotted before submission returns.'),
});
export const getSchema = z.strictObject({ job_id, include_result: z.boolean().optional().describe('Defaults to true. Use false to get state and expiry only.') });
export const cancelSchema = z.strictObject({ job_id });

type Start = z.infer<typeof startSchema>;
type Snapshot = { args: Record<string, unknown>; bytes: string[] };
const invalid = () => ({ isError: true, ...result({ error: 'JOB_INPUT_INVALID',
  message: 'Use the selected tool’s JSON arguments. Pass files separately as native attachments.' }) });

function parseInput(start: Start) {
  try {
    const args = z.record(z.string(), z.unknown()).parse(JSON.parse(start.arguments_json));
    if (Object.hasOwn(args, 'files')) return;
    const parsed = schema[start.tool].safeParse({ ...args, ...(start.files ? { files: start.files } : {}) });
    if (parsed.success) return parsed.data;
  } catch { /* Never echo untrusted input or validation diagnostics. */ }
}

async function snapshot(args: NonNullable<ReturnType<typeof parseInput>>, options: AttachmentOptions) {
  const { files, ...rest } = args;
  const bytes: string[] = [], stored = [], manifest = [];
  let remaining = MAX_BATCH_BYTES;
  for (const file of files ?? []) {
    const data = await readAttachment(file, options, Math.min(MAX_FILE_BYTES, remaining));
    remaining -= data.length;
    // Private download URLs are never persisted. Workers index into the
    // encrypted snapshot. File IDs may change on a duplicate native upload.
    stored.push({ ...file, download_url: String(bytes.length) });
    bytes.push(data.toString('base64'));
    manifest.push([file.file_name, file.mime_type, sha256(data)]);
  }
  return { value: { args: { ...rest, ...(files ? { files: stored } : {}) }, bytes }, identity: [rest, manifest] };
}

function run(tool: keyof typeof schema, input: unknown, options: OperationOptions, call: Execution) {
  const files = { publicOrigin: options.origin, ...(options.downloader ? { downloader: options.downloader } : {}) };
  switch (tool) {
    case 'ask_claude': return handle(options, askSchema.parse(input), call, false);
    case 'estimate_claude_request': return handle(options, promptSchema.parse(input), call, true);
    case 'generate_cad': return generateCad(generationSchema.parse(input), options, call);
    case 'inspect_cad': return inspectCad(inspectionSchema.parse(input), files, call);
    case 'check_cad_clearance': return checkCadClearance(clearanceSchema.parse(input), files, call);
    case 'check_cad_motion': return checkCadMotion(motionSchema.parse(input), files, call);
    case 'check_cad_assembly': return checkCadAssembly(assemblySchema.parse(input), files, call);
    case 'check_cad_print': return checkCadPrint(printSchema.parse(input), files, call);
    case 'visualize_cad_assembly': return visualizeCadAssembly(visualizationSchema.parse(input), files, call);
  }
}

function metadata(ref: JobRef, job: Job) {
  return { job_id: ref.id, tool: job.tool, state: job.state, inference: job.inference,
    created_at: job.created_at, expires_at: job.expires_at };
}

export class Jobs {
  constructor(readonly store: JobStore, private readonly cipher: JobCipher, private readonly provider: ClaudeProvider,
    private readonly origin: string, readonly accepting = true) {}

  async start(ref: JobRef, start: Start, options: AttachmentOptions, started: number) {
    if (!this.accepting) return { isError: true, ...result({ error: 'JOB_MAINTENANCE_UNAVAILABLE',
      message: 'Scheduled maintenance is not configured. No job was created.' }) };
    const args = parseInput(start);
    if (!args) return invalid();
    const { identity, value } = await snapshot(args, options);
    const fingerprint = this.cipher.fingerprint(ref, start.tool, identity);
    const input = this.cipher.seal(ref, start.tool, 'input', value);
    options.signal?.throwIfAborted();
    const job = await this.store.submit(ref, start.tool, fingerprint, input);
    this.schedule(ref, job, started);
    return result({ job: metadata(ref, job) });
  }

  async get(ref: JobRef, include: boolean, started: number) {
    const job = await this.store.read(ref);
    this.schedule(ref, job, started);
    const data = { job: metadata(ref, job) };
    if (!job.output || !include) return result(data);
    const reply = this.cipher.open<CallToolResult>(ref, job.tool, 'output', job.output);
    return { ...reply, ...result({ ...reply.structuredContent, ...data }, reply.content.slice(1)) };
  }

  async cancel(ref: JobRef) {
    return result({ job: metadata(ref, await this.store.cancel(ref)) });
  }

  private schedule(ref: JobRef, job: Job, started: number) {
    if (job.state === 'queued' || job.state === 'running') this.recover([ref], started);
  }

  // A Vercel invocation can end at any point. Only durable claims authorize
  // work. A later poll or maintenance invocation can take over a lost lease.
  recover(refs: JobRef[], started: number) {
    // Avoid loading a whole maintenance batch of encrypted attachments into
    // memory, or making multiple jobs contend for the same CAD slot.
    waitUntil((async () => {
      for (const ref of refs) {
        if (performance.now() - started >= PRODUCTION_DEADLINE_MS) break;
        try { await this.work(ref, started); }
        catch { console.warn('Background worker stopped before final delivery.'); }
      }
    })());
  }

  async work(ref: JobRef, started: number) {
    const timeoutMs = PRODUCTION_DEADLINE_MS;
    if (performance.now() - started >= timeoutMs) return;
    const claim = await this.store.claim(ref);
    if (!claim) return;
    const controller = new AbortController();
    let checking = false;
    const watch = setInterval(async () => {
      if (checking) return;
      checking = true;
      try { if (!await this.store.active(claim)) controller.abort(); }
      catch { controller.abort(); }
      finally { checking = false; }
    }, 1000);
    watch.unref();
    try {
      const tool = z.enum(operations).parse(claim.tool);
      const input = this.cipher.open<Snapshot>(ref, tool, 'input', claim.input);
      const request: RequestScope = {
        started, timeoutMs, signal: controller.signal,
        job: {
          authorize: async version => {
            if (version !== claim.credentialVersion || !await this.store.active(claim)) throw new JobError('JOB_NOT_FOUND');
          },
          dispatch: version => this.store.dispatch(claim, version),
          checkpoint: message => this.store.checkpoint(claim, this.cipher.seal(ref, tool, 'checkpoint', message)),
          ...(claim.checkpoint ? { saved: this.cipher.open<ClaudeMessageResult>(ref, tool, 'checkpoint', claim.checkpoint) } : {}),
        },
      };
      const options = { origin: this.origin, ownerId: ref.owner, provider: this.provider, request,
        downloader: new AttachmentSnapshot(input.bytes) };
      const reply = await executeOperation(options, { requestId: ref.id, signal: controller.signal },
        call => run(tool, input.args, options, call),
        tool === 'ask_claude' || tool === 'estimate_claude_request' ? 'provider' : 'cad');
      if (controller.signal.aborted) return;
      const failure = reply.isError && reply.structuredContent?.error;
      if (failure === 'CAD_BUSY' && await this.store.release(claim)) return;
      // One fresh invocation can finish local processing after a late
      // provider response. Never re-dispatch inference or loop on timeout.
      if (!claim.checkpoint && (failure === 'RELAY_TIMEOUT' || failure === 'CREDENTIAL_STORAGE_UNAVAILABLE')
        && await this.store.release(claim, true)) return;
      await this.store.finish(claim, this.cipher.seal(ref, tool, 'output', reply), Boolean(reply.isError));
    } finally { clearInterval(watch); }
  }
}
