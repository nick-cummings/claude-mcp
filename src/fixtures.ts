import { createHash } from 'node:crypto';
import { deflateSync } from 'node:zlib';

export const fixtureNames = [
  'probe.txt', 'cube.scad', 'cube.stl', 'marker.png',
  'payload-1m.bin', 'payload-5m.bin', 'payload-20m.bin',
] as const;
export type FixtureName = typeof fixtureNames[number];
export type Fixture = { name: FixtureName; mimeType: string; data: Buffer; description: string };
export const SYNTHETIC_MARKER = 'CLAUDE_MCP_PROBE_V1';

export function sha256(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

/** A deterministic 20 mm cube with 12 outward-facing triangles; no CAD runtime needed. */
function cube(): Buffer {
  const vertices = [[0,0,0], [20,0,0], [20,20,0], [0,20,0], [0,0,20], [20,0,20], [20,20,20], [0,20,20]];
  const faces = [[0,2,1], [0,3,2], [4,5,6], [4,6,7], [0,1,5], [0,5,4], [3,7,6], [3,6,2], [0,4,7], [0,7,3], [1,2,6], [1,6,5]];
  return binaryFixture(vertices, faces, `${SYNTHETIC_MARKER} synthetic 20 mm cube; binary STL`);
}

// Internal readiness sample. A polygonal tube exercises the complete bore
// check without a source compiler or adding a public download endpoint.
export function boreFixture(): Buffer {
  const vertices: number[][] = [], faces: number[][] = [];
  const count = 48;
  for (let i = 0; i < count; i++) {
    const angle = 2 * Math.PI * i / count;
    for (const [radius, z] of [[10, 0], [10, 20], [3, 20], [3, 0]] as const) {
      vertices.push([radius * Math.cos(angle), radius * Math.sin(angle), z]);
    }
    for (let j = 0; j < 4; j++) {
      const a = 4 * i, b = 4 * ((i + 1) % count), k = (j + 1) % 4;
      faces.push([a + j, b + j, b + k], [b + k, a + k, a + j]);
    }
  }
  return binaryFixture(vertices, faces, 'Synthetic hollow cylinder');
}

function binaryFixture(vertices: number[][], faces: number[][], header: string) {
  const out = Buffer.alloc(84 + faces.length * 50);
  out.write(header);
  out.writeUInt32LE(faces.length, 80);
  faces.forEach((face, index) => {
    const points = face.map(i => vertices[i]!);
    const [a, b, c] = points as [number[], number[], number[]];
    const u = b.map((v, i) => v - a[i]!);
    const v = c.map((n, i) => n - a[i]!);
    const n = [u[1]! * v[2]! - u[2]! * v[1]!, u[2]! * v[0]! - u[0]! * v[2]!, u[0]! * v[1]! - u[1]! * v[0]!];
    const length = Math.hypot(...n);
    [...n.map(x => x / length), ...a, ...b, ...c].forEach((x, j) => out.writeFloatLE(x, 84 + index * 50 + j * 4));
  });
  return out;
}

function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(type), data]);
  const prefix = Buffer.alloc(4);
  prefix.writeUInt32BE(data.length);
  const suffix = Buffer.alloc(4);
  suffix.writeUInt32BE(crc32(body));
  return Buffer.concat([prefix, body, suffix]);
}

/** Four-color test image with a black cross; used to verify actual image visibility. */
function marker(): Buffer {
  const width = 128, height = 128;
  const raw = Buffer.alloc(height * (1 + width * 3));
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const color = (x >= 60 && x < 68) || (y >= 60 && y < 68)
      ? [0, 0, 0] : y < 64 ? x < 64 ? [255, 0, 0] : [0, 200, 0] : x < 64 ? [0, 0, 255] : [255, 220, 0];
    raw.set(color, y * (1 + width * 3) + 1 + x * 3);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0); header.writeUInt32BE(height, 4);
  header[8] = 8; header[9] = 2;
  return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]), pngChunk('IHDR', header), pngChunk('tEXt', Buffer.from(`Comment\0${SYNTHETIC_MARKER}`)), pngChunk('IDAT', deflateSync(raw)), pngChunk('IEND', Buffer.alloc(0))]);
}

export function getFixture(name: string): Fixture | undefined {
  if (!(fixtureNames as readonly string[]).includes(name)) return undefined;
  const base = { name: name as FixtureName };
  if (name === 'probe.txt') return { ...base, mimeType: 'text/plain', data: Buffer.from(`${SYNTHETIC_MARKER}\nclaude-mcp M0 synthetic transfer probe\nUTF-8: café, niño, Δ\nKeep exact bytes, including this final newline.\n`), description: 'UTF-8 text fixture with non-ASCII characters and a final newline.' };
  if (name === 'cube.scad') return { ...base, mimeType: 'text/plain', data: Buffer.from(`// ${SYNTHETIC_MARKER}; units: mm\ncube([20, 20, 20]);\n`), description: 'Source for a 20 mm cube; text-only fixture, not executed by this server.' };
  if (name === 'cube.stl') return { ...base, mimeType: 'model/stl', data: cube(), description: 'Binary STL: 20 mm cube, 12 triangles, 684 bytes. STL units are supplied by this fixture description.' };
  if (name === 'marker.png') return { ...base, mimeType: 'image/png', data: marker(), description: 'Synthetic 128 × 128 PNG visual test fixture.' };
  const megabytes = name === 'payload-1m.bin' ? 1 : name === 'payload-5m.bin' ? 5 : 20;
  const data = Buffer.alloc(megabytes * 1024 * 1024);
  for (let i = 0; i < data.length; i++) data[i] = (i * 31 + Math.floor(i / 256) * 17 + 73) % 256;
  data.write(SYNTHETIC_MARKER);
  return { ...base, mimeType: 'application/octet-stream', data, description: `${megabytes} MiB deterministic binary size-test fixture; not a CAD model.` };
}
