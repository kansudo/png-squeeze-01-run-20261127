// png-squeeze: squeeze 1280x720 RGBA screenshots into the smallest PNG.
// One program, Node 22, standard library only (node:fs, node:path, node:zlib).
// It decodes each input PNG, picks the smallest lossless representation
// (palette, grey, grey+alpha, RGB or RGBA), chooses each row's filter by
// estimated entropy, and deflates with the best of a few zlib settings.
// Deterministic: no clock, no randomness, no environment-dependent choices.

import { readdirSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { inflateSync, deflateSync } from 'node:zlib';

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---------- PNG decoding ----------

function paeth(left, above, upLeft) {
  const p = left + above - upLeft;
  const pa = Math.abs(p - left);
  const pb = Math.abs(p - above);
  const pc = Math.abs(p - upLeft);
  if (pa <= pb && pa <= pc) return left;
  if (pb <= pc) return above;
  return upLeft;
}

// Unfilter one row: `data` holds the filtered bytes (no filter byte),
// `prev` the previous row's raw bytes (null for the first row).
function unfilterRow(type, data, out, prev, bpp) {
  const n = data.length;
  if (type === 0) {
    out.set(data);
    return;
  }
  for (let i = 0; i < n; i++) {
    const left = i >= bpp ? out[i - bpp] : 0;
    const up = prev ? prev[i] : 0;
    const upLeft = prev && i >= bpp ? prev[i - bpp] : 0;
    let v = data[i];
    if (type === 1) v = (v + left) & 255;
    else if (type === 2) v = (v + up) & 255;
    else if (type === 3) v = (v + ((left + up) >> 1)) & 255;
    else if (type === 4) v = (v + paeth(left, up, upLeft)) & 255;
    out[i] = v;
  }
}

// Decode a PNG file (bit depth 8, non-interlaced) into RGBA bytes.
function decodePng(buf) {
  if (buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4e || buf[3] !== 0x47) {
    throw new Error('not a PNG');
  }
  let pos = 8;
  let width = 0;
  let height = 0;
  let colorType = 6;
  let palette = null;
  let trns = null;
  const idat = [];
  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      if (data[8] !== 8) throw new Error('bit depth is not 8');
      if (data[12] !== 0) throw new Error('interlaced PNG');
      colorType = data[9];
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    pos += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const channels = colorType === 0 ? 1 : colorType === 2 ? 3 : colorType === 3 ? 1 : colorType === 4 ? 2 : 4;
  const stride = width * channels;
  const rgba = new Uint8Array(width * height * 4);
  let prev = null;
  let p = 0;
  for (let y = 0; y < height; y++) {
    const filterType = raw[p++];
    const row = raw.subarray(p, p + stride);
    p += stride;
    const out = new Uint8Array(stride);
    unfilterRow(filterType, row, out, prev, channels);
    prev = out;
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      if (colorType === 6) {
        rgba[o] = out[x * 4];
        rgba[o + 1] = out[x * 4 + 1];
        rgba[o + 2] = out[x * 4 + 2];
        rgba[o + 3] = out[x * 4 + 3];
      } else if (colorType === 2) {
        rgba[o] = out[x * 3];
        rgba[o + 1] = out[x * 3 + 1];
        rgba[o + 2] = out[x * 3 + 2];
        rgba[o + 3] = 255;
      } else if (colorType === 0) {
        rgba[o] = out[x];
        rgba[o + 1] = out[x];
        rgba[o + 2] = out[x];
        rgba[o + 3] = 255;
      } else if (colorType === 4) {
        rgba[o] = out[x * 2];
        rgba[o + 1] = out[x * 2];
        rgba[o + 2] = out[x * 2];
        rgba[o + 3] = out[x * 2 + 1];
      } else if (colorType === 3) {
        const idx = out[x];
        rgba[o] = palette[idx * 3];
        rgba[o + 1] = palette[idx * 3 + 1];
        rgba[o + 2] = palette[idx * 3 + 2];
        rgba[o + 3] = trns && idx < trns.length ? trns[idx] : 255;
      }
    }
  }
  return { width, height, rgba };
}

// ---------- Representation choice ----------

// Scan the image once: distinct RGBA colours (counted up to 257),
// whether every pixel is grey, and the alpha range.
function analyze(rgba) {
  const colors = new Map();
  let grey = true;
  let minA = 255;
  let maxA = 0;
  for (let i = 0; i < rgba.length; i += 4) {
    const r = rgba[i];
    const g = rgba[i + 1];
    const b = rgba[i + 2];
    const a = rgba[i + 3];
    if (r !== g || g !== b) grey = false;
    if (a < minA) minA = a;
    if (a > maxA) maxA = a;
    if (colors.size <= 256) {
      const key = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
      if (!colors.has(key)) colors.set(key, colors.size);
    }
  }
  return { colors, grey, opaque: minA === 255 };
}

