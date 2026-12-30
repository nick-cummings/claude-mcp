import { CadError } from './render.js';

type Bin = { rgb: number[]; count: number; index: number };
const channels = [0, 1, 2] as const;

// Split the widest channel, favoring well-populated regions. Average the
// original RGB samples so whites and solid colors survive quantization.
function box(bins: Bin[]) {
  const lo = [255,255,255], hi = [0,0,0], sum = [0,0,0];
  let count = 0;
  for (const b of bins) {
    count += b.count;
    for (const k of channels) {
      const v = b.rgb[k]! / b.count;
      sum[k] = sum[k]! + b.rgb[k]!;
      lo[k] = Math.min(lo[k]!, v);
      hi[k] = Math.max(hi[k]!, v);
    }
  }
  const span = (k: number) => hi[k]! - lo[k]!;
  const axis = channels.reduce((a,b) => span(a) >= span(b) ? a : b);
  return { bins, axis, split: (lo[axis]! + hi[axis]!) / 2, score: span(axis) * Math.sqrt(count),
    rgb: sum.map(v => Math.round(v / count)) };
}

function indexed(pixels: Uint32Array) {
  // Preserve every color if the frame fits. Otherwise keep the histogram
  // bounded even when antialiasing produces many slightly different shades.
  const colors = new Map<number, Bin>();
  let mask = 0xffffff;
  for (const p of pixels) {
    if (colors.has(p)) continue;
    colors.set(p, { rgb: [p >> 16, p >> 8 & 255, p & 255], count: 1, index: 0 });
    if (colors.size > 256) { mask = 0xf8f8f8; break; }
  }
  if (mask !== 0xffffff) {
    colors.clear();
    for (const p of pixels) {
      const key = p & mask;
      let bin = colors.get(key);
      if (!bin) colors.set(key, bin = { rgb: [0,0,0], count: 0, index: 0 });
      bin.count++;
      bin.rgb[0] = bin.rgb[0]! + (p >> 16);
      bin.rgb[1] = bin.rgb[1]! + (p >> 8 & 255);
      bin.rgb[2] = bin.rgb[2]! + (p & 255);
    }
  }
  const boxes = colors.size <= 256 ? Array.from(colors.values(), b => box([b])) : [box([...colors.values()])];
  while (boxes.length < 256 && boxes.length < colors.size) {
    const id = boxes.reduce((i,b,j) => boxes[i]!.score >= b.score ? i : j, 0);
    const { bins, axis, split } = boxes[id]!;
    const left: Bin[] = [], right: Bin[] = [];
    for (const b of bins) (b.rgb[axis]! < split * b.count ? left : right).push(b);
    boxes[id] = box(left);
    boxes.push(box(right));
  }
  const palette = Buffer.alloc(768);
  boxes.forEach(({ bins, rgb }, index) => {
    palette.set(rgb, index * 3);
    for (const b of bins) b.index = index;
  });
  const indices = new Uint8Array(pixels.length);
  for (let i = 0; i < pixels.length; i++) indices[i] = colors.get(pixels[i]! & mask)!.index;
  return { palette, indices };
}

function tooLarge(): never { throw new CadError('CAD_OUTPUT_TOO_LARGE'); }

// GIF LZW stores codes least significant bit first in 255-byte sub-blocks.
// The decoder adds a dictionary entry one emitted code later than the encoder.
function lzw(indices: Uint8Array, limit: number) {
  if (limit < 1) tooLarge();
  const out = Buffer.alloc(Math.min(limit, indices.length * 2 + 16));
  let pos = 0, block = -1, bits = 0, used = 0, width = 9, next = 258;
  function byte(value: number) {
    if (block < 0 || pos - block === 256) block = pos++;
    if (pos >= out.length) tooLarge();
    out[pos++] = value;
    out[block] = pos - block - 1;
  }
  function emit(code: number) {
    bits |= code << used;
    used += width;
    while (used >= 8) { byte(bits & 255); bits >>>= 8; used -= 8; }
    if (next === 1 << width && width < 12) width++;
  }
  const dictionary = new Map<number, number>();
  emit(256);
  let prefix = indices[0]!;
  for (let i = 1; i < indices.length; i++) {
    const value = indices[i]!, key = prefix * 256 + value;
    const code = dictionary.get(key);
    if (code !== undefined) { prefix = code; continue; }
    emit(prefix);
    if (next < 4096) dictionary.set(key, next++);
    else { emit(256); dictionary.clear(); width = 9; next = 258; }
    prefix = value;
  }
  emit(prefix);
  emit(257);
  if (used) byte(bits);
  if (pos >= out.length) tooLarge();
  out[pos++] = 0;
  return Buffer.from(out.subarray(0, pos));
}

const word = (n: number) => [n & 255, n >> 8];
const valid = (n: number) => Number.isInteger(n) && n > 0 && n <= 65535;

export class Gif {
  private readonly frames: Buffer[];
  private remaining: number;

  constructor(private readonly width: number, private readonly height: number, maxBytes: number) {
    if (!valid(width) || !valid(height)) throw new RangeError('Invalid GIF dimensions');
    const header = Buffer.concat([
      Buffer.from('GIF89a'), Buffer.from([...word(width), ...word(height), 0x70, 0, 0]),
      Buffer.from('\x21\xff\x0bNETSCAPE2.0\x03\x01\x00\x00\x00', 'latin1'),
    ]);
    this.frames = [header];
    this.remaining = maxBytes - header.length - 1; // Reserve the trailer.
    if (this.remaining < 0) tooLarge();
  }

  add(pixels: Uint32Array, delayCs: number) {
    if (pixels.length !== this.width * this.height || !valid(delayCs)) throw new RangeError('Invalid GIF frame');
    const header = Buffer.from([
      0x21,0xf9,4,4, ...word(delayCs), 0,0,
      0x2c,0,0,0,0, ...word(this.width), ...word(this.height), 0x87,
    ]);
    const { palette, indices } = indexed(pixels);
    const available = this.remaining - header.length - palette.length - 1;
    const blocks = lzw(indices, available);
    this.frames.push(header, palette, Buffer.from([8]), blocks);
    this.remaining = available - blocks.length;
  }

  finish() {
    if (this.frames.length === 1) throw new RangeError('No GIF frames');
    return Buffer.concat([...this.frames, Buffer.from([0x3b])]);
  }
}
