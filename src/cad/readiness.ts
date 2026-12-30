import pkg from '../../package.json' with { type: 'json' };
import { MAX_MCP_RESPONSE_BYTES } from '../claude/results.js';
import { camera, type ScenePart } from './scene.js';
import { measurements, baselineEligible, compareCorrection, type Target } from './correction.js';
import { Gif } from './gif.js';
import { assessPrint, withTolerance } from './print.js';
import { assessPair } from './assembly.js';
import { measureMotion } from './motion.js';
import { measureClearance } from './clearance.js';
import { placeSolid, prepareSolid } from './solid.js';
import { checkBore } from './bore.js';
import { boreFixture, getFixture, sha256 } from '../fixtures.js';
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

async function probeBore() {
  const mesh = boreFixture();
  validateMesh(mesh);
  const report = await checkBore(mesh, {
    axis: 'z', center: [0, 0], diameter: 6, through: true, tolerance: { center: 0.001, diameter: 0.001 },
    min_clear_diameter: 6,
  }, 'mm');
  // A 6 mm nominal 48-gon should fail a 6 mm pin gauge.
  const { center_x, center_y, diameter, through, min_clear_diameter } = report.criteria;
  if (![center_x, center_y, diameter, through].every(c => c.result === 'pass') ||
      min_clear_diameter?.result !== 'fail' || !('measurements' in report) ||
      Math.abs(report.measurements.clear_diameter - 6 * Math.cos(Math.PI / 48)) > 0.00001) {
    throw new Error('Unexpected test bore');
  }
  return { nominal_mm: report.measurements.diameter, clear_mm: report.measurements.clear_diameter,
    through: report.measurements.through, mesh_sha256: report.mesh_sha256 };
}

let boreProbe: Promise<Awaited<ReturnType<typeof probeBore>> | null> | undefined;
export function readyBore() {
  return boreProbe ??= probeBore().catch(() => {
    boreProbe = undefined;
    return null;
  });
}

async function probeClearance() {
  const cube = prepareSolid(getFixture('cube.stl')!.data);
  const place = (position: number[]) => placeSolid(cube, { pivot: [0, 0, 0], axis: [1, 0, 0], angle_degrees: 0, position })!;
  const fixed = place([0, 0, 0]);
  const apart = await measureClearance(fixed, place([22, 0, 0]), 1, async () => {});
  const overlap = await measureClearance(fixed, place([10, 3, 1]), 1, async () => {});
  if (apart.gap_mm !== 2 || apart.result !== 'pass' || overlap.relation !== 'intersecting') throw new Error('Unexpected part clearance');
  return { gap_mm: apart.gap_mm, collision: true };
}

let clearanceProbe: Promise<Awaited<ReturnType<typeof probeClearance>> | null> | undefined;
export function readyClearance() {
  return clearanceProbe ??= probeClearance().catch(() => {
    clearanceProbe = undefined;
    return null;
  });
}

async function probeMotion() {
  const cube = prepareSolid(getFixture('cube.stl')!.data);
  const fixed = { pivot: [0,0,0], position: [0,0,0], axis: [1,0,0], angle_degrees: 0 };
  const start = { ...fixed, position: [40,3,1] };
  const step = async () => {};
  const clear = await measureMotion(cube, fixed, cube, start, { kind: 'rotation', angle_degrees: 360 }, false, 1, step);
  // Both endpoints and the midpoint are clear. A point sampler misses this.
  const blocked = await measureMotion(cube, fixed, cube, start, { kind: 'translation', offset_mm: [-160,0,0] }, false, 0, step);
  if (clear.result !== 'pass' || clear.verified_until !== 1 || blocked.result !== 'fail' ||
      blocked.violation?.relation !== 'intersecting') throw new Error('Unexpected motion result');
  return { rotation_clear: true, interior_collision: true };
}

let motionProbe: Promise<Awaited<ReturnType<typeof probeMotion>> | null> | undefined;
export function readyMotion() {
  return motionProbe ??= probeMotion().catch(() => {
    motionProbe = undefined;
    return null;
  });
}

async function probeAssembly() {
  const solid = prepareSolid(getFixture('cube.stl')!.data);
  const part = (position: number[]) => ({ solid, pose: { pivot: [0,0,0], position, axis: [0,0,1], angle_degrees: 0 } });
  const stop = part([0,0,0]), slider = part([100,0,0]), guide = part([60,20.5,1]);
  const slide = { kind: 'translation' as const, offset_mm: [-80,0,0] };
  const step = async () => {};
  const seated = await assessPair(stop, slider, false, slide, 0, 'end', step);
  const tight = await assessPair(guide, slider, true, slide, 1, undefined, step);
  const fixed = await assessPair(stop, guide, false, undefined, 0, undefined, step);
  if (seated.result !== 'pass' || !('support' in seated) || tight.result !== 'fail' || fixed.result !== 'pass') {
    throw new Error('Unexpected assembly result');
  }
  return { permitted_stop: true, tight_guide: true, fixed_pair_clear: true };
}

let assemblyProbe: Promise<Awaited<ReturnType<typeof probeAssembly>> | null> | undefined;
export function readyAssembly() {
  return assemblyProbe ??= probeAssembly().catch(() => {
    assemblyProbe = undefined;
    return null;
  });
}

