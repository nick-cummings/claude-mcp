import { describe, expect, it } from 'vitest';
import { Gif } from '../src/cad/gif.js';

// Decode the GIF stream independently. The dictionary holds expanded byte
// strings, unlike the writer's table of prefix and suffix codes.
function decode(gif: Buffer) {
  expect(gif.toString('ascii', 0, 6)).toBe('GIF89a');
  const width = gif.readUInt16LE(6), height = gif.readUInt16LE(8);
  expect(gif.subarray(13,32).toString('latin1')).toBe('\x21\xff\x0bNETSCAPE2.0\x03\x01\x00\x00\x00');
  let pos = 32;
  const frames = [];
  while (gif[pos] !== 0x3b) {
    expect(gif.readUInt16BE(pos)).toBe(0x21f9);
    const delay = gif.readUInt16LE(pos+4);
    expect(gif[pos+8]).toBe(0x2c);
    expect(gif.readUInt16LE(pos+13)).toBe(width);
    expect(gif.readUInt16LE(pos+15)).toBe(height);
    expect(gif[pos+17]).toBe(0x87);
    const palette = gif.subarray(pos+18, pos+18+768);
    pos += 18+768;
    expect(gif[pos++]).toBe(8);
    const blocks: Buffer[] = [];
    while (gif[pos]) {
      const size = gif[pos++]!;
      blocks.push(gif.subarray(pos,pos+size));
      pos += size;
    }
    pos++;
    const data = Buffer.concat(blocks);
    const colors = new Uint32Array(width*height);
    let clears = 0, out = 0, bit = 0, size = 9;
    const table = Array.from({ length: 256 }, (_,i) => [i]);
    let previous: number[] | undefined;
    for (;;) {
      if (bit + size > data.length*8) throw new Error('Missing end code');
      let code = 0;
      for (let i = 0; i < size; i++,bit++) code |= ((data[bit >> 3]! >> (bit % 8)) & 1) << i;
      if (code === 257) break;
      if (code === 256) {
        clears++;
        previous = undefined;
        table.length = 258;
        size = 9;
        continue;
      }
      const entry: number[] = code === table.length ? [...previous!, previous![0]!] : table[code]!;
      for (const index of entry) colors[out++] = palette.readUIntBE(3 * index, 3);
      if (previous && table.length < 4096) {
        table.push([...previous,entry[0]!]);
        if (table.length === 2 ** size && size < 12) size++;
      }
      previous = entry;
    }
    expect(out).toBe(colors.length);
    frames.push({ colors, delay, clears });
  }
  expect(pos+1).toBe(gif.length);
  return frames;
}

describe('animated GIF output', () => {
  it('preserves independent colors and delays when the renderer reuses a frame buffer', () => {
    const gif = new Gif(2,2,4000);
    const pixels = Uint32Array.of(0xfdfdfd,0x114466,0x169d9b,0xe48d29);
    const copy = pixels.slice();
    gif.add(pixels, 8);
    pixels.fill(0x334455);
    gif.add(pixels, 115);
    expect(decode(gif.finish())).toEqual([
      { colors: copy, delay: 8, clears: 1 }, { colors: pixels, delay: 115, clears: 1 },
    ]);
  });

  it('expands the code width before a boundary end code and resets on a full dictionary', () => {
    const tiny = new Gif(255,1,1500);
    const ramp = Uint32Array.from({ length: 255 }, (_,i) => i * 0x010101);
    tiny.add(ramp, 10);
    expect(decode(tiny.finish())[0]!.colors).toEqual(ramp);

    let seed = 42;
    const gif = new Gif(640,420,500_000);
    const pixels = Uint32Array.from({ length: 640*420 }, () => {
      seed = Math.imul(seed,1664525) + 1013904223;
      return (seed >>> 24) * 0x010101;
    });
    gif.add(pixels, 10);
    const [frame] = decode(gif.finish());
    expect(frame!.clears).toBeGreaterThan(2);
    expect(Buffer.from(frame!.colors.buffer).equals(Buffer.from(pixels.buffer))).toBe(true);
  });

  it('adapts to gradients deterministically, preserving the dominant background and distinct hues', () => {
    const pixels = Uint32Array.from({ length: 3072 }, (_,i) =>
      i < 1024 ? 0xffffff : i < 2048 ? 0x008070 + i%128 + (i%7)*65536 : 0xc07000 + i%32 + (i%81)*256);
    const encode = () => {
      const gif = new Gif(32,96,10_000);
      gif.add(pixels, 8);
      return gif.finish();
    };
    const first = encode();
    expect(encode().equals(first)).toBe(true);
    const { colors } = decode(first)[0]!;
    expect(colors[0]).toBe(0xffffff);
    for (const shift of [0,8,16]) {
      const channel = (value: number) => value >> shift & 255;
      expect(colors.every((v,i) => Math.abs(channel(v) - channel(pixels[i]!)) <= 8)).toBe(true);
    }
  });

  it('counts the trailer, palettes and every frame toward the output budget', () => {
    const encode = (limit: number) => {
      const gif = new Gif(1,1,limit);
      gif.add(Uint32Array.of(0), 2);
      gif.add(Uint32Array.of(1), 5);
      return gif.finish();
    };
    const size = encode(5000).length;
    expect(encode(size)).toHaveLength(size);
    for (const limit of [0, 60, size-1]) expect(() => encode(limit)).toThrowError(expect.objectContaining({
      code: 'CAD_OUTPUT_TOO_LARGE',
    }));
    expect(() => new Gif(1,65536,5000)).toThrow(RangeError);
    const gif = new Gif(1,1,5000);
    expect(() => gif.add(new Uint32Array(2), 1)).toThrow(RangeError);
    expect(() => gif.add(new Uint32Array(1), -1)).toThrow(RangeError);
    expect(() => gif.finish()).toThrow(RangeError);
  });
});
