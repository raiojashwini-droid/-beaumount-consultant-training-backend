'use strict';

/**
 * Pure zero-dependency ISO/IEC 18004 QR Code matrix generator (Byte mode, ECC Level M, Versions 1-10).
 * Used to draw crisp, scannable vector verification QR codes on Beaumont PDF certificates without
 * adding external npm dependencies.
 */

// ECC Level M specification for Versions 1..10: [dataCodewords, ecPerBlock, blockSizes]
const VERSION_SPEC_M = Object.freeze({
  1: { size: 21, totalData: 16, ecPerBlock: 10, blocks: [16], align: [] },
  2: { size: 25, totalData: 28, ecPerBlock: 16, blocks: [28], align: [6, 18] },
  3: { size: 29, totalData: 44, ecPerBlock: 26, blocks: [44], align: [6, 22] },
  4: { size: 33, totalData: 64, ecPerBlock: 18, blocks: [32, 32], align: [6, 26] },
  5: { size: 37, totalData: 86, ecPerBlock: 24, blocks: [43, 43], align: [6, 30] },
  6: { size: 41, totalData: 108, ecPerBlock: 16, blocks: [27, 27, 27, 27], align: [6, 34] },
  7: { size: 45, totalData: 124, ecPerBlock: 18, blocks: [31, 31, 31, 31], align: [6, 22, 38] },
  8: { size: 49, totalData: 154, ecPerBlock: 22, blocks: [38, 38, 39, 39], align: [6, 24, 42] },
  9: { size: 53, totalData: 182, ecPerBlock: 22, blocks: [36, 36, 36, 37, 37], align: [6, 26, 46] },
  10: { size: 57, totalData: 216, ecPerBlock: 26, blocks: [43, 43, 43, 43, 44], align: [6, 28, 50] },
});

// ---- GF(256) arithmetic (primitive polynomial 0x11D) --------------------------------------------
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i += 1) GF_EXP[i] = GF_EXP[i - 255];
})();

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(degree) {
  let poly = [1];
  for (let i = 0; i < degree; i += 1) {
    const next = new Array(poly.length + 1).fill(0);
    const root = GF_EXP[i];
    for (let j = 0; j < poly.length; j += 1) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], root);
    }
    poly = next;
  }
  return poly;
}

function rsComputeEcc(data, ecCount) {
  const gen = rsGeneratorPoly(ecCount);
  const rem = new Uint8Array(ecCount);
  for (let i = 0; i < data.length; i += 1) {
    const factor = data[i] ^ rem[0];
    rem.copyWithin(0, 1);
    rem[ecCount - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < ecCount; j += 1) {
        rem[j] ^= gfMul(gen[j + 1], factor);
      }
    }
  }
  return Array.from(rem);
}