// Pick the smallest lossless layout and build its plane bytes.
// Returns { colorType, bpp, plane, palette, trns }.
function layout(image) {
  const { width, height, rgba } = image;
  const n = width * height;
  const info = analyze(rgba);
  if (info.colors.size <= 256) {
    // Palette: one index byte per pixel. Sort the palette by luminance so
    // that neighbouring indices hold similar colours: the index plane then
    // varies smoothly and the row filters compress it far better than
    // first-seen order, where similar colours can sit far apart.
    const entries = [...info.colors.keys()].sort((a, b) => {
      const la = 299 * ((a >>> 24) & 255) + 587 * ((a >>> 16) & 255) + 114 * ((a >>> 8) & 255);
      const lb = 299 * ((b >>> 24) & 255) + 587 * ((b >>> 16) & 255) + 114 * ((b >>> 8) & 255);
      return la - lb || a - b;
    });
    const remap = new Map();
    entries.forEach((key, idx) => remap.set(key, idx));
    const plane = new Uint8Array(n);
    const palette = new Uint8Array(entries.length * 3);
    const alphas = new Uint8Array(entries.length);
    entries.forEach((key, idx) => {
      palette[idx * 3] = (key >>> 24) & 255;
      palette[idx * 3 + 1] = (key >>> 16) & 255;
      palette[idx * 3 + 2] = (key >>> 8) & 255;
      alphas[idx] = key & 255;
    });
    for (let i = 0, p = 0; i < rgba.length; i += 4, p++) {
      const key = ((rgba[i] << 24) | (rgba[i + 1] << 16) | (rgba[i + 2] << 8) | rgba[i + 3]) >>> 0;
      plane[p] = remap.get(key);
    }
    let trns = null;
    if (!info.opaque) {
      let last = alphas.length;
      while (last > 0 && alphas[last - 1] === 255) last--;
      trns = alphas.subarray(0, last);
    }
    return { colorType: 3, bpp: 1, plane, palette, trns };
  }
  if (info.grey) {
    if (info.opaque) {
      const plane = new Uint8Array(n);
      for (let i = 0, p = 0; i < rgba.length; i += 4, p++) plane[p] = rgba[i];
      return { colorType: 0, bpp: 1, plane, palette: null, trns: null };
    }
    const plane = new Uint8Array(n * 2);
    for (let i = 0, p = 0; i < rgba.length; i += 4, p += 2) {
      plane[p] = rgba[i];
      plane[p + 1] = rgba[i + 3];
    }
    return { colorType: 4, bpp: 2, plane, palette: null, trns: null };
  }
  if (info.opaque) {
    const plane = new Uint8Array(n * 3);
    for (let i = 0, p = 0; i < rgba.length; i += 4, p += 3) {
      plane[p] = rgba[i];
      plane[p + 1] = rgba[i + 1];
      plane[p + 2] = rgba[i + 2];
    }
    return { colorType: 2, bpp: 3, plane, palette: null, trns: null };
  }
  return { colorType: 6, bpp: 4, plane: rgba, palette: null, trns: null };
}

// ---------- Filtering ----------

// n * log2(n), precomputed so entropy scoring is table lookups.
const LOG_TABLE = new Float64Array(6000);
for (let i = 1; i < LOG_TABLE.length; i++) LOG_TABLE[i] = i * Math.log2(i);

// Filter one row of the plane (width*bpp bytes) with the given filter type
// into `out`, and return its entropy score (higher = more compressible).
function filterAndScore(row, prev, bpp, type, out, freq) {
  freq.fill(0);
  const n = row.length;
  if (type === 0) {
    for (let i = 0; i < n; i++) {
      const v = row[i];
      out[i] = v;
      freq[v]++;
    }
  } else if (type === 1) {
    for (let i = 0; i < n; i++) {
      const left = i >= bpp ? row[i - bpp] : 0;
      const v = (row[i] - left) & 255;
      out[i] = v;
      freq[v]++;
    }
  } else if (type === 2) {
    for (let i = 0; i < n; i++) {
      const up = prev ? prev[i] : 0;
      const v = (row[i] - up) & 255;
      out[i] = v;
      freq[v]++;
    }
  } else if (type === 3) {
    for (let i = 0; i < n; i++) {
      const left = i >= bpp ? row[i - bpp] : 0;
      const up = prev ? prev[i] : 0;
      const v = (row[i] - ((left + up) >> 1)) & 255;
      out[i] = v;
      freq[v]++;
    }
  } else {
    for (let i = 0; i < n; i++) {
      const left = i >= bpp ? row[i - bpp] : 0;
      const up = prev ? prev[i] : 0;
      const upLeft = prev && i >= bpp ? prev[i - bpp] : 0;
      const v = (row[i] - paeth(left, up, upLeft)) & 255;
      out[i] = v;
      freq[v]++;
    }
  }
  let score = 0;
  for (let c = 0; c < 256; c++) {
    const f = freq[c];
    if (f) score += LOG_TABLE[f];
  }
  return score;
}

