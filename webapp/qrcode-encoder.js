/*
 * qrcode-encoder.js — hand-written QR Code (Model 2) encoder.
 *
 * Scope (documented in README.md):
 *   - Byte mode only (no numeric/alphanumeric/kanji mode optimization).
 *   - Error-correction level M only.
 *   - Versions 1-6 only (max ~106 bytes of text/URL).
 *
 * This mirrors a Python reference implementation that was verified by:
 *   1. Cross-checking the Reed-Solomon codeword output against the
 *      well-known `qrcode` Python library for identical input bytes.
 *   2. Writing an independent bit-level self-decoder (reverse zigzag,
 *      un-mask, de-interleave, Reed-Solomon check, header parse) and
 *      confirming exact round-trip text recovery for 13 test cases,
 *      including empty string, single char, multi-block versions (4-6),
 *      and multi-byte UTF-8 text.
 *   3. Rendering to PNG and decoding with OpenCV's QRCodeDetector
 *      (cv2.QRCodeDetector) in Python as a final sanity check.
 *
 * No external dependencies. Vanilla JS, ES2017+.
 */

(function (global) {
  "use strict";

  // ---- Static tables (versions 1-6, level M only) ----
  // dataCodewords / eccPerBlock / numBlocks per version. These are
  // self-consistent with the well-known "total codewords per version"
  // table (26, 44, 70, 100, 134, 172 for v1-6): dataCodewords +
  // eccPerBlock*numBlocks equals that total in every case.
  const VERSION_TABLE_M = {
    1: { data: 16, eccPerBlock: 10, numBlocks: 1 },
    2: { data: 28, eccPerBlock: 16, numBlocks: 1 },
    3: { data: 44, eccPerBlock: 26, numBlocks: 1 },
    4: { data: 64, eccPerBlock: 18, numBlocks: 2 },
    5: { data: 86, eccPerBlock: 24, numBlocks: 2 },
    6: { data: 108, eccPerBlock: 16, numBlocks: 4 },
  };

  const CHAR_COUNT_BITS = 8; // byte-mode length field width for versions 1-9
  const REMAINDER_BITS = { 1: 0, 2: 7, 3: 7, 4: 7, 5: 7, 6: 7 };
  const ALIGNMENT_CENTER = { 2: 18, 3: 22, 4: 26, 5: 30, 6: 34 };
  const MODE_BYTE = 0b0100;
  const EC_LEVEL_BITS_M = 0b00; // format-info EC indicator: L=01 M=00 Q=11 H=10

  const MAX_VERSION = 6;

  // ---------------------------------------------------------------------
  // Bit buffer
  // ---------------------------------------------------------------------
  class BitBuffer {
    constructor() {
      this.bits = [];
    }
    put(val, length) {
      for (let i = length - 1; i >= 0; i--) {
        this.bits.push((val >>> i) & 1);
      }
    }
    get length() {
      return this.bits.length;
    }
  }

  function chooseVersion(byteLen) {
    for (let v = 1; v <= MAX_VERSION; v++) {
      const capBits = VERSION_TABLE_M[v].data * 8;
      const header = 4 + CHAR_COUNT_BITS;
      if (header + byteLen * 8 <= capBits) return v;
    }
    return null;
  }

  function buildDataCodewords(dataBytes, version) {
    const info = VERSION_TABLE_M[version];
    const totalDataCodewords = info.data;

    const bb = new BitBuffer();
    bb.put(MODE_BYTE, 4);
    bb.put(dataBytes.length, CHAR_COUNT_BITS);
    for (let i = 0; i < dataBytes.length; i++) bb.put(dataBytes[i], 8);

    const capacityBits = totalDataCodewords * 8;
    const termLen = Math.min(4, capacityBits - bb.length);
    if (termLen > 0) bb.put(0, termLen);

    while (bb.length % 8 !== 0) bb.bits.push(0);

    const codewords = [];
    for (let i = 0; i < bb.bits.length; i += 8) {
      let byte = 0;
      for (let j = 0; j < 8; j++) byte = (byte << 1) | bb.bits[i + j];
      codewords.push(byte);
    }

    const padBytes = [0xec, 0x11];
    let i = 0;
    while (codewords.length < totalDataCodewords) {
      codewords.push(padBytes[i % 2]);
      i++;
    }
    return codewords;
  }

  // ---------------------------------------------------------------------
  // GF(256) arithmetic for Reed-Solomon (QR uses primitive poly 0x11D)
  // ---------------------------------------------------------------------
  const GF_EXP = new Int32Array(512);
  const GF_LOG = new Int32Array(256);
  (function initGF() {
    let x = 1;
    for (let i = 0; i < 255; i++) {
      GF_EXP[i] = x;
      GF_LOG[x] = i;
      x <<= 1;
      if (x & 0x100) x ^= 0x11d;
    }
    for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
  })();

  function gfMul(a, b) {
    if (a === 0 || b === 0) return 0;
    return GF_EXP[GF_LOG[a] + GF_LOG[b]];
  }

  function rsGeneratorPoly(degree) {
    // Build ascending-degree (poly[0] = constant term), then reverse so
    // index 0 is the leading (highest-degree) coefficient, which is what
    // the long-division step in rsEncode expects.
    let poly = [1];
    for (let i = 0; i < degree; i++) {
      const newPoly = new Array(poly.length + 1).fill(0);
      for (let j = 0; j < poly.length; j++) {
        newPoly[j] ^= gfMul(poly[j], GF_EXP[i]);
        newPoly[j + 1] ^= poly[j];
      }
      poly = newPoly;
    }
    return poly.reverse();
  }

  function rsEncode(dataCodewords, eccLen) {
    const gen = rsGeneratorPoly(eccLen);
    const msg = dataCodewords.concat(new Array(eccLen).fill(0));
    for (let i = 0; i < dataCodewords.length; i++) {
      const coef = msg[i];
      if (coef === 0) continue;
      for (let j = 0; j < gen.length; j++) {
        msg[i + j] ^= gfMul(gen[j], coef);
      }
    }
    return msg.slice(dataCodewords.length);
  }

  function buildBlocks(codewords, version) {
    const info = VERSION_TABLE_M[version];
    const numBlocks = info.numBlocks;
    const eccPerBlock = info.eccPerBlock;
    const blockSize = info.data / numBlocks;
    if (!Number.isInteger(blockSize)) {
      throw new Error("internal error: v1-6 level M should not need group splitting");
    }
    const dataBlocks = [];
    const eccBlocks = [];
    for (let b = 0; b < numBlocks; b++) {
      const block = codewords.slice(b * blockSize, (b + 1) * blockSize);
      dataBlocks.push(block);
      eccBlocks.push(rsEncode(block, eccPerBlock));
    }
    return { dataBlocks, eccBlocks };
  }

  function interleave(dataBlocks, eccBlocks) {
    const out = [];
    const maxDataLen = Math.max(...dataBlocks.map((b) => b.length));
    for (let i = 0; i < maxDataLen; i++) {
      for (const block of dataBlocks) {
        if (i < block.length) out.push(block[i]);
      }
    }
    const maxEccLen = Math.max(...eccBlocks.map((b) => b.length));
    for (let i = 0; i < maxEccLen; i++) {
      for (const block of eccBlocks) {
        if (i < block.length) out.push(block[i]);
      }
    }
    return out;
  }

  function codewordsToBits(codewords, remainderBits) {
    const bits = [];
    for (const cw of codewords) {
      for (let i = 7; i >= 0; i--) bits.push((cw >>> i) & 1);
    }
    for (let i = 0; i < remainderBits; i++) bits.push(0);
    return bits;
  }

  // ---------------------------------------------------------------------
  // Matrix construction
  // ---------------------------------------------------------------------
  class Matrix {
    constructor(size) {
      this.size = size;
      this.modules = Array.from({ length: size }, () => new Array(size).fill(null));
      this.isFunction = Array.from({ length: size }, () => new Array(size).fill(false));
    }
    set(r, c, val, isFunc) {
      if (r < 0 || r >= this.size || c < 0 || c >= this.size) return;
      this.modules[r][c] = val;
      if (isFunc) this.isFunction[r][c] = true;
    }
  }

  function placeFinderPattern(m, row, col) {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = row + dr;
        const c = col + dc;
        if (r < 0 || r >= m.size || c < 0 || c >= m.size) continue;
        if (dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6) {
          const isBorder = dr === 0 || dr === 6 || dc === 0 || dc === 6;
          const isInner = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
          m.set(r, c, isBorder || isInner, true);
        } else {
          m.set(r, c, false, true); // separator
        }
      }
    }
  }

  function placeAlignmentPattern(m, row, col) {
    for (let dr = -2; dr <= 2; dr++) {
      for (let dc = -2; dc <= 2; dc++) {
        const isBorder = dr === -2 || dr === 2 || dc === -2 || dc === 2;
        const isCenter = dr === 0 && dc === 0;
        m.set(row + dr, col + dc, isBorder || isCenter, true);
      }
    }
  }

  function placeTimingPatterns(m) {
    for (let i = 8; i < m.size - 8; i++) {
      const val = i % 2 === 0;
      if (m.modules[6][i] === null) m.set(6, i, val, true);
      if (m.modules[i][6] === null) m.set(i, 6, val, true);
    }
  }

  function reserveFormatAreas(m) {
    for (let i = 0; i <= 8; i++) {
      if (m.modules[8][i] === null) m.set(8, i, false, true);
      if (m.modules[i][8] === null) m.set(i, 8, false, true);
    }
    for (let i = 0; i < 8; i++) {
      m.set(8, m.size - 1 - i, false, true);
      m.set(m.size - 1 - i, 8, false, true);
    }
  }

  function placeDarkModule(m, version) {
    m.set(4 * version + 9, 8, true, true);
  }

  function buildFunctionMatrix(version) {
    const size = 4 * version + 17;
    const m = new Matrix(size);
    placeFinderPattern(m, 0, 0);
    placeFinderPattern(m, 0, size - 7);
    placeFinderPattern(m, size - 7, 0);
    if (version >= 2) {
      const ac = ALIGNMENT_CENTER[version];
      placeAlignmentPattern(m, ac, ac);
    }
    placeTimingPatterns(m);
    reserveFormatAreas(m);
    placeDarkModule(m, version);
    return m;
  }

  function placeDataBits(m, bits) {
    const size = m.size;
    let bitIdx = 0;
    let col = size - 1;
    let upward = true;
    while (col > 0) {
      if (col === 6) col -= 1; // skip vertical timing column
      for (let i = 0; i < size; i++) {
        const row = upward ? size - 1 - i : i;
        for (const c of [col, col - 1]) {
          if (m.isFunction[row][c]) continue;
          const val = bitIdx < bits.length ? bits[bitIdx] === 1 : false;
          m.modules[row][c] = val;
          bitIdx++;
        }
      }
      upward = !upward;
      col -= 2;
    }
    return bitIdx;
  }

  const MASK_FUNCS = [
    (r, c) => (r + c) % 2 === 0,
    (r, c) => r % 2 === 0,
    (r, c) => c % 3 === 0,
    (r, c) => (r + c) % 3 === 0,
    (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
    (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
    (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
    (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
  ];

  function applyMask(m, maskIdx) {
    const fn = MASK_FUNCS[maskIdx];
    const out = new Matrix(m.size);
    for (let r = 0; r < m.size; r++) {
      for (let c = 0; c < m.size; c++) {
        let val = m.modules[r][c];
        if (!m.isFunction[r][c] && fn(r, c)) val = !val;
        out.modules[r][c] = val;
        out.isFunction[r][c] = m.isFunction[r][c];
      }
    }
    return out;
  }

  function penaltyScore(m) {
    const size = m.size;
    let score = 0;

    // Rule 1: runs of 5+ same-color modules in a row/col
    for (let r = 0; r < size; r++) {
      let run = 1;
      for (let c = 1; c < size; c++) {
        if (m.modules[r][c] === m.modules[r][c - 1]) {
          run++;
        } else {
          if (run >= 5) score += 3 + (run - 5);
          run = 1;
        }
      }
      if (run >= 5) score += 3 + (run - 5);
    }
    for (let c = 0; c < size; c++) {
      let run = 1;
      for (let r = 1; r < size; r++) {
        if (m.modules[r][c] === m.modules[r - 1][c]) {
          run++;
        } else {
          if (run >= 5) score += 3 + (run - 5);
          run = 1;
        }
      }
      if (run >= 5) score += 3 + (run - 5);
    }

    // Rule 2: 2x2 blocks of same color
    for (let r = 0; r < size - 1; r++) {
      for (let c = 0; c < size - 1; c++) {
        const v = m.modules[r][c];
        if (v === m.modules[r][c + 1] && v === m.modules[r + 1][c] && v === m.modules[r + 1][c + 1]) {
          score += 3;
        }
      }
    }

    // Rule 3: finder-like 1:1:3:1:1 patterns with 4 light modules on either side
    const patternA = [true, false, true, true, true, false, true, false, false, false, false];
    const patternB = [false, false, false, false, true, false, true, true, true, false, true];
    const eq = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
    for (let r = 0; r < size; r++) {
      for (let c = 0; c <= size - 11; c++) {
        const window = [];
        for (let k = 0; k < 11; k++) window.push(m.modules[r][c + k]);
        if (eq(window, patternA) || eq(window, patternB)) score += 40;
      }
    }
    for (let c = 0; c < size; c++) {
      for (let r = 0; r <= size - 11; r++) {
        const window = [];
        for (let k = 0; k < 11; k++) window.push(m.modules[r + k][c]);
        if (eq(window, patternA) || eq(window, patternB)) score += 40;
      }
    }

    // Rule 4: dark module proportion
    let dark = 0;
    for (let r = 0; r < size; r++) for (let c = 0; c < size; c++) if (m.modules[r][c]) dark++;
    const percent = (dark * 100) / (size * size);
    const a = Math.floor(Math.abs(percent - 50) / 5);
    score += a * 10;

    return score;
  }

  function bchFormatInfo(data5) {
    const g = 0b10100110111; // degree-10 generator polynomial
    let val = data5 << 10;
    for (let i = 4; i >= 0; i--) {
      if (val & (1 << (10 + i))) val ^= g << i;
    }
    let combined = (data5 << 10) | val;
    combined ^= 0b101010000010010;
    return combined;
  }

  function placeFormatInfo(m, maskIdx) {
    const data5 = (EC_LEVEL_BITS_M << 3) | maskIdx;
    const bits15 = bchFormatInfo(data5);
    const bits = [];
    for (let i = 14; i >= 0; i--) bits.push((bits15 >>> i) & 1);

    const size = m.size;
    // Copy 1: wraps the top-left finder pattern.
    const tl = [
      [8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8],
      [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8],
    ];
    tl.forEach(([r, c], i) => {
      m.modules[r][c] = bits[i] === 1;
      m.isFunction[r][c] = true;
    });

    // Copy 2: bottom-left column 8 (MSB portion) + top-right row 8 (LSB portion).
    const second = [];
    for (let i = 0; i < 7; i++) second.push([size - 1 - i, 8]);
    for (let i = 0; i < 8; i++) second.push([8, size - 8 + i]);
    second.forEach(([r, c], i) => {
      m.modules[r][c] = bits[i] === 1;
      m.isFunction[r][c] = true;
    });
  }

  function utf8Bytes(text) {
    if (typeof TextEncoder !== "undefined") {
      return Array.from(new TextEncoder().encode(text));
    }
    // Fallback (very old browsers): manual UTF-8 encode.
    const bytes = [];
    for (let i = 0; i < text.length; i++) {
      let code = text.codePointAt(i);
      if (code > 0xffff) i++; // consumed a surrogate pair
      if (code < 0x80) {
        bytes.push(code);
      } else if (code < 0x800) {
        bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
      } else if (code < 0x10000) {
        bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
      } else {
        bytes.push(
          0xf0 | (code >> 18),
          0x80 | ((code >> 12) & 0x3f),
          0x80 | ((code >> 6) & 0x3f),
          0x80 | (code & 0x3f)
        );
      }
    }
    return bytes;
  }

  /**
   * Encode text into a QR code matrix.
   * @param {string} text
   * @returns {{size:number, modules:boolean[][], version:number, mask:number}}
   * @throws {Error} if text is too long for the supported version range.
   */
  function encodeQR(text) {
    const dataBytes = utf8Bytes(text);
    const version = chooseVersion(dataBytes.length);
    if (version === null) {
      const maxBytes = VERSION_TABLE_M[MAX_VERSION].data - 1.5; // rough usable-byte estimate
      throw new Error(
        `Text too long (${dataBytes.length} bytes) for this encoder's supported range ` +
          `(versions 1-6, level M, byte mode; max ~${Math.floor(maxBytes)} bytes). ` +
          `Try a shorter URL or string.`
      );
    }

    const dataCodewords = buildDataCodewords(dataBytes, version);
    const { dataBlocks, eccBlocks } = buildBlocks(dataCodewords, version);
    const allCodewords = interleave(dataBlocks, eccBlocks);
    const bits = codewordsToBits(allCodewords, REMAINDER_BITS[version]);

    const functionMatrix = buildFunctionMatrix(version);
    placeDataBits(functionMatrix, bits);

    let best = null;
    for (let maskIdx = 0; maskIdx < 8; maskIdx++) {
      const candidate = applyMask(functionMatrix, maskIdx);
      placeFormatInfo(candidate, maskIdx);
      const score = penaltyScore(candidate);
      if (best === null || score < best.score) {
        best = { score, maskIdx, matrix: candidate };
      }
    }

    return { size: best.matrix.size, modules: best.matrix.modules, version, mask: best.maskIdx };
  }

  global.QRKitEncoder = { encodeQR, MAX_VERSION, VERSION_TABLE_M };
})(typeof window !== "undefined" ? window : globalThis);
