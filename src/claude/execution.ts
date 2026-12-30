import type { ClaudeMessageResult } from './provider.js';
import type { Usage } from './pricing.js';

// The production Express function allows 300 s. Leave time for cancellation,
// worker teardown, final serialization and transport. No output token changes.
export const PRODUCTION_DEADLINE_MS = 300_000 - 5_000;

export type JobHooks = {
  authorize: (version: string) => Promise<void>;
  dispatch: (version: string) => Promise<void>;
  checkpoint: (message: ClaudeMessageResult) => Promise<void>;
  saved?: ClaudeMessageResult;
};

export type RequestScope = {
  job?: JobHooks;
  signal: AbortSignal;
  started: number;
  timeoutMs?: number;
  onInterruption?: (event: Interruption) => void;
};

type Phase = 'prepare' | 'attachments' | 'cad_setup' | 'credentials' | 'model_lookup' |
  'token_count' | 'inference' | 'baseline' | 'clearance' | 'render' | 'validation' | 'preview' | 'sections' | 'delivery';

export type Interruption = {
  event: 'relay_interrupted';
  code: RequestStopped['code'];
  elapsed_ms: number;
  phase: Phase;
  inference_attempts: number;
  inference: 'not_sent' | 'outcome_unknown' | 'response_received';
};

export class RequestStopped extends Error {
  readonly code: 'RELAY_TIMEOUT' | 'RELAY_CANCELLED';
  constructor(timeout: boolean) {
    super(timeout ? 'The relay reached its request deadline.' : 'The request was cancelled.');
    this.code = timeout ? 'RELAY_TIMEOUT' : 'RELAY_CANCELLED';
  }
}

// One per tool invocation, including separate invocations in an HTTP batch.
// No content, provider exception, credential or connection identifier here.
export class Execution {
  readonly signal: AbortSignal;
  readonly #controller = new AbortController();
  readonly #start = performance.now();
  readonly #elapsed: Partial<Record<Phase, number>> = {};
  readonly #end: number | undefined;
  readonly #timer: NodeJS.Timeout | undefined;
  #phase: Phase = 'prepare';
  #since = this.#start;
  #sent = false;
  #response?: { model: string; stop_reason: string | null; usage: Usage };

  readonly job: JobHooks | undefined;

  constructor(signal: AbortSignal, scope?: RequestScope) {
    this.job = scope?.job;
    if (scope?.job?.saved) {
      this.#sent = true;
      this.received(scope.job.saved);
    }
    this.signal = AbortSignal.any([signal, this.#controller.signal, ...(scope ? [scope.signal] : [])]);
    if (scope?.timeoutMs !== undefined) {
      this.#end = scope.started + scope.timeoutMs;
      this.#timer = setTimeout(() => this.#controller.abort(), Math.max(0, Math.ceil(this.#end - performance.now())));
      this.#timer.unref();
    }
  }

  close() { clearTimeout(this.#timer); }

  check() {
    // A synchronous preparation step can cross the deadline before timers run.
    if (this.#end !== undefined && performance.now() >= this.#end) this.#controller.abort();
    if (this.signal.aborted) throw new RequestStopped(this.#controller.signal.aborted);
  }

  enter(next: Phase) {
    this.check();
    const now = performance.now();
    this.#elapsed[this.#phase] = (this.#elapsed[this.#phase] ?? 0) + now - this.#since;
    this.#phase = next;
    this.#since = now;
  }

  // Allow a cancelled waiter to detach from shared credential/readiness work.
  // Pass the same signal to cancellable I/O and check again before dispatch.
  async wait<T>(work: Promise<T>): Promise<T> {
    let stop: (() => void) | undefined;
    const cancelled = new Promise<never>((_, reject) => {
      stop = () => reject(new RequestStopped(this.#controller.signal.aborted));
      if (this.signal.aborted) stop();
      else this.signal.addEventListener('abort', stop, { once: true });
    });
    try {
      const value = await Promise.race([work, cancelled]);
      this.check();
      return value;
    } finally { if (stop) this.signal.removeEventListener('abort', stop); }
  }

  dispatch() {
    this.check();
    if (this.#sent) throw new Error('Duplicate inference attempt blocked.');
    this.#sent = true;
  }

  received(reply: { model: string; stopReason: string | null; usage: Usage }) {
    this.#response = { model: reply.model, stop_reason: reply.stopReason, usage: reply.usage };
  }

  get receipt() { return this.#response; }

  // Explicit allowlist. Never log replies, error text or caller-supplied IDs.
  interruption(code: Interruption['code']): Interruption {
    const { elapsed_ms, phase, inference, inference_attempts } = this.report();
    return { event: 'relay_interrupted', code, elapsed_ms, phase, inference, inference_attempts };
  }

  report() {
    const now = performance.now();
    const inference: Interruption['inference'] = this.#response ? 'response_received' : this.#sent ? 'outcome_unknown' : 'not_sent';
    const durations = { ...this.#elapsed, [this.#phase]: (this.#elapsed[this.#phase] ?? 0) + now - this.#since };
    return {
      elapsed_ms: Math.round(now - this.#start), phase: this.#phase,
      phase_ms: Object.fromEntries(Object.entries(durations).map(([key, value]) => [key, Math.round(value)])),
      inference_attempts: Number(this.#sent),
      inference,
      ...(this.#sent ? { retry: 'Do not repeat automatically. A new request can incur another charge.' } : {}),
    } as const;
  }
}
