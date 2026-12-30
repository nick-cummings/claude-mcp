import { promisify } from 'node:util';
import { crc32, deflate } from 'node:zlib';

const panel = 400, samples = 3, side = 300;
export const PREVIEW_WIDTH = 3 * panel;
export const PREVIEW_HEIGHT = 460;

type Point = [number, number, number];
type Bounds = { min: number[]; max: number[] };
type View = { title: string; right: Point; up: Point; near: Point };
const a = 1 / Math.sqrt(2), b = 1 / Math.sqrt(6), c = 1 / Math.sqrt(3);
const views: View[] = [
  { title: 'TOP', right: [1, 0, 0], up: [0, 1, 0], near: [0, 0, 1] },
  { title: 'FRONT', right: [1, 0, 0], up: [0, 0, 1], near: [0, -1, 0] },
  { title: 'ISOMETRIC', right: [a, a, 0], up: [-b, b, 2 * b], near: [c, -c, c] },
];
const dot = (p: Point, q: Point) => p[0] * q[0] + p[1] * q[1] + p[2] * q[2];

// Orthographic projection, fitting the complete bounding box independently in
// each view. Raster coordinates are relative to the centers of subpixels.
function projection(view: View, mesh: Buffer, bounds: Bounds) {
  const size = bounds.max.map((v, i) => v - bounds.min[i]!);
  const center = bounds.min.map((v, i) => v + size[i]! / 2);
  const span = (axis: Point) => axis.reduce((n, v, i) => n + Math.abs(v) * size[i]!, 0);
  const scale = (side * samples) / Math.max(span(view.right), span(view.up));
  const range = span(view.near);
  return (offset: number): Point => {
    const p: Point = [
      mesh.readFloatLE(offset) - center[0]!,
      mesh.readFloatLE(offset + 4) - center[1]!,
      mesh.readFloatLE(offset + 8) - center[2]!,
    ];
    return [
      samples * (panel / 2) + scale * dot(view.right, p) - 0.5,
      samples * 260 - scale * dot(view.up, p) - 0.5,
      dot(view.near, p) / range,
    ];
  };
}

// A fixed light above and to the left of the part. Recompute the face normal
// from geometry rather than depending on the magnitude of an STL normal.
function shade(mesh: Buffer, offset: number) {
  const edge = (vertex: number, axis: number) => mesh.readFloatLE(offset + vertex + axis) - mesh.readFloatLE(offset + axis);
  const ux = edge(12, 0), uy = edge(12, 4), uz = edge(12, 8);
  const vx = edge(24, 0), vy = edge(24, 4), vz = edge(24, 8);
  const x = uy * vz - uz * vy, y = uz * vx - ux * vz, z = ux * vy - uy * vx;
  const light = Math.max(0, (-0.34 * x - 0.48 * y + 0.8 * z) / Math.hypot(x, y, z));
  return (Math.round(28 + 21 * light) << 16) | (Math.round(61 + 121 * light) << 8) | Math.round(88 + 90 * light);
}

const stride = panel * samples;
function triangle(pixels: Uint32Array, depth: Float64Array, color: number, p: Point, q: Point, r: Point) {
  const [x, y, z] = p;
  const ux = q[0] - x, uy = q[1] - y, vx = r[0] - x, vy = r[1] - y;
  const det = ux * vy - uy * vx;
  if (det === 0) return 0;
  const left = Math.ceil(Math.min(x, q[0], r[0])), right = Math.floor(Math.max(x, q[0], r[0]));
  const top = Math.ceil(Math.min(y, q[1], r[1])), bottom = Math.floor(Math.max(y, q[1], r[1]));
  // Include shared edges in both faces to avoid cracks from floating point rounding.
  for (let j = top; j <= bottom; j++) {
    for (let i = left; i <= right; i++) {
      const u = ((i - x) * vy - (j - y) * vx) / det;
      const v = ((j - y) * ux - (i - x) * uy) / det;
      if (u < -1e-9 || v < -1e-9 || u + v > 1 + 1e-9) continue;
      const d = z + u * (q[2] - z) + v * (r[2] - z);
      const index = j * stride + i;
      if (d > depth[index]!) {
        depth[index] = d;
        pixels[index] = color;
      }
    }
  }
  return (right - left + 1) * (bottom - top + 1);
}

// Small fixed stroke alphabet. No model text, external fonts or native canvas.
// Each pair of digits is one point on a 6 by 8 grid. Spaces lift the pen.
const glyphs: Record<string, string> = {
  T: '0060 3038', O: '105061675818070110', P: '08005061635404', F: '080060 0454',
  R: '08005061635404 3468', N: '08006860', I: '0060 3038 0868', S: '615010010314546567581807',
  M: '0800356068', E: '60000868 0454', C: '6150100107185867',
  X: '0068 0860', Y: '003460 3438', Z: '00600868', m: '0803 0413233438 3443536468',
};

