// Generates non-rectangular Kulami board layouts: same 17-piece set (64
// cells total), packed into an irregular footprint instead of a filled
// 8x8 rectangle. Bounding box capped at 10 in any direction per the rules
// booklet ("extended area with a maximum of 10 fields in any direction").
//
// Run with: node generate_nonrect.js
// Writes nonrect_layouts.json — merge it into layouts.json under the
// "nonRectangular" key (see the merge step in the README/commit notes).

const PIECE_TYPES = [
  { name: '2x3', count: 4, orients: [[2, 3], [3, 2]] },
  { name: '2x2', count: 5, orients: [[2, 2]] },
  { name: '1x3', count: 4, orients: [[1, 3], [3, 1]] },
  { name: '1x2', count: 4, orients: [[1, 2], [2, 1]] },
];

const TARGET = 250;
const MAX_SPAN = 10; // rows and cols each capped at 10
const GRID = 12;      // generous scratch grid, trimmed afterwards

function mulberry32(seed) {
  return function () {
    seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffle(a, rng) {
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// Build an irregular "footprint" mask (cells eligible to be filled) shaped
// like a random walk / blob grown from a seed cell, capped to MAX_SPAN in
// both dimensions and with enough slack for backtracking-friendly packing.
// This produces boards that are NOT filled rectangles -- some cells within
// the bounding box stay void.
function buildFootprint(rng) {
  const cells = new Set();
  const cx = Math.floor(GRID / 2), cy = Math.floor(GRID / 2);
  cells.add(`${cy},${cx}`);
  const frontier = [[cy, cx]];

  const growTarget = 64 + 10 + Math.floor(rng() * 14); // 74-88 cells
  while (cells.size < growTarget && frontier.length) {
    const i = Math.floor(rng() * frontier.length);
    const [r, c] = frontier[i];
    const dirs = shuffle([[1,0],[-1,0],[0,1],[0,-1]], rng);
    let grew = false;
    for (const [dr, dc] of dirs) {
      const nr = r + dr, nc = c + dc;
      if (nr < 0 || nc < 0 || nr >= GRID || nc >= GRID) continue;
      const key = `${nr},${nc}`;
      if (cells.has(key)) continue;
      if (rng() < 0.55) {
        cells.add(key);
        frontier.push([nr, nc]);
        grew = true;
      }
    }
    if (!grew) frontier.splice(i, 1);
  }
  return cells;
}

function bboxOf(cells) {
  let minR = Infinity, maxR = -Infinity, minC = Infinity, maxC = -Infinity;
  for (const key of cells) {
    const [r, c] = key.split(',').map(Number);
    minR = Math.min(minR, r); maxR = Math.max(maxR, r);
    minC = Math.min(minC, c); maxC = Math.max(maxC, c);
  }
  return { minR, maxR, minC, maxC };
}

function fits(grid, mask, rows, cols, r, c, h, w) {
  if (r + h > rows || c + w > cols) return false;
  for (let i = r; i < r + h; i++)
    for (let j = c; j < c + w; j++) {
      if (!mask.has(`${i},${j}`)) return false;
      if (grid[i * cols + j] !== -1) return false;
    }
  return true;
}

function place(grid, cols, r, c, h, w, id) {
  for (let i = r; i < r + h; i++)
    for (let j = c; j < c + w; j++) grid[i * cols + j] = id;
}

function firstOpen(grid, mask, rows, cols) {
  for (let r = 0; r < rows; r++)
    for (let c = 0; c < cols; c++)
      if (mask.has(`${r},${c}`) && grid[r * cols + c] === -1) return [r, c];
  return null;
}

// Attempt to pack the full 17-piece set into the given mask. Cells outside
// the mask, and mask cells left empty when no piece fits, both count as
// "holes"; we require ALL 17 pieces to be placed and total covered
// cells === 64.
function solve(mask, rows, cols, seed) {
  const rng = mulberry32(seed);
  const grid = Array(rows * cols).fill(-1);
  const remaining = PIECE_TYPES.map(p => p.count);
  const panels = [];
  let nodes = 0;

  function bt() {
    if (++nodes > 300000) return false;
    if (panels.length === 17) return true;
    const spot = firstOpen(grid, mask, rows, cols);
    if (!spot) return false; // ran out of room before placing all 17
    const [r, c] = spot;

    const order = shuffle(PIECE_TYPES.map((_, i) => i), rng);
    for (const ti of order) {
      if (remaining[ti] === 0) continue;
      const orients = shuffle([...PIECE_TYPES[ti].orients], rng);
      for (const [h, w] of orients) {
        if (!fits(grid, mask, rows, cols, r, c, h, w)) continue;
        const id = panels.length;
        place(grid, cols, r, c, h, w, id);
        panels.push({ id, r, c, h, w, area: h * w });
        remaining[ti]--;
        if (bt()) return true;
        remaining[ti]++;
        panels.pop();
        place(grid, cols, r, c, h, w, -1);
      }
    }
    return false;
  }

  return bt() ? { grid, panels, rows, cols } : null;
}

function signature(panels) {
  return panels.map(p => `${p.r},${p.c},${p.h},${p.w}`).sort().join('|');
}

function coveredCells(panels) {
  const out = [];
  for (const p of panels)
    for (let r = p.r; r < p.r + p.h; r++)
      for (let c = p.c; c < p.c + p.w; c++) out.push(`${r},${c}`);
  return new Set(out);
}

function isNonRectangular(panels) {
  const { minR, maxR, minC, maxC } = bboxOf(coveredCells(panels));
  const bboxRows = maxR - minR + 1, bboxCols = maxC - minC + 1;
  return bboxRows * bboxCols !== 64; // solid rectangle covering exactly 64 cells is rectangular
}

function compact(panels) {
  const { minR, minC } = bboxOf(coveredCells(panels));
  let maxR = 0, maxC = 0;
  const shifted = panels.map(p => {
    const r = p.r - minR, c = p.c - minC;
    maxR = Math.max(maxR, r + p.h);
    maxC = Math.max(maxC, c + p.w);
    return { ...p, r, c };
  });
  return { rows: maxR, cols: maxC, panels: shifted };
}

const found = [];
const seen = new Set();
let seed = 1;
let attempts = 0;
const MAX_ATTEMPTS = 4_000_000;

while (found.length < TARGET && attempts < MAX_ATTEMPTS) {
  attempts++;
  const rng = mulberry32(seed);
  const mask = buildFootprint(rng);
  const { minR, maxR, minC, maxC } = bboxOf(mask);
  const rows = maxR + 1, cols = maxC + 1;
  if (rows > GRID || cols > GRID) { seed++; continue; }
  if ((maxR - minR + 1) > MAX_SPAN || (maxC - minC + 1) > MAX_SPAN) { seed++; continue; }

  const res = solve(mask, rows, cols, seed);
  seed++;
  if (!res) continue;

  const cellCount = res.panels.reduce((s, p) => s + p.area, 0);
  if (cellCount !== 64) continue;
  if (!isNonRectangular(res.panels)) continue;

  const compacted = compact(res.panels);
  if (compacted.rows > MAX_SPAN || compacted.cols > MAX_SPAN) continue;

  const sig = signature(compacted.panels);
  if (seen.has(sig)) continue;
  seen.add(sig);
  found.push(compacted);

  if (found.length % 25 === 0) console.log(`${found.length}/${TARGET} (seed ${seed}, attempts ${attempts})`);
}

console.log(`generated ${found.length} unique non-rectangular layouts after ${attempts} attempts`);

// sanity check
for (const [i, { rows, cols, panels }] of found.entries()) {
  const counts = {};
  for (const p of panels) {
    const k = `${Math.min(p.h, p.w)}x${Math.max(p.h, p.w)}`;
    counts[k] = (counts[k] || 0) + 1;
  }
  const cells = Array(rows * cols).fill(-1);
  for (const p of panels)
    for (let r = p.r; r < p.r + p.h; r++)
      for (let c = p.c; c < p.c + p.w; c++) cells[r * cols + c] = p.id;
  const filled = cells.filter(v => v !== -1).length;
  const ok =
    panels.length === 17 && filled === 64 &&
    counts['2x3'] === 4 && counts['2x2'] === 5 &&
    counts['1x3'] === 4 && counts['1x2'] === 4 &&
    rows <= MAX_SPAN && cols <= MAX_SPAN &&
    rows * cols !== 64;
  if (!ok) { console.error(`layout ${i} FAILED`, counts, { rows, cols, filled }); process.exit(1); }
}
console.log('all non-rectangular layouts validated');

require('fs').writeFileSync(
  require('path').join(__dirname, 'nonrect_layouts.json'),
  JSON.stringify(found.map(f => ({ rows: f.rows, cols: f.cols, panels: f.panels })), null, 1)
);
console.log('wrote nonrect_layouts.json');
