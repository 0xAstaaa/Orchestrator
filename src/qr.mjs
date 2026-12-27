/** QR codes for short links: bytes, error correction M, versions 1 to 10. Returns rows of 0 and 1. */
const WORDS = [26, 44, 70, 100, 134, 172, 196, 242, 292, 346], CHECK = [10, 16, 26, 18, 24, 16, 18, 22, 22, 26], BLOCKS = [1, 1, 1, 2, 2, 4, 4, 4, 5, 5];
const SPOTS = [[], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34], [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50]];

const times = (x, y) => { let z = 0; for (let i = 7; i >= 0; i--) { z = (z << 1) ^ ((z >>> 7) * 0x11d); z ^= ((y >>> i) & 1) * x; } return z; };
function divisor(degree) {
  const out = Array(degree).fill(0);
  out[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < degree; j++) { out[j] = times(out[j], root); if (j + 1 < degree) out[j] ^= out[j + 1]; }
    root = times(root, 2);
  }
  return out;
}
function remainder(data, by) {
  const out = by.map(() => 0);
  for (const b of data) { const factor = b ^ out.shift(); out.push(0); by.forEach((c, i) => { out[i] ^= times(c, factor); }); }
  return out;
}

export function qrCode(text) {
  const bytes = [...Buffer.from(text, 'utf8')];
  let v = 1;
  for (; v <= 10; v++) if (bytes.length * 8 + 4 + (v < 10 ? 8 : 16) <= (WORDS[v - 1] - CHECK[v - 1] * BLOCKS[v - 1]) * 8) break;
  if (v > 10) throw new Error('That is too long for a code.');
  const room = WORDS[v - 1] - CHECK[v - 1] * BLOCKS[v - 1], bits = [];
  const put = (value, n) => { for (let i = n - 1; i >= 0; i--) bits.push((value >>> i) & 1); };
  put(4, 4); put(bytes.length, v < 10 ? 8 : 16); for (const b of bytes) put(b, 8);
  put(0, Math.min(4, room * 8 - bits.length)); put(0, (8 - (bits.length % 8)) % 8);
  const data = [];
  for (let i = 0; i < bits.length; i += 8) data.push(parseInt(bits.slice(i, i + 8).join(''), 2));
  for (let pad = 0xec; data.length < room; pad ^= 0xec ^ 0x11) data.push(pad);

  // Blocks, each with its own check words, then woven together.
  const n = BLOCKS[v - 1], check = CHECK[v - 1], short = Math.floor(WORDS[v - 1] / n), shorts = n - (WORDS[v - 1] % n), by = divisor(check), blocks = [];
  for (let i = 0, k = 0; i < n; i++) {
    const part = data.slice(k, k + short - check + (i < shorts ? 0 : 1));
    k += part.length;
    const ec = remainder(part, by);
    if (i < shorts) part.push(null);
    blocks.push([...part, ...ec]);
  }
  const all = [];
  for (let i = 0; i < blocks[0].length; i++) for (const b of blocks) if (b[i] !== null) all.push(b[i]);

  const size = v * 4 + 17, grid = Array.from({ length: size }, () => Array(size).fill(0)), fixed = Array.from({ length: size }, () => Array(size).fill(false));
  const set = (x, y, on) => { grid[y][x] = on ? 1 : 0; fixed[y][x] = true; };
  for (let i = 0; i < size; i++) { set(6, i, i % 2 === 0); set(i, 6, i % 2 === 0); }
  for (const [cx, cy] of [[3, 3], [size - 4, 3], [3, size - 4]]) for (let dy = -4; dy <= 4; dy++) for (let dx = -4; dx <= 4; dx++) {
    const d = Math.max(Math.abs(dx), Math.abs(dy)), x = cx + dx, y = cy + dy;
    if (x >= 0 && x < size && y >= 0 && y < size) set(x, y, d !== 2 && d !== 4);
  }
  const spots = SPOTS[v - 1], last = spots.length - 1;
  spots.forEach((cx, i) => spots.forEach((cy, j) => {
    if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) return;
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) set(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
  }));
  const form = (mask) => { // error correction M is 00
    let rem = mask;
    for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
    const f = ((mask << 10) | rem) ^ 0x5412, bit = (i) => (f >>> i) & 1;
    for (let i = 0; i <= 5; i++) set(8, i, bit(i));
    set(8, 7, bit(6)); set(8, 8, bit(7)); set(7, 8, bit(8));
    for (let i = 9; i < 15; i++) set(14 - i, 8, bit(i));
    for (let i = 0; i < 8; i++) set(size - 1 - i, 8, bit(i));
    for (let i = 8; i < 15; i++) set(8, size - 15 + i, bit(i));
    set(8, size - 8, 1);
  };
  form(0);
  if (v >= 7) {
    let rem = v;
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
    const f = (v << 12) | rem;
    for (let i = 0; i < 18; i++) { const a = size - 11 + (i % 3), b = Math.floor(i / 3), on = (f >>> i) & 1; set(a, b, on); set(b, a, on); }
  }
  let i = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let up = 0; up < size; up++) for (let j = 0; j < 2; j++) {
      const x = right - j, y = ((right + 1) & 2) === 0 ? size - 1 - up : up;
      if (!fixed[y][x] && i < all.length * 8) { grid[y][x] = (all[i >>> 3] >>> (7 - (i & 7))) & 1; i++; }
    }
  }
  const MASKS = [(x, y) => (x + y) % 2, (x, y) => y % 2, (x) => x % 3, (x, y) => (x + y) % 3, (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2, (x, y) => ((x * y) % 2) + ((x * y) % 3), (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2, (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2];
  const flip = (m) => { for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) if (!fixed[y][x] && MASKS[m](x, y) === 0) grid[y][x] ^= 1; };
  /** How hard a pattern is to read: long runs, blocks, shapes like the corners, and too much of one colour. */
  const cost = () => {
    let sum = 0, dark = 0;
    const lines = [...grid, ...grid.map((_, x) => grid.map((row) => row[x]))];
    for (const l of lines) {
      const s = l.join('');
      for (const run of s.match(/0{5,}|1{5,}/g) ?? []) sum += run.length - 2;
      for (let k = 0; k + 11 <= size; k++) if (['10111010000', '00001011101'].includes(s.slice(k, k + 11))) sum += 40;
    }
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) { dark += grid[y][x]; if (x && y && grid[y][x] === grid[y - 1][x] && grid[y][x] === grid[y][x - 1] && grid[y][x] === grid[y - 1][x - 1]) sum += 3; }
    return sum + Math.floor(Math.abs(dark * 20 - size * size * 10) / (size * size)) * 10;
  };
  let best = 0, least = Infinity;
  for (let m = 0; m < 8; m++) { flip(m); form(m); const c = cost(); if (c < least) { least = c; best = m; } flip(m); }
  flip(best);
  form(best);
  return grid.map((row) => row.join(''));
}