// ---- BCH format and version strings -------------------------------------------------------------
function bchFormatBits(mask) {
  // ECC Level M = 00 (2 bits) + mask (3 bits)
  const data = (0b00 << 3) | (mask & 0x7);
  let rem = data << 10;
  const poly = 0x537;
  for (let i = 14; i >= 10; i -= 1) {
    if (rem & (1 << i)) rem ^= poly << (i - 10);
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function bchVersionBits(version) {
  let rem = version << 12;
  const poly = 0x1f25;
  for (let i = 17; i >= 12; i -= 1) {
    if (rem & (1 << i)) rem ^= poly << (i - 12);
  }
  return (version << 12) | rem;
}

// ---- Data encoding (Byte mode) ------------------------------------------------------------------
function selectVersion(byteLength) {
  for (let v = 1; v <= 10; v += 1) {
    const spec = VERSION_SPEC_M[v];
    const countBits = v <= 9 ? 8 : 16;
    const totalBits = 4 + countBits + byteLength * 8;
    if (Math.ceil(totalBits / 8) <= spec.totalData) return v;
  }
  throw new Error(`QR payload too long (${byteLength} bytes; max ${VERSION_SPEC_M[10].totalData - 3} bytes)`);
}

function pushBits(bits, value, count) {
  for (let i = count - 1; i >= 0; i -= 1) {
    bits.push((value >>> i) & 1);
  }
}

function encodeDataCodewords(bytes, version) {
  const spec = VERSION_SPEC_M[version];
  const bits = [];
  const countBits = version <= 9 ? 8 : 16;
  pushBits(bits, 0b0100, 4); // Byte mode indicator
  pushBits(bits, bytes.length, countBits);
  for (let i = 0; i < bytes.length; i += 1) pushBits(bits, bytes[i], 8);

  const maxBits = spec.totalData * 8;
  const terminator = Math.min(4, maxBits - bits.length);
  pushBits(bits, 0, terminator);
  while (bits.length % 8 !== 0) bits.push(0);

  const codewords = [];
  for (let i = 0; i < bits.length; i += 8) {
    let val = 0;
    for (let j = 0; j < 8; j += 1) val = (val << 1) | bits[i + j];
    codewords.push(val);
  }
  const padBytes = [0xec, 0x11];
  let padIdx = 0;
  while (codewords.length < spec.totalData) {
    codewords.push(padBytes[padIdx % 2]);
    padIdx += 1;
  }
  return codewords;
}

function interleaveBlocks(dataCodewords, spec) {
  const dataBlocks = [];
  const ecBlocks = [];
  let offset = 0;
  for (const len of spec.blocks) {
    const block = dataCodewords.slice(offset, offset + len);
    offset += len;
    dataBlocks.push(block);
    ecBlocks.push(rsComputeEcc(block, spec.ecPerBlock));
  }
  const result = [];
  const maxDataLen = Math.max(...dataBlocks.map((b) => b.length));
  for (let i = 0; i < maxDataLen; i += 1) {
    for (const block of dataBlocks) {
      if (i < block.length) result.push(block[i]);
    }
  }
  for (let i = 0; i < spec.ecPerBlock; i += 1) {
    for (const block of ecBlocks) {
      if (i < block.length) result.push(block[i]);
    }
  }
  return result;
}

// ---- Matrix construction ------------------------------------------------------------------------
function createGrid(size) {
  const modules = Array.from({ length: size }, () => new Uint8Array(size));
  const reserved = Array.from({ length: size }, () => new Uint8Array(size));
  return { size, modules, reserved };
}

function setModule(grid, r, c, dark, isReserved = true) {
  if (r < 0 || c < 0 || r >= grid.size || c >= grid.size) return;
  grid.modules[r][c] = dark ? 1 : 0;
  if (isReserved) grid.reserved[r][c] = 1;
}

function drawFinder(grid, top, left) {
  for (let dr = -1; dr <= 7; dr += 1) {
    for (let dc = -1; dc <= 7; dc += 1) {
      const r = top + dr;
      const c = left + dc;
      if (r < 0 || c < 0 || r >= grid.size || c >= grid.size) continue;
      const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
      const onRing = dr === 0 || dr === 6 || dc === 0 || dc === 6;
      const inCore = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
      setModule(grid, r, c, inOuter && (onRing || inCore), true);
    }
  }
}

function drawAlignment(grid, centerR, centerC) {
  for (let dr = -2; dr <= 2; dr += 1) {
    for (let dc = -2; dc <= 2; dc += 1) {
      const dark = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
      setModule(grid, centerR + dr, centerC + dc, dark, true);
    }
  }
}

function placeFunctionPatterns(grid, version, spec) {
  const { size } = grid;
  drawFinder(grid, 0, 0);
  drawFinder(grid, 0, size - 7);
  drawFinder(grid, size - 7, 0);

  // Timing patterns
  for (let i = 8; i < size - 8; i += 1) {
    const dark = i % 2 === 0;
    setModule(grid, 6, i, dark, true);
    setModule(grid, i, 6, dark, true);
  }

  // Alignment patterns (skip corners overlapping finder patterns)
  for (const r of spec.align) {
    for (const c of spec.align) {
      const overlapsTopLeft = r <= 8 && c <= 8;
      const overlapsTopRight = r <= 8 && c >= size - 9;
      const overlapsBottomLeft = r >= size - 9 && c <= 8;
      if (!overlapsTopLeft && !overlapsTopRight && !overlapsBottomLeft) {
        drawAlignment(grid, r, c);
      }
    }
  }

  // Dark module
  setModule(grid, size - 8, 8, true, true);

  // Reserve format info strips
  for (let i = 0; i <= 8; i += 1) {
    if (i !== 6) {
      grid.reserved[8][i] = 1;
      grid.reserved[i][8] = 1;
    }
  }
  for (let i = 0; i < 8; i += 1) {
    grid.reserved[8][size - 1 - i] = 1;
    grid.reserved[size - 1 - i][8] = 1;
  }

  // Version info blocks for V7+
  if (version >= 7) {
    const bits = bchVersionBits(version);
    for (let i = 0; i < 18; i += 1) {
      const dark = Boolean((bits >>> i) & 1);
      const a = Math.floor(i / 3);
      const b = i % 3;
      setModule(grid, a, size - 11 + b, dark, true);
      setModule(grid, size - 11 + b, a, dark, true);
    }
  }
}

function writeFormatInfo(grid, mask) {
  const { size } = grid;
  const bits = bchFormatBits(mask);
  const bitAt = (i) => Boolean((bits >>> i) & 1);

  for (let i = 0; i <= 5; i += 1) setModule(grid, 8, i, bitAt(14 - i), true);
  setModule(grid, 8, 7, bitAt(8), true);
  setModule(grid, 8, 8, bitAt(7), true);
  setModule(grid, 7, 8, bitAt(6), true);
  for (let i = 9; i <= 14; i += 1) setModule(grid, 14 - i, 8, bitAt(14 - i), true);

  for (let i = 0; i < 7; i += 1) setModule(grid, size - 1 - i, 8, bitAt(14 - i), true);
  for (let i = 0; i < 8; i += 1) setModule(grid, 8, size - 8 + i, bitAt(7 - i), true);
}

function maskBit(mask, r, c) {
  switch (mask) {
    case 0: return (r + c) % 2 === 0;
    case 1: return r % 2 === 0;
    case 2: return c % 3 === 0;
    case 3: return (r + c) % 3 === 0;
    case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    case 7: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
    default: return false;
  }
}

function placeDataBits(grid, codewords) {
  const { size } = grid;
  const totalBits = codewords.length * 8;
  let bitIdx = 0;
  let upward = true;

  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < size; step += 1) {
      const r = upward ? size - 1 - step : step;
      for (let lr = 0; lr < 2; lr += 1) {
        const c = right - lr;
        if (grid.reserved[r][c]) continue;
        let dark = false;
        if (bitIdx < totalBits) {
          dark = Boolean((codewords[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1);
          bitIdx += 1;
        }
        grid.modules[r][c] = dark ? 1 : 0;
      }
    }
    upward = !upward;
  }
}

function penaltyScore(modules, size) {
  let score = 0;
  // Rule 1: runs of 5+ same color in rows and columns
  for (let r = 0; r < size; r += 1) {
    let run = 1;
    for (let c = 1; c < size; c += 1) {
      if (modules[r][c] === modules[r][c - 1]) {
        run += 1;
        if (run === 5) score += 3;
        else if (run > 5) score += 1;
      } else {
        run = 1;
      }
    }
  }
  for (let c = 0; c < size; c += 1) {
    let run = 1;
    for (let r = 1; r < size; r += 1) {
      if (modules[r][c] === modules[r - 1][c]) {
        run += 1;
        if (run === 5) score += 3;
        else if (run > 5) score += 1;
      } else {
        run = 1;
      }
    }
  }
  // Rule 2: 2x2 blocks
  for (let r = 0; r < size - 1; r += 1) {
    for (let c = 0; c < size - 1; c += 1) {
      const v = modules[r][c];
      if (v === modules[r][c + 1] && v === modules[r + 1][c] && v === modules[r + 1][c + 1]) {
        score += 3;
      }
    }
  }
  // Rule 3: finder-like patterns
  const p1 = [1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0];
  const p2 = [0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 1];
  const matchAt = (get, i) => {
    let m1 = true;
    let m2 = true;
    for (let k = 0; k < 11; k += 1) {
      const val = get(i + k);
      if (val !== p1[k]) m1 = false;
      if (val !== p2[k]) m2 = false;
      if (!m1 && !m2) return false;
    }
    return true;
  };
  for (let r = 0; r < size; r += 1) {
    for (let c = 0; c <= size - 11; c += 1) {
      if (matchAt((x) => modules[r][x], c)) score += 40;
      if (matchAt((x) => modules[x][r], c)) score += 40;
    }
  }
  // Rule 4: dark ratio balance
  let darkCount = 0;
  for (let r = 0; r < size; r += 1) {
    for (let c = 0; c < size; c += 1) darkCount += modules[r][c];
  }
  const percent = (darkCount * 100) / (size * size);
  score += Math.floor(Math.abs(percent - 50) / 5) * 10;
  return score;
}

/**
 * Generate a QR code matrix for `text`.
 * Returns `{ version, size, modules }` where `modules[row][col]` is 1 (dark) or 0 (light).
 */
function encodeQrMatrix(text) {
  const bytes = Buffer.from(String(text || ''), 'utf8');
  if (!bytes.length) throw new Error('QR payload must not be empty');
  const version = selectVersion(bytes.length);
  const spec = VERSION_SPEC_M[version];
  const dataCodewords = encodeDataCodewords(bytes, version);
  const interleaved = interleaveBlocks(dataCodewords, spec);

  const base = createGrid(spec.size);
  placeFunctionPatterns(base, version, spec);
  placeDataBits(base, interleaved);

  let bestMask = 0;
  let bestScore = Infinity;
  let bestModules = null;

  for (let mask = 0; mask < 8; mask += 1) {
    const candidate = {
      size: base.size,
      modules: base.modules.map((row) => new Uint8Array(row)),
      reserved: base.reserved,
    };
    for (let r = 0; r < candidate.size; r += 1) {
      for (let c = 0; c < candidate.size; c += 1) {
        if (!candidate.reserved[r][c] && maskBit(mask, r, c)) {
          candidate.modules[r][c] ^= 1;
        }
      }
    }
    writeFormatInfo(candidate, mask);
    const score = penaltyScore(candidate.modules, candidate.size);
    if (score < bestScore) {
      bestScore = score;
      bestMask = mask;
      bestModules = candidate.modules;
    }
  }

  return { version, size: spec.size, mask: bestMask, modules: bestModules };
}

module.exports = {
  VERSION_SPEC_M,
  encodeQrMatrix,
  rsComputeEcc,
  bchFormatBits,
  bchVersionBits,
  selectVersion,
};
