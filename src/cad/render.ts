import { MAX_MCP_RESPONSE_BYTES } from '../claude/results.js';
import { spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

// Also bound the intermediate mesh in source-only mode. The validator holds
// vertices and edges in memory. A larger blob alone could never fit on the wire.
export const MAX_MESH_BYTES = Math.floor(MAX_MCP_RESPONSE_BYTES / 4) * 3;
export const RENDER_MS = 30_000;

const reasons = {
  CAD_CORRECTION_TIMEOUT: 'Correction checks exceeded their computation budget. No files were released.',
  CAD_CORRECTION_UNAVAILABLE: 'The CAD correction comparison failed its readiness check.',
  CAD_CORRECTION_BASELINE: 'Select exactly the failing checks on the editable part. All other checks must pass. No inference started.',
  CAD_CORRECTION_REJECTED: 'A required correction or regression check failed or remained unverified. No candidate files were returned.',
  CAD_VISUAL_INVALID: 'Select a distinct pair of known parts. Animation needs nonzero motion. Check each pose and its numerical range.',
  CAD_VISUAL_UNAVAILABLE: 'The assembly renderer did not pass its readiness check.',
  CAD_VISUAL_TIMEOUT: 'The assembly rendering exceeded its 30 second budget. Request a still or simplify the geometry.',
  CAD_VISUAL_FAILED: 'The assembly could not be projected reliably. Check the view and the scale of the parts.',
  CAD_PRINT_INVALID: 'Check the profile limits and part names. Probes require a wall minimum. Motion and assembly gap requirements need at least two parts.',
  CAD_PRINT_UNAVAILABLE: 'The local print checker did not pass its readiness check.',
  CAD_ASSEMBLY_INVALID: 'Match files to unique part names. Use one transform per named part and one rule per distinct pair. Endpoint rules require the moving part.',
  CAD_ASSEMBLY_UNAVAILABLE: 'The local assembly checker did not pass its readiness check.',
  CAD_ALIGNMENT_INVALID: 'Use unique part and pose names. Refer to each named part at most once per pose.',
  CAD_MOTION_UNAVAILABLE: 'The local motion checker did not pass its readiness check.',
  CAD_CLEARANCE_UNAVAILABLE: 'The local clearance checker did not pass its readiness check.',
  CAD_CLEARANCE_TIMEOUT: 'The clearance calculation exceeded 30 seconds. Check fewer poses or simplify the meshes.',
  CAD_FILENAME_INVALID: 'Choose a shorter, distinct output stem. The complete PNG filename must fit in 255 UTF-8 bytes.',
  CAD_INPUT_INVALID: 'Select one binary STL or explicitly select a self-contained .scad source for OpenSCAD inspection.',
  CAD_HASH_MISMATCH: 'The input file does not match the supplied SHA-256. Check the selected version.',
  CAD_SECTION_OUT_OF_RANGE: 'Select a section strictly inside the mesh bounds on its axis, using the original file coordinates.',
  CAD_SECTION_AMBIGUOUS: 'The plane touches ambiguous geometry. Choose a different position away from coincident faces or tangencies.',
  CAD_SECTION_FAILED: 'Unable to produce a reliable section image for this mesh.',
  CAD_SECTION_TIMEOUT: 'The section job exceeded the 30 second processing deadline. Request fewer cuts or simplify the model.',
  CAD_SOURCE_INVALID: 'Expected complete, self-contained UTF-8 OpenSCAD without external file access.',
  CAD_WORKER_FAILED: 'The isolated OpenSCAD worker was unavailable or exited unexpectedly.',
  CAD_RENDER_FAILED: 'OpenSCAD reported a warning, an error or no 3D output.',
  CAD_TIMEOUT: 'OpenSCAD exceeded the 30 second render deadline.',
  CAD_CANCELLED: 'The CAD request was cancelled.',
  CAD_PREVIEW_FAILED: 'Could not produce the requested PNG preview.',
  CAD_PREVIEW_TIMEOUT: 'PNG preview exceeded the 30 second rendering deadline.',
  CAD_OUTPUT_TOO_LARGE: 'The mesh or encoded response exceeds the delivery budget. Reduce the model complexity.',
  CAD_MESH_INVALID: 'The binary STL failed geometry validation.',
  CAD_BORE_UNAVAILABLE: 'The local bore checker did not pass its readiness check. No inference started.',
  CAD_BOUNDS_MISMATCH: 'The measured mesh bounds differ from the requested bounds beyond the given tolerance.',
} as const;
export class CadError extends Error {
  constructor(readonly code: keyof typeof reasons) { super(reasons[code]); }
}

// Defense in depth for the downloaded source as well as the renderer. Scan
// identifiers even in dead code. Ignore comments and quoted literals only.
export function checkSource(source: string) {
  if (!source.trim() || /[\ud800-\udfff]/u.test(source) || /[\0-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(source)) throw new CadError('CAD_SOURCE_INVALID');
  const tokens = /\/\/[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)|"(?:[^"\\]|\\[\s\S])*(?:"|$)|[a-zA-Z_$][a-zA-Z0-9_$]*/g;
  for (const [token] of source.matchAll(tokens)) {
    if (/^(?:include|use|import(?:_stl|_off|_dxf)?|surface|dxf_dim|dxf_cross)$/i.test(token)) throw new CadError('CAD_SOURCE_INVALID');
  }
}

// Resolve only these fixed deployment assets before requesting a billed reply.
export function cadRuntime() {
  try {
    const worker = realpathSync(join(process.cwd(), 'src/cad/worker.mjs'));
    const engine = realpathSync(join(process.cwd(), 'node_modules/openscad-wasm/openscad.js'));
    return { worker, engine };
  } catch { throw new CadError('CAD_WORKER_FAILED'); }
}

export async function render(source: string, signal: AbortSignal, runtime = cadRuntime(), timeout = RENDER_MS): Promise<Buffer> {
  if (signal.aborted) throw new CadError('CAD_CANCELLED');
  if (Buffer.byteLength(source) > MAX_MCP_RESPONSE_BYTES) throw new CadError('CAD_OUTPUT_TOO_LARGE');
  checkSource(source);
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [
      '--permission', '--allow-fs-read=' + runtime.engine,
      '--max-old-space-size=128', '--wasm-max-mem-pages=4096',
      runtime.worker, pathToFileURL(runtime.engine).href, String(MAX_MESH_BYTES),
    ], { env: {}, shell: false, stdio: ['pipe', 'pipe', 'ignore'] });
    let error: CadError | undefined;
    const chunks: Buffer[] = [];
    let bytes = 0;
    function stop(code: CadError['code']) {
      error ??= new CadError(code);
      child.kill('SIGKILL');
    }
    const cancel = () => stop('CAD_CANCELLED');
    const timer = setTimeout(() => stop('CAD_TIMEOUT'), timeout);
    signal.addEventListener('abort', cancel, { once: true });
    child.on('error', () => { error ??= new CadError('CAD_WORKER_FAILED'); });
    child.stdout.on('error', () => stop('CAD_WORKER_FAILED'));
    child.stdout.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > MAX_MESH_BYTES) stop('CAD_OUTPUT_TOO_LARGE');
      else chunks.push(chunk);
    });
    // An early worker exit can also close stdin during the write.
    child.stdin.on('error', () => stop('CAD_WORKER_FAILED'));
    child.once('close', code => {
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
      if (error) reject(error);
      else if (code === 2) reject(new CadError('CAD_RENDER_FAILED'));
      else if (code === 3) reject(new CadError('CAD_OUTPUT_TOO_LARGE'));
      else if (code !== 0) reject(new CadError('CAD_WORKER_FAILED'));
      else resolve(Buffer.concat(chunks, bytes));
    });
    child.stdin.end(source, 'utf8');
  });
}
