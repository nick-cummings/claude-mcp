// Every finite binary64 value is an integer times 2^-1074. Work in those
// common units to avoid rounding small differences into exact equality.
export function exact(value: number) {
  const bits = new DataView(new ArrayBuffer(8));
  bits.setFloat64(0, Math.abs(value));
  const exponent = (bits.getUint32(0) >>> 20) & 0x7ff;
  const fraction = bits.getBigUint64(0) & ((1n << 52n) - 1n);
  const units = exponent ? ((1n << 52n) | fraction) << BigInt(exponent - 1) : fraction;
  return value < 0 ? -units : units;
}
