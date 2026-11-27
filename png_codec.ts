import { deflateSync, inflateSync, constants as zc } from 'node:zlib';

const PNG_SIG = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(buf: Uint8Array, start: number, end: number): number {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = p >= a ? p - a : a - p;
  const pb = p >= b ? p - b : b - p;
  const pc = p >= c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

export interface DecodedImage {
  width: number;
  height: number;
  rgba: Uint8Array;
}

export function decodeInputPng(bytes: Uint8Array): DecodedImage {
  let pos = 8;
  let width = 0;
  let height = 0;
  let colorType = 6;
  const idatParts: Uint8Array[] = [];

  while (pos < bytes.length) {
    const len = ((bytes[pos] << 24) | (bytes[pos + 1] << 16) | (bytes[pos + 2] << 8) | bytes[pos + 3]) >>> 0;
    const type = String.fromCharCode(bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7]);
    const dataStart = pos + 8;
    const dataEnd = dataStart + len;
    if (type === 'IHDR') {
      width = ((bytes[dataStart] << 24) | (bytes[dataStart + 1] << 16) | (bytes[dataStart + 2] << 8) | bytes[dataStart + 3]) >>> 0;
      height = ((bytes[dataStart + 4] << 24) | (bytes[dataStart + 5] << 16) | (bytes[dataStart + 6] << 8) | bytes[dataStart + 7]) >>> 0;
      colorType = bytes[dataStart + 9];
    } else if (type === 'IDAT') {
      idatParts.push(bytes.subarray(dataStart, dataEnd));
    } else if (type === 'IEND') {
      break;
    }
    pos = dataEnd + 4;
  }

  const totalIdat = idatParts.reduce((s, p) => s + p.length, 0);
  const compressed = new Uint8Array(totalIdat);
  let off = 0;
  for (const p of idatParts) {
    compressed.set(p, off);
    off += p.length;
  }
  const raw = new Uint8Array(inflateSync(compressed));
  const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 4 ? 2 : 1;
  const stride = width * bpp;
  const out = new Uint8Array(width * height * bpp);

  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const dst = y * stride;
    const prev = (y - 1) * stride;
    for (let x = 0; x < stride; x++) {
      const val = raw[src + x];
      const a = x >= bpp ? out[dst + x - bpp] : 0;
      const b = y > 0 ? out[prev + x] : 0;
      const c = y > 0 && x >= bpp ? out[prev + x - bpp] : 0;
      let recon = val;
      if (f === 1) recon = (val + a) & 0xff;
      else if (f === 2) recon = (val + b) & 0xff;
      else if (f === 3) recon = (val + ((a + b) >> 1)) & 0xff;
      else if (f === 4) recon = (val + paeth(a, b, c)) & 0xff;
      out[dst + x] = recon;
    }
  }

  if (colorType === 6) return { width, height, rgba: out };
  throw new Error(`Unsupported input colorType: ${colorType}`);
}

function buildChunk(type: string, data: Uint8Array): Uint8Array {
  const chunk = new Uint8Array(12 + data.length);
  const dv = new DataView(chunk.buffer);
  dv.setUint32(0, data.length);
  chunk[4] = type.charCodeAt(0);
  chunk[5] = type.charCodeAt(1);
  chunk[6] = type.charCodeAt(2);
  chunk[7] = type.charCodeAt(3);
  chunk.set(data, 8);
  dv.setUint32(8 + data.length, crc32(chunk, 4, 8 + data.length));
  return chunk;
}

function makeIhdr(width: number, height: number, colorType: number): Uint8Array {
  const d = new Uint8Array(13);
  const dv = new DataView(d.buffer);
  dv.setUint32(0, width);
  dv.setUint32(4, height);
  d[8] = 8; // bit depth
  d[9] = colorType;
  return d;
}

interface ColorAnalysis {
  allOpaque: boolean;
  allGrey: boolean;
  palette: number[] | null; // packed 0xRRGGBBAA
  trnsKey: number | null;   // packed 0xRRGGBB for single-color transparency
}