// Sum of absolute values of the filtered bytes read as signed (-128..127).
function msadScore(out) {
  let s = 0;
  for (let i = 0; i < out.length; i++) {
    const v = out[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// Filter every row, picking each row's filter by the given mode, and return
// the filtered stream (filter byte + filtered bytes per row).
// mode: 'entropy' (lowest per-row entropy), 'msad' (lowest sum of absolute
// signed bytes), or a fixed filter 'none' | 'sub' | 'up' | 'avg' | 'paeth'.
// A per-row entropy choice is not always best: on flat screenshots the raw
// bytes repeat across rows, and deflate's matches exploit that better than
// any filtered form, so the fixed filters compete on equal footing.
function filterAll(plane, width, height, bpp, mode = 'entropy') {
  const stride = width * bpp;
  const out = new Uint8Array((stride + 1) * height);
  const scratch = new Uint8Array(stride);
  const best = new Uint8Array(stride);
  const freq = new Uint32Array(256);
  const fixed = { none: 0, sub: 1, up: 2, avg: 3, paeth: 4 }[mode];
  const types = fixed === undefined ? [0, 1, 2, 3, 4] : [fixed];
  let prev = null;
  let o = 0;
  for (let y = 0; y < height; y++) {
    const row = plane.subarray(y * stride, (y + 1) * stride);
    let bestType = 0;
    let bestScore = mode === 'msad' ? Infinity : -1;
    for (const type of types) {
      const score = filterAndScore(row, prev, bpp, type, scratch, freq);
      const cmp = mode === 'msad' ? msadScore(scratch) : score;
      const better = mode === 'msad' ? cmp < bestScore : cmp > bestScore;
      if (better) {
        bestScore = cmp;
        bestType = type;
        best.set(scratch);
      }
    }
    out[o++] = bestType;
    out.set(best, o);
    o += stride;
    prev = row;
  }
  return out;
}

// ---------- PNG writing ----------

const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[n] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'ascii');
  Buffer.from(data).copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

function ihdr(width, height, colorType) {
  const data = Buffer.alloc(13);
  data.writeUInt32BE(width, 0);
  data.writeUInt32BE(height, 4);
  data[8] = 8; // bit depth
  data[9] = colorType;
  data[10] = 0; // compression
  data[11] = 0; // filter
  data[12] = 0; // interlace
  return data;
}

// Deflate the filtered stream with the best of a few zlib settings.
function bestDeflate(filtered) {
  const tries = [
    { level: 9, memLevel: 9 },
    { level: 9, memLevel: 8 },
  ];
  let best = null;
  for (const opts of tries) {
    const out = deflateSync(filtered, opts);
    if (!best || out.length < best.length) best = out;
  }
  return best;
}

// Try every layout and filter strategy, rank them with a fast deflate,
// then deflate the best two fully and keep the smallest. The fast ranking
// orders the strategies the same way the full deflate does on these images.
function bestFiltered(layouts, width, height) {
  const modes = ['entropy', 'msad', 'none', 'sub', 'up', 'paeth'];
  const ranked = [];
  for (const lay of layouts) {
    for (const mode of modes) {
      const filtered = filterAll(lay.plane, width, height, lay.bpp, mode);
      const quick = deflateSync(filtered, { level: 6, memLevel: 8 });
      ranked.push({ lay, filtered, size: quick.length });
    }
  }
  ranked.sort((a, b) => a.size - b.size);
  let best = null;
  for (const cand of ranked.slice(0, 2)) {
    const out = bestDeflate(cand.filtered);
    if (!best || out.length < best.length) best = { bytes: out, lay: cand.lay };
  }
  return best;
}

function encodePng(image) {
  const lay = layout(image);
  // A grey image with at most 256 colours can go as a palette or as grey:
  // the palette's indices are ranks of the grey values, which filter
  // differently from the grey values themselves, so try both layouts.
  const layouts = [lay];
  if (lay.colorType === 3) {
    const info = analyze(image.rgba);
    if (info.grey) {
      const n = image.width * image.height;
      const plane = new Uint8Array(n);
      for (let i = 0, p = 0; i < image.rgba.length; i += 4, p++) plane[p] = image.rgba[i];
      layouts.push({ colorType: 0, bpp: 1, plane, palette: null, trns: null });
    }
  }
  const { bytes, lay: bestLay } = bestFiltered(layouts, image.width, image.height);
  const compressed = bytes;
  const parts = [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])];
  parts.push(chunk('IHDR', ihdr(image.width, image.height, bestLay.colorType)));
  if (bestLay.palette) parts.push(chunk('PLTE', bestLay.palette));
  if (bestLay.trns) parts.push(chunk('tRNS', bestLay.trns));
  parts.push(chunk('IDAT', compressed));
  parts.push(chunk('IEND', new Uint8Array(0)));
  return { bytes: Buffer.concat(parts), colorType: bestLay.colorType };
}

// ---------- Main ----------

for (const id of readdirSync(INPUT_DIR).sort()) {
  const inPath = join(INPUT_DIR, id, 'image.png');
  const image = decodePng(readFileSync(inPath));
  const { bytes, colorType } = encodePng(image);
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'image.png'), bytes);
  console.log(`${id}: ${bytes.length} bytes (color type ${colorType})`);
}
