import pkg from '../../package.json' with { type: 'json' };
import { getFixture, sha256 } from '../fixtures.js';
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

export async function cadStatus() {
  const [check, sample] = await Promise.all([readyWorker(), readyPreview()]);
  return {
    ready: Boolean(check), engine, cube_check: check?.sample ?? null,
    preview: { ready: Boolean(check && sample), cube_check: sample, timeout_ms: RENDER_MS,
      width_px: PREVIEW_WIDTH, height_px: PREVIEW_HEIGHT },
    render_timeout_ms: RENDER_MS, max_mesh_bytes: MAX_MESH_BYTES,
  };
}