function analyzePixels(rgba: Uint8Array): ColorAnalysis {
  let allOpaque = true;
  let allGrey = true;
  const uniqueMap = new Map<number, number>();
  let tooManyColors = false;

  let transparentRgb: number | null = null;
  let multipleTransRgb = false;
  let hasPartialAlpha = false;

  const n = rgba.length >>> 2;
  for (let i = 0; i < n; i++) {
    const idx = i << 2;
    const r = rgba[idx];
    const g = rgba[idx + 1];
    const b = rgba[idx + 2];
    const a = rgba[idx + 3];

    if (a !== 255) {
      allOpaque = false;
      if (a === 0) {
        const rgb = (r << 16) | (g << 8) | b;
        if (transparentRgb === null) transparentRgb = rgb;
        else if (transparentRgb !== rgb) multipleTransRgb = true;
      } else {
        hasPartialAlpha = true;
      }
    }
    if (r !== g || g !== b) {
      allGrey = false;
    }
    if (!tooManyColors) {
      const key = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
      if (!uniqueMap.has(key)) {
        if (uniqueMap.size >= 256) {
          tooManyColors = true;
        } else {
          uniqueMap.set(key, uniqueMap.size);
        }
      }
    }
  }

  let trnsKey: number | null = null;
  if (!allOpaque && !hasPartialAlpha && !multipleTransRgb && transparentRgb !== null) {
    // Verify no opaque pixel shares transparentRgb
    let conflict = false;
    for (let i = 0; i < n; i++) {
      const idx = i << 2;
      if (rgba[idx + 3] === 255) {
        const rgb = (rgba[idx] << 16) | (rgba[idx + 1] << 8) | rgba[idx + 2];
        if (rgb === transparentRgb) {
          conflict = true;
          break;
        }
      }
    }
    if (!conflict) trnsKey = transparentRgb;
  }

  const palette = tooManyColors ? null : Array.from(uniqueMap.keys());
  return { allOpaque, allGrey, palette, trnsKey };
}

function applyFixedFilter(pixels: Uint8Array, width: number, height: number, bpp: number, f: number): Uint8Array {
  const stride = width * bpp;
  const out = new Uint8Array(height * (stride + 1));
  if (f === 0) {
    for (let y = 0; y < height; y++) {
      const outOff = y * (stride + 1);
      out[outOff] = 0;
      out.set(pixels.subarray(y * stride, (y + 1) * stride), outOff + 1);
    }
    return out;
  }
  for (let y = 0; y < height; y++) {
    const row = y * stride;
    const prev = (y - 1) * stride;
    const outOff = y * (stride + 1);
    out[outOff] = f;
    for (let x = 0; x < stride; x++) {
      const cur = pixels[row + x];
      const a = x >= bpp ? pixels[row + x - bpp] : 0;
      const b = y > 0 ? pixels[prev + x] : 0;
      let pred = 0;
      if (f === 1) pred = a;
      else if (f === 2) pred = b;
      else if (f === 3) pred = (a + b) >> 1;
      else pred = paeth(a, b, y > 0 && x >= bpp ? pixels[prev + x - bpp] : 0);
      out[outOff + 1 + x] = (cur - pred) & 0xff;
    }
  }
  return out;
}

const X_LOG2_X = (() => {
  const t = new Float64Array(5125);
  for (let i = 1; i < t.length; i++) t[i] = i * Math.log2(i);
  return t;
})();

