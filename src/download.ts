import { lookup as dnsLookup } from 'node:dns/promises';
import { request } from 'node:https';
import type { IncomingMessage } from 'node:http';
import { isIP, type LookupFunction } from 'node:net';
import type { LookupAddress } from 'node:dns';
import ipaddr from 'ipaddr.js';

export const MAX_FILE_BYTES = 25 * 1024 * 1024;
export const MAX_BATCH_BYTES = 50 * 1024 * 1024;
export const DOWNLOAD_TIMEOUT_MS = 15_000;

export class ProbeError extends Error {
  constructor(public readonly code: string, message: string) { super(message); this.name = 'ProbeError'; }
}

export function isPublicAddress(address: string): boolean {
  try {
    const parsed = ipaddr.process(address);
    return parsed.range() === 'unicast';
  } catch { return false; }
}

export function validateDownloadUrl(raw: string, publicOrigin?: string): URL {
  let url: URL;
  try { url = new URL(raw); } catch { throw new ProbeError('INVALID_URL', 'A valid HTTPS download URL is required.'); }
  if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443') || url.hash || isIP(url.hostname.replace(/^\[|\]$/g, ''))) {
    throw new ProbeError('UNSAFE_URL', 'Only HTTPS file URLs without credentials, fragments, custom ports, or IP literals are allowed.');
  }
  const hostname = url.hostname.toLowerCase();
  const isOpenAIHost = /^(?:[a-z0-9-]+\.)*oaiusercontent\.com$/.test(hostname)
    || /^(?:oaisdmntpr|oaisdsorpr|sdmntpr)[a-z0-9-]*\.blob\.core\.windows\.net$/.test(hostname)
    || /^oaisdmntpr[a-z0-9-]*\.s3(?:\.[a-z0-9-]+)?\.amazonaws\.com$/.test(hostname)
    || (hostname === 'chatgpt.com' && url.pathname.startsWith('/backend-api/estuary/content'));
  const isFixture = publicOrigin && url.origin === publicOrigin && /^\/fixtures\/[a-z0-9.-]+$/.test(url.pathname) && !url.search;
  if (!isOpenAIHost && !isFixture) throw new ProbeError('HOST_NOT_ALLOWED', 'Download host is outside the configured ChatGPT file hosts and this probe’s fixture route.');
  return url;
}

export async function readLimitedBody(response: IncomingMessage, maxBytes: number): Promise<Buffer> {
  if ((response.statusCode ?? 500) >= 300 && (response.statusCode ?? 500) < 400) {
    response.destroy(); throw new ProbeError('REDIRECT_BLOCKED', 'Redirects are disabled. Supply the final authorized download URL.');
  }
  if (response.statusCode !== 200) {
    response.destroy(); throw new ProbeError('DOWNLOAD_HTTP_ERROR', `The file host returned HTTP ${response.statusCode ?? 'unknown'}. Refresh an expired file reference and retry.`);
  }
  const encoding = response.headers['content-encoding'];
  if (encoding && encoding !== 'identity') { response.destroy(); throw new ProbeError('ENCODED_RESPONSE', 'Compressed transport responses are not supported by this byte-integrity probe.'); }
  const length = response.headers['content-length'];
  if (length && (!/^\d+$/.test(length) || Number(length) > maxBytes)) {
    response.destroy(); throw new ProbeError('FILE_TOO_LARGE', 'File exceeds the remaining byte allowance.');
  }
  const chunks: Buffer[] = [];
  let count = 0;
  for await (const chunk of response) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    count += bytes.length;
    if (count > maxBytes) { response.destroy(); throw new ProbeError('FILE_TOO_LARGE', 'File exceeds the remaining byte allowance.'); }
    chunks.push(bytes);
  }
  if (length && Number(length) !== count) throw new ProbeError('INCOMPLETE_DOWNLOAD', 'The received byte count does not match the file host’s Content-Length.');
  return Buffer.concat(chunks, count);
}

export type Downloader = (url: string, options: { publicOrigin?: string; maxBytes: number; signal?: AbortSignal }) => Promise<Buffer>;

export function pinnedLookup(selected: LookupAddress): LookupFunction {
  return (_hostname, options, callback) => {
    // Node 24's family auto-selection requests all addresses. Return its expected
    // shape while keeping exactly the single previously validated destination.
    if (options.all) callback(null, [selected]);
    else callback(null, selected.address, selected.family);
  };
}

/** Validate all DNS answers, then pin one address for the TLS request to prevent rebinding. */
export const downloadFile: Downloader = async (raw, options) => {
  const url = validateDownloadUrl(raw, options.publicOrigin);
  const controller = new AbortController();
  const signal = options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;
  const timer = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS);
  try {
    signal.throwIfAborted();
    const answers = await Promise.race([
      dnsLookup(url.hostname, { all: true, verbatim: true }),
      new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(new ProbeError('DOWNLOAD_TIMEOUT', 'The file download exceeded its time allowance.')), { once: true })),
    ]);
    if (!answers.length || answers.some(answer => !isPublicAddress(answer.address))) throw new ProbeError('UNSAFE_ADDRESS', 'The file hostname resolves to a non-public network address.');
    const selected = answers[0]!;
    return await new Promise<Buffer>((resolve, reject) => {
      const req = request(url, {
        method: 'GET', signal, agent: false,
        headers: { Accept: '*/*', 'Accept-Encoding': 'identity', 'User-Agent': 'claude-mcp-file-probe/0.0.1' },
        // TLS still authenticates url.hostname; only the destination address is pinned.
        lookup: pinnedLookup(selected),
      }, response => { void readLimitedBody(response, options.maxBytes).then(resolve, reject); });
      req.on('error', () => reject(new ProbeError(controller.signal.aborted ? 'DOWNLOAD_TIMEOUT' : 'DOWNLOAD_FAILED', controller.signal.aborted ? 'The file download exceeded its time allowance.' : 'The file could not be downloaded. No private URL details are included.')));
      req.end();
    });
  } catch (error) {
    if (error instanceof ProbeError) throw error;
    throw new ProbeError('DOWNLOAD_FAILED', 'The file could not be downloaded. No private URL details are included.');
  } finally { clearTimeout(timer); }
};
