import { readyMotion, readyClearance, readyBore, readyPreview, readySection, readyWorker } from '../src/cad/readiness.js';

if (!await readyWorker()) throw new Error('The isolated OpenSCAD worker failed its build check.');
console.log('OpenSCAD worker build check passed (12 triangles, 8000 mm3).');
const preview = await readyPreview();
if (!preview) throw new Error('The PNG preview failed its build check.');
console.log('CAD preview build check passed (%d bytes, SHA-256 %s).', preview.bytes, preview.sha256);
const section = await readySection();
if (!section) throw new Error('The CAD inspection failed its build check.');
console.log('CAD section build check passed (%d mm2, %d bytes, SHA-256 %s).', section.area, section.bytes, section.sha256);
const bore = await readyBore();
if (!bore) throw new Error('The CAD bore checker failed its build check.');
console.log('CAD bore build check passed (%d mm nominal, %d mm clear, SHA-256 %s).', bore.nominal_mm, bore.clear_mm, bore.mesh_sha256);
const clearance = await readyClearance();
if (!clearance) throw new Error('The CAD clearance checker failed its build check.');
console.log('CAD clearance build check passed (%d mm gap and a collision).', clearance.gap_mm);
if (!await readyMotion()) throw new Error('The CAD motion checker failed its build check.');
console.log('CAD motion build check passed (clear rotation and interior collision).');