function frame(pixels: Uint32Array, view: View) {
  const ink = 0x193d50, muted = 0x587383, accent = 0x117b7e;
  function line(x: number, y: number, dx: number, dy: number, width: number, color: number) {
    const steps = Math.ceil(Math.hypot(dx, dy) * samples);
    const radius = width * samples / 2;
    for (let k = 0; k <= steps; k++) {
      const cx = (x + dx * k / steps) * samples - 0.5, cy = (y + dy * k / steps) * samples - 0.5;
      for (let j = Math.ceil(cy - radius); j <= cy + radius; j++) {
        for (let i = Math.ceil(cx - radius); i <= cx + radius; i++) {
          if ((cx - i) ** 2 + (cy - j) ** 2 <= radius ** 2) pixels[j * stride + i] = color;
        }
      }
    }
  }
  function label(text: string, x: number, y: number, size: number, color: number) {
    for (const letter of text) {
      for (const path of glyphs[letter]!.split(' ')) {
        for (let i = 2; i < path.length; i += 2) {
          const u = Number(path[i - 2]), v = Number(path[i - 1]);
          line(x + u * size, y + v * size, (Number(path[i]) - u) * size, (Number(path[i + 1]) - v) * size, size * 1.18, color);
        }
      }
      x += size * 9;
    }
    return x;
  }
  pixels.fill(0xecf2f5);
  for (let y = 10 * samples; y < (PREVIEW_HEIGHT - 10) * samples; y++) {
    pixels.fill(0xffffff, y * stride + 6 * samples, (y + 1) * stride - 6 * samples);
  }
  line(31, 46, 19, 0, 4, accent);
  const end = label(view.title, 64, 38, 2, ink);
  line(end + 7, 38, 0, 16, 1, 0xb3c5cc);
  label('mm', end + 19, 40, 1.8, muted);
  line(30, 86, 340, 0, 1, 0xdce7eb);
  for (const i of [0, 1, 2] as const) {
    const dx = view.right[i], dy = -view.up[i];
    if (!dx && !dy) continue;
    const x = 330, y = view.title === 'ISOMETRIC' ? 55 : 65;
    const color = [ink, accent, 0xad5018][i]!;
    line(x, y, 26 * dx, 26 * dy, 2, color);
    for (const sign of [-1, 1]) line(x + 26 * dx, y + 26 * dy, -6 * dx + sign * 3 * dy, -6 * dy - sign * 3 * dx, 2, color);
    label('XYZ'[i]!, x + 39 * dx - 4, y + 39 * dy - 5, 1.25, color);
  }
}

const rowBytes = PREVIEW_WIDTH * 3 + 1; // one zero filter byte, then RGB
function downsample(rows: Buffer, pixels: Uint32Array, depth: Float64Array, panelIndex: number, y: number) {
  let out = y * rowBytes + 1 + panelIndex * panel * 3;
  let visible = false;
  for (let x = 0; x < panel; x++) {
    let red = 0, green = 0, blue = 0;
    for (let j = 0; j < samples; j++) {
      const start = (y * samples + j) * stride + x * samples;
      for (let i = 0; i < samples; i++) {
        const rgb = pixels[start + i]!;
        // Fade distant surfaces to distinguish a recessed floor from a flush face.
        // Depth spans [-0.5, 0.5], with -Infinity reserved for the background.
        const d = depth[start + i]!;
        if (d !== -Infinity) visible = true;
        const light = d === -Infinity ? 1 : 0.8 + 0.4 * d;
        red += (rgb >>> 16) * light;
        green += ((rgb >>> 8) & 255) * light;
        blue += (rgb & 255) * light;
      }
    }
    rows[out++] = Math.round(red / (samples * samples));
    rows[out++] = Math.round(green / (samples * samples));
    rows[out++] = Math.round(blue / (samples * samples));
  }
  return visible;
}

function chunk(type: string, data: Buffer) {
  const bytes = Buffer.alloc(data.length + 12);
  bytes.writeUInt32BE(data.length);
  bytes.write(type, 4);
  data.copy(bytes, 8);
  bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), bytes.length - 4);
  return bytes;
}

// Only called on the exact validated binary STL. Reuse a single panel's
// buffers and charge both facet count and raster area against the deadline.
export async function renderPreview(mesh: Buffer, bounds: Bounds, check: () => Promise<void>): Promise<Buffer> {
  await check();
  const pixels = new Uint32Array(stride * PREVIEW_HEIGHT * samples);
  const depth = new Float64Array(pixels.length);
  const rows = Buffer.alloc(rowBytes * PREVIEW_HEIGHT);
  for (const [index, view] of views.entries()) {
    const project = projection(view, mesh, bounds);
    frame(pixels, view);
    depth.fill(-Infinity);
    await check();
    let covered = 0, facets = 0;
    for (let offset = 96; offset < mesh.length; offset += 50) {
      covered += triangle(pixels, depth, shade(mesh, offset), project(offset), project(offset + 12), project(offset + 24));
      if (++facets >= 200 || covered >= 200_000) {
        await check();
        covered = facets = 0;
      }
    }
    let visible = false;
    for (let y = 0; y < PREVIEW_HEIGHT; y++) {
      if (y % 64 === 0) await check();
      if (downsample(rows, pixels, depth, index, y)) visible = true;
    }
    if (!visible) throw new Error('No visible facets at preview resolution');
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(PREVIEW_WIDTH);
  header.writeUInt32BE(PREVIEW_HEIGHT, 4);
  header[8] = 8;
  header[9] = 2;
  const compressed = await promisify(deflate)(rows);
  await check();
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
    chunk('IDAT', compressed), chunk('IEND', Buffer.alloc(0)),
  ]);
}
