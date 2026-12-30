// Run only in a fresh, permission-restricted Node process. stdin is SCAD data,
// stdout is a binary STL. Never forward diagnostics, including user-controlled
// echo strings, to the parent, logs or callers.
import { buffer } from 'node:stream/consumers';

const { createOpenSCAD } = await import(process.argv[2]);
const input = await buffer(process.stdin);
let failed = false;
function diagnostic(line) {
  if (/^(?:WARNING|ERROR|DEPRECATED|EXPORT-WARNING|Parser error):|^\s*Simple:\s*no/i.test(line)) failed = true;
}
const wasm = (await createOpenSCAD({ print: diagnostic, printErr: diagnostic })).getInstance();
// This build exposes Emscripten's in-memory filesystem, with no host mounts.
wasm.FS.writeFile('/input.scad', input);
const status = wasm.callMain(['--hardwarnings', '--export-format', 'binstl', '-o', '/output.stl', '/input.scad']);
if (status !== 0 || failed || !wasm.FS.analyzePath('/output.stl').exists) process.exit(2);
if (wasm.FS.stat('/output.stl').size > Number(process.argv[3])) process.exit(3);
process.stdout.write(wasm.FS.readFile('/output.stl'));