function filterAdaptive(
  pixels: Uint8Array,
  width: number,
  height: number,
  bpp: number,
  mode: 'minsum' | 'entropy'
): Uint8Array {
  const stride = width * bpp;
  const out = new Uint8Array(height * (stride + 1));
  const candidates = [
    new Uint8Array(stride),
    new Uint8Array(stride),
    new Uint8Array(stride),
    new Uint8Array(stride),
    new Uint8Array(stride),
  ];
  const counts = mode === 'entropy' ? new Int32Array(256) : null;

  for (let y = 0; y < height; y++) {
    const row = y * stride;
    const prev = (y - 1) * stride;
    const sums = [0, 0, 0, 0, 0];

    for (let x = 0; x < stride; x++) {
      const cur = pixels[row + x];
      const a = x >= bpp ? pixels[row + x - bpp] : 0;
      const b = y > 0 ? pixels[prev + x] : 0;
      const c = y > 0 && x >= bpp ? pixels[prev + x - bpp] : 0;

      const v0 = cur;
      const v1 = (cur - a) & 0xff;
      const v2 = (cur - b) & 0xff;
      const v3 = (cur - ((a + b) >> 1)) & 0xff;
      const v4 = (cur - paeth(a, b, c)) & 0xff;

      candidates[0][x] = v0;
      candidates[1][x] = v1;
      candidates[2][x] = v2;
      candidates[3][x] = v3;
      candidates[4][x] = v4;

      if (mode === 'minsum') {
        sums[0] += v0 < 128 ? v0 : 256 - v0;
        sums[1] += v1 < 128 ? v1 : 256 - v1;
        sums[2] += v2 < 128 ? v2 : 256 - v2;
        sums[3] += v3 < 128 ? v3 : 256 - v3;
        sums[4] += v4 < 128 ? v4 : 256 - v4;
      }
    }

    let bestF = 0;
    if (mode === 'minsum') {
      let bestSum = sums[0];
      for (let f = 1; f < 5; f++) {
        if (sums[f] < bestSum) {
          bestSum = sums[f];
          bestF = f;
        }
      }
    } else if (counts) {
      let bestScore = -Infinity;
      for (let f = 0; f < 5; f++) {
        counts.fill(0);
        const buf = candidates[f];
        for (let x = 0; x < stride; x++) counts[buf[x]]++;
        let score = 0;
        for (let i = 0; i < 256; i++) {
          const c = counts[i];
          if (c > 1) score += X_LOG2_X[c];
        }
        if (score > bestScore) {
          bestScore = score;
          bestF = f;
        }
      }
    }

    const outOff = y * (stride + 1);
    out[outOff] = bestF;
    out.set(candidates[bestF], outOff + 1);
  }

  return out;
}