async function probePrint() {
  const cube = prepareSolid(getFixture('cube.stl')!.data);
  const step = async () => {};
  const profile = { printer: 'Fixture', material: 'Test', build_volume_mm: [30,30,30], surface_tolerance_mm: 0.1,
    min_wall_mm: 19.9, min_bed_contact_mm2: 399, max_overhang_degrees: 45 };
  const measured = await assessPrint(cube, profile, [{ axis: 'x', at_mm: [10,10] }], step, () => {});
  const wall = measured.walls.probes[0];
  if (measured.build.result !== 'pass' || measured.bed_contact?.area_mm2 !== 400 || measured.overhang?.result !== 'pass' ||
      wall?.measured_mm !== 20 || wall.result !== 'fail' || measured.result !== 'fail' ||
      withTolerance(1.9, 0.1) <= 2) throw new Error('Unexpected print profile result');
  return { bed_area_mm2: measured.bed_contact.area_mm2, chord_mm: wall.measured_mm, tolerance_risk: true };
}

let printProbe: Promise<Awaited<ReturnType<typeof probePrint>> | null> | undefined;
export function readyPrint() {
  return printProbe ??= probePrint().catch(() => {
    printProbe = undefined;
    return null;
  });
}

async function probeVisualization() {
  const solid = prepareSolid(getFixture('cube.stl')!.data);
  const pose = { pivot: [0,0,0], axis: [0,0,1], position: [0,0,0], angle_degrees: 0 };
  const parts: ScenePart[] = [{ solid, pose, role: 'a' }, { solid, pose: { ...pose, position: [22,0,0] }, role: 'b' }];
  const cam = await camera(parts,'top',{ kind: 'translation', offset_mm: [10,0,0] },1,[0,1],104,60,async () => {});
  const gif = new Gif(104,60,MAX_MCP_RESPONSE_BYTES);
  for (const t of [0,1]) {
    const pixels = new Uint32Array(104*60);
    await cam.render(t,pixels);
    if (!pixels[30*104+20] || Boolean(pixels[30*104+51]) !== (t===0)) throw new Error('Unexpected assembly frame');
    gif.add(pixels,10);
  }
  const bytes = gif.finish();
  if (bytes.toString('ascii',0,6) !== 'GIF89a' || bytes.at(-1) !== 59) throw new Error('Invalid GIF');
  return { frames: 2, bytes: bytes.length, sha256: sha256(bytes) };
}

let visualProbe: Promise<Awaited<ReturnType<typeof probeVisualization>> | null> | undefined;
export function readyVisualization() {
  return visualProbe ??= probeVisualization().catch(() => {
    visualProbe = undefined;
    return null;
  });
}

async function probeCorrection() {
  const mesh = getFixture('cube.stl')!.data;
  const bounds = { min: [0,0,0], max: [20,20,20], tolerance_mm: 0 };
  const target: Target[] = [{ kind: 'dimension', dimension: 'bounds' }];
  const dimensions = (data: Buffer, source: string) => measurements('sample', {
    source_sha256: sha256(Buffer.from(source)), mesh_sha256: sha256(data), bounds_mm: validateMesh(data).bounds_mm,
  }, bounds, undefined, []);
  const before = dimensions(boreFixture(), 'synthetic bore fixture');
  const after = dimensions(mesh, 'synthetic cube fixture');
  if (!baselineEligible(before, target) || baselineEligible(after, target) ||
      compareCorrection(before, after, target).result !== 'pass' ||
      compareCorrection(before, before, target).result !== 'fail') throw new Error('Unexpected correction result');
  return { repaired_bounds: true, unchanged_defect_rejected: true };
}

let correctionProbe: Promise<Awaited<ReturnType<typeof probeCorrection>> | null> | undefined;
export function readyCorrection() {
  return correctionProbe ??= probeCorrection().catch(() => {
    correctionProbe = undefined;
    return null;
  });
}

export async function cadStatus() {
  const [check, sample, slice, bore, clearance, motion, assembly, print, visualization, correction] = await Promise.all([
    readyWorker(), readyPreview(), readySection(), readyBore(), readyClearance(), readyMotion(), readyAssembly(), readyPrint(), readyVisualization(), readyCorrection(),
  ]);
  return {
    ready: Boolean(check), engine, cube_check: check?.sample ?? null,
    correction: { ready: Boolean(check && correction), sample: correction, provider_calls: 0 },
    visualization: { ready: Boolean(visualization), sample: visualization, timeout_ms: RENDER_MS, provider_calls: 0 },
    print: { ready: Boolean(print), sample: print, timeout_ms: RENDER_MS, provider_calls: 0 },
    assembly: { ready: Boolean(assembly), sample: assembly, timeout_ms: RENDER_MS, provider_calls: 0 },
    motion: { ready: Boolean(motion), sample: motion, timeout_ms: RENDER_MS, provider_calls: 0 },
    clearance: { ready: Boolean(clearance), sample: clearance, timeout_ms: RENDER_MS, provider_calls: 0 },
    bore_check: { ready: Boolean(bore), sample: bore },
    preview: { ready: Boolean(check && sample), cube_check: sample, timeout_ms: RENDER_MS,
      width_px: PREVIEW_WIDTH, height_px: PREVIEW_HEIGHT },
    inspection: { ready: Boolean(sample && slice), openscad_ready: Boolean(check && sample && slice),
      section_check: slice, section_timeout_ms: RENDER_MS, max_source_bytes: MAX_MCP_RESPONSE_BYTES, provider_calls: 0 },
    render_timeout_ms: RENDER_MS, max_mesh_bytes: MAX_MESH_BYTES,
  };
}
