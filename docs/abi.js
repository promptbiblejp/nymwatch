// Tiny ABI helpers: enough for the five read calls the page makes, so no library is needed.
export const pad = (addr) => addr.slice(2).toLowerCase().padStart(64, '0');
export const callData = { balanceOf: (a) => `0x70a08231${pad(a)}`, decimals: '0x313ce567', symbol: '0x95d89b41' };
export const big = (hex) => (hex && hex !== '0x' ? BigInt(hex) : 0n);
export function decodeString(hex) {
  const h = hex.slice(2);
  const len = Number(BigInt(`0x${h.slice(64, 128)}`));
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) bytes[i] = parseInt(h.slice(128 + i * 2, 130 + i * 2), 16);
  return new TextDecoder().decode(bytes);
}
export function units(value, decimals, show = 6) {
  const base = 10n ** BigInt(decimals);
  const whole = value / base;
  const frac = (value % base).toString().padStart(decimals, '0').slice(0, show).replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : `${whole}`;
}