function assemblePng(chunks: Uint8Array[]): Uint8Array {
  let total = PNG_SIG.length;
  for (const c of chunks) total += c.length;
  const out = new Uint8Array(total);
  out.set(PNG_SIG, 0);
  let at = PNG_SIG.length;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

export function encodeOptimalPng(rgba: Uint8Array, width: number, height: number): Uint8Array {
  const analysis = analyzePixels(rgba);
  const n = width * height;
  let bestPng: Uint8Array | null = null;

  const tryFiltered = (colorType: number, filtered: Uint8Array, extraChunks: Uint8Array[], strategies: number[]) => {
    const ihdr = buildChunk('IHDR', makeIhdr(width, height, colorType));
    const iend = buildChunk('IEND', new Uint8Array(0));
    for (const strategy of strategies) {
      const idatData = new Uint8Array(
        deflateSync(filtered, { level: 9, memLevel: 9, windowBits: 15, strategy })
      );
      const png = assemblePng([ihdr, ...extraChunks, buildChunk('IDAT', idatData), iend]);
      if (!bestPng || png.length < bestPng.length) {
        bestPng = png;
      }
    }
  };

  const tryCandidate = (colorType: number, bpp: number, pixels: Uint8Array, extraChunks: Uint8Array[], isPalette = false) => {
    const strategies = [zc.Z_DEFAULT_STRATEGY, zc.Z_FILTERED];

    if (isPalette) {
      tryFiltered(colorType, applyFixedFilter(pixels, width, height, bpp, 0), extraChunks, [zc.Z_DEFAULT_STRATEGY, zc.Z_RLE]);
      tryFiltered(colorType, applyFixedFilter(pixels, width, height, bpp, 1), extraChunks, [zc.Z_DEFAULT_STRATEGY]);
    } else {
      tryFiltered(colorType, filterAdaptive(pixels, width, height, bpp, 'minsum'), extraChunks, strategies);
      tryFiltered(colorType, filterAdaptive(pixels, width, height, bpp, 'entropy'), extraChunks, strategies);
      tryFiltered(colorType, applyFixedFilter(pixels, width, height, bpp, 4), extraChunks, strategies);
      tryFiltered(colorType, applyFixedFilter(pixels, width, height, bpp, 1), extraChunks, [zc.Z_DEFAULT_STRATEGY, zc.Z_FILTERED]);
      tryFiltered(colorType, applyFixedFilter(pixels, width, height, bpp, 2), extraChunks, [zc.Z_DEFAULT_STRATEGY]);
      tryFiltered(colorType, applyFixedFilter(pixels, width, height, bpp, 0), extraChunks, [zc.Z_DEFAULT_STRATEGY]);
    }
  };

  // Candidate 1: Palette (colorType 3) if <= 256 unique RGBA colors
  if (analysis.palette !== null) {
    const palOrig = analysis.palette;
    const counts = new Map<number, number>();
    for (let i = 0; i < n; i++) {
      const idx = i << 2;
      const k = ((rgba[idx] << 24) | (rgba[idx + 1] << 16) | (rgba[idx + 2] << 8) | rgba[idx + 3]) >>> 0;
      counts.set(k, (counts.get(k) ?? 0) + 1);
    }

    // Order 1: By frequency descending (most frequent = 0)
    const palFreq = [...palOrig].sort((a, b) => (counts.get(b)! - counts.get(a)!) || (a - b));
    // Order 2: By luminance / RGB
    const palLum = [...palOrig].sort((a, b) => {
      const la = ((a >>> 24) & 0xff) * 299 + ((a >>> 16) & 0xff) * 587 + ((a >>> 8) & 0xff) * 114;
      const lb = ((b >>> 24) & 0xff) * 299 + ((b >>> 16) & 0xff) * 587 + ((b >>> 8) & 0xff) * 114;
      return la - lb || (a - b);
    });

    for (const pal of [palFreq, palLum]) {
      const palMap = new Map<number, number>();
      const plte = new Uint8Array(pal.length * 3);
      const trnsRaw = new Uint8Array(pal.length);
      let lastNonOpaque = -1;
      for (let i = 0; i < pal.length; i++) {
        const k = pal[i];
        palMap.set(k, i);
        plte[i * 3] = (k >>> 24) & 0xff;
        plte[i * 3 + 1] = (k >>> 16) & 0xff;
        plte[i * 3 + 2] = (k >>> 8) & 0xff;
        const a = k & 0xff;
        trnsRaw[i] = a;
        if (a !== 255) lastNonOpaque = i;
      }
      const indices = new Uint8Array(n);
      for (let i = 0; i < n; i++) {
        const idx = i << 2;
        const k = ((rgba[idx] << 24) | (rgba[idx + 1] << 16) | (rgba[idx + 2] << 8) | rgba[idx + 3]) >>> 0;
        indices[i] = palMap.get(k)!;
      }
      const extra = [buildChunk('PLTE', plte)];
      if (lastNonOpaque >= 0) {
        extra.push(buildChunk('tRNS', trnsRaw.subarray(0, lastNonOpaque + 1)));
      }
      tryCandidate(3, 1, indices, extra, true);
    }
  }

  // Candidate 2: Grey (colorType 0) or Grey+Alpha (colorType 4)
  if (analysis.allGrey) {
    if (analysis.allOpaque || analysis.trnsKey !== null) {
      const grey = new Uint8Array(n);
      for (let i = 0; i < n; i++) grey[i] = rgba[i << 2];
      const extra: Uint8Array[] = [];
      if (analysis.trnsKey !== null) {
        const t = new Uint8Array(2);
        t[1] = (analysis.trnsKey >>> 16) & 0xff;
        extra.push(buildChunk('tRNS', t));
      }
      tryCandidate(0, 1, grey, extra);
    } else {
      const ga = new Uint8Array(n * 2);
      for (let i = 0; i < n; i++) {
        ga[i * 2] = rgba[i << 2];
        ga[i * 2 + 1] = rgba[(i << 2) + 3];
      }
      tryCandidate(4, 2, ga, []);
    }
  }

  // Candidate 3: RGB (colorType 2) if opaque or single-color tRNS
  if (!analysis.allGrey && (analysis.allOpaque || analysis.trnsKey !== null)) {
    const rgb = new Uint8Array(n * 3);
    for (let i = 0; i < n; i++) {
      const s = i << 2;
      const d = i * 3;
      rgb[d] = rgba[s];
      rgb[d + 1] = rgba[s + 1];
      rgb[d + 2] = rgba[s + 2];
    }
    const extra: Uint8Array[] = [];
    if (analysis.trnsKey !== null) {
      const t = new Uint8Array(6);
      t[1] = (analysis.trnsKey >>> 16) & 0xff;
      t[3] = (analysis.trnsKey >>> 8) & 0xff;
      t[5] = analysis.trnsKey & 0xff;
      extra.push(buildChunk('tRNS', t));
    }
    tryCandidate(2, 3, rgb, extra);
  }

  // Candidate 4: RGBA (colorType 6) fallback if not already better
  if (!bestPng) {
    tryCandidate(6, 4, rgba, []);
  }

  return bestPng!;
}
