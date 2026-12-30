import pkg from '../../package.json' with { type: 'json' };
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

export async function cadStatus() {
  const check = await readyWorker();
  return {
    ready: Boolean(check), engine, cube_check: check?.sample ?? null,
    render_timeout_ms: RENDER_MS, max_mesh_bytes: MAX_MESH_BYTES,
  };
}
