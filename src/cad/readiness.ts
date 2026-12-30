import pkg from '../../package.json' with { type: 'json' };
import { MAX_MCP_RESPONSE_BYTES } from '../claude/results.js';
import { getFixture, sha256 } from '../fixtures.js';
import { createSection } from './section-job.js';
import { createPreview } from './preview-job.js';
import { PREVIEW_HEIGHT, PREVIEW_WIDTH } from './preview.js';
import { validateMesh } from './mesh.js';
import { cadRuntime, MAX_MESH_BYTES, RENDER_MS, render } from './render.js';

export const engine = 'openscad-wasm@' + pkg.dependencies['openscad-wasm'];

// Build and deployed functions may have different files or process permissions.
// Share only this constant, unbilled canary across concurrent cold-start calls.
async function probe() {
  const runtime = cadRuntime();
  const cube = await render('cube(20);', new AbortController().signal, runtime);
  const measured = validateMesh(cube, { min: [0, 0, 0], max: [20, 20, 20], tolerance_mm: 0 });
  if (measured.triangle_count !== 12 || measured.signed_volume_mm3 !== 8000) throw new Error('Unexpected test solid');
  return { runtime, sample: { triangle_count: measured.triangle_count, volume_mm3: measured.signed_volume_mm3 } };
}

let pending: Promise<Awaited<ReturnType<typeof probe>> | null> | undefined;
export function readyWorker() {
  return pending ??= probe().catch(() => {
    pending = undefined;
    return null;
  });
}

// Probe PNG support independently. A failed optional feature must never
// disable existing source or STL requests. Cache only public fixture receipts.
async function probePreview() {
  const mesh = getFixture('cube.stl')!.data;
  const { bounds_mm } = validateMesh(mesh);
  const png = await createPreview(mesh, bounds_mm, new AbortController().signal);
  return { mesh_sha256: sha256(mesh), sha256: sha256(png), bytes: png.length };
}

let previewProbe: Promise<Awaited<ReturnType<typeof probePreview>> | null> | undefined;
export function readyPreview() {
  return previewProbe ??= probePreview().catch(() => {
    previewProbe = undefined;
    return null;
  });
}

async function probeSection() {
  const mesh = getFixture('cube.stl')!.data;
  const { png, report } = await createSection(mesh, validateMesh(mesh).bounds_mm, { axis: 'z', position: 1 },
    'mm', new AbortController().signal, performance.now() + RENDER_MS);
  if (report.loop_count !== 1 || report.area !== 400) throw new Error('Unexpected test slice');
  return { ...report, sha256: sha256(png), bytes: png.length };
}

let sectionProbe: Promise<Awaited<ReturnType<typeof probeSection>> | null> | undefined;
export function readySection() {
  return sectionProbe ??= probeSection().catch(() => {
    sectionProbe = undefined;
    return null;
  });
}

export async function cadStatus() {
  const [check, sample, slice] = await Promise.all([readyWorker(), readyPreview(), readySection()]);
  return {
    ready: Boolean(check), engine, cube_check: check?.sample ?? null,
    preview: { ready: Boolean(check && sample), cube_check: sample, timeout_ms: RENDER_MS,
      width_px: PREVIEW_WIDTH, height_px: PREVIEW_HEIGHT },
    inspection: { ready: Boolean(sample && slice), openscad_ready: Boolean(check && sample && slice),
      section_check: slice, section_timeout_ms: RENDER_MS, max_source_bytes: MAX_MCP_RESPONSE_BYTES, provider_calls: 0 },
    render_timeout_ms: RENDER_MS, max_mesh_bytes: MAX_MESH_BYTES,
  };
}
