import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { validateMesh } from '../src/cad/mesh.js';
import { cadRuntime, MAX_MESH_BYTES, render } from '../src/cad/render.js';
import { MAX_MCP_RESPONSE_BYTES } from '../src/claude/results.js';

// Record launches while delegating to the actual Node child and WASM compiler.
vi.mock('node:child_process', async importOriginal => {
  const original = await importOriginal<typeof import('node:child_process')>();
  return { ...original, spawn: vi.fn(original.spawn) };
});

const signal = new AbortController().signal;
const canary = 'synthetic-inspection-diagnostic';

describe('self-contained OpenSCAD inspection boundary', { timeout: 30_000 }, () => {
  beforeEach(() => { vi.mocked(spawn).mockClear(); });

  it('keeps source out of process arguments and diagnostics out of the binary mesh', async () => {
    const runtime = cadRuntime();
    const mesh = await render(`// café · units mm
      echo("${canary}");
      module part(size) { translate([-2,1,0]) cube(size); }
      part([5,6,7]);`, signal);
    expect(spawn).toHaveBeenCalledExactlyOnceWith(process.execPath, [
      '--permission', '--allow-fs-read=' + runtime.engine,
      '--max-old-space-size=128', '--wasm-max-mem-pages=4096',
      runtime.worker, pathToFileURL(runtime.engine).href, String(MAX_MESH_BYTES),
    ], { env: {}, shell: false, stdio: ['pipe', 'pipe', 'ignore'] });
    expect(mesh.includes(canary)).toBe(false);
    expect(validateMesh(mesh)).toMatchObject({
      triangle_count: 12, signed_volume_mm3: 210, bounds_mm: { min: [-2, 1, 0], max: [3, 7, 7] },
    });
  });

  it('rejects external dependencies, control bytes and oversized source before starting a worker', async () => {
    for (const directive of [
      'include <fixture.scad>', 'use <fixture.scad>', 'import("fixture.stl");',
      'surface(file="fixture.dat");', 'if (false) import_off("fixture.off");', '\0',
    ]) {
      await expect(render(`cube(1);\n${directive}`, signal)).rejects.toMatchObject({ code: 'CAD_SOURCE_INVALID' });
    }
    const oversize = '//' + 'Δ'.repeat(Math.ceil(MAX_MCP_RESPONSE_BYTES / 2));
    await expect(render(oversize, signal)).rejects.toMatchObject({ code: 'CAD_OUTPUT_TOO_LARGE' });
    expect(spawn).not.toHaveBeenCalled();
  });

  it.each([`assert(false, "${canary}");`, 'missing_module();'])(
    'fails closed with a fixed public error after a compiler assertion or warning (%s)', async statement => {
      await expect(render(`echo("${canary}"); cube(1); ${statement}`, signal)).rejects.toMatchObject({
        code: 'CAD_RENDER_FAILED', message: 'OpenSCAD reported a warning, an error or no 3D output.',
      });
      expect(spawn).toHaveBeenCalledOnce();
    });

  it('discards interrupted worker output and handles the next source in a fresh process', async () => {
    const controller = new AbortController();
    const job = render('cube(21);', controller.signal);
    controller.abort(new Error(canary));
    await expect(job).rejects.toMatchObject({ code: 'CAD_CANCELLED', message: 'The CAD request was cancelled.' });
    await expect(render('cube(22);', signal, undefined, 1)).rejects.toMatchObject({ code: 'CAD_TIMEOUT' });
    expect(validateMesh(await render('cube(2);', signal)).signed_volume_mm3).toBe(8);
    expect(spawn).toHaveBeenCalledTimes(3);
  });
});
