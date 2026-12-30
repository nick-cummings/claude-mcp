import { readyWorker } from '../src/cad/readiness.js';

if (!await readyWorker()) throw new Error('The isolated OpenSCAD worker failed its build check.');
console.log('OpenSCAD worker build check passed (12 triangles, 8000 mm3).');
