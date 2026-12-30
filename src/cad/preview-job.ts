import { setImmediate } from 'node:timers/promises';
import { renderPreview, PREVIEW_HEIGHT, PREVIEW_WIDTH, type Units } from './preview.js';
import { CadError, RENDER_MS } from './render.js';

// One fixed-size raster. Yield between bounded chunks so disconnects and
// other requests still reach the event loop during dense triangle draws.
export async function createPreview(mesh: Buffer, bounds: { min: number[]; max: number[] },
  signal: AbortSignal, timeout = RENDER_MS, units: Units = 'mm') {
  const end = performance.now() + timeout;
  function check() {
    if (signal.aborted) throw new CadError('CAD_CANCELLED');
    if (performance.now() >= end) throw new CadError('CAD_PREVIEW_TIMEOUT');
  }
  check();
  try {
    const png = await renderPreview(mesh, bounds, async () => {
      await setImmediate();
      check();
    }, units);
    check();
    if (png.length < 33 || png.toString('hex', 0, 8) !== '89504e470d0a1a0a' ||
      png.readUInt32BE(16) !== PREVIEW_WIDTH || png.readUInt32BE(20) !== PREVIEW_HEIGHT) {
      throw new CadError('CAD_PREVIEW_FAILED');
    }
    return png;
  } catch (error) {
    if (error instanceof CadError) throw error;
    throw new CadError('CAD_PREVIEW_FAILED');
  }
}
