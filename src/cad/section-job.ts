import { setImmediate } from 'node:timers/promises';
import { sliceMesh, type Cut } from './section.js';
import { renderSection, type Units } from './preview.js';
import { CadError } from './render.js';

type Bounds = { min: number[]; max: number[] };
const axes = {
  x: { index: 0, right: 'y', up: 'z' },
  y: { index: 1, right: 'x', up: 'z' },
  z: { index: 2, right: 'x', up: 'y' },
} as const;

export function checkPlane(bounds: Bounds, cut: Cut) {
  const { index } = axes[cut.axis];
  if (!(cut.position > bounds.min[index]! && cut.position < bounds.max[index]!)) {
    throw new CadError('CAD_SECTION_OUT_OF_RANGE');
  }
}

// Use one cooperative budget for the complete sequence of cuts. Never retain
// more than one set of contours, and never run the compiler for a mesh slice.
export async function createSection(mesh: Buffer, bounds: Bounds, cut: Cut, units: Units,
  signal: AbortSignal, deadline: number) {
  function check() {
    if (signal.aborted) throw new CadError('CAD_CANCELLED');
    if (performance.now() >= deadline) throw new CadError('CAD_SECTION_TIMEOUT');
  }
  async function checkpoint() { await setImmediate(); check(); }
  checkPlane(bounds, cut);
  check();
  try {
    const { loops, area } = await sliceMesh(mesh, cut, checkpoint);
    check();
    const png = await renderSection(loops, bounds, cut, units, checkpoint);
    check();
    const { right, up } = axes[cut.axis];
    return { png, report: { ...cut, right, up, loop_count: loops.length, area } };
  } catch (error) {
    if (error instanceof CadError) throw error;
    throw new CadError('CAD_SECTION_FAILED');
  }
}
