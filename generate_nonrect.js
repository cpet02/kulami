// Generates non-rectangular Kulami board layouts: same 17-panel multiset,
// packed into an irregular region (not a full rectangle) so the outer
// silhouette is non-rectangular, exactly as the rulebook's "irregular game
// field" diagram shows. Panels never overlap and never leave the region.

const PIECE_TYPES = [
  { name: '2x3', count: 4, orients: [[2, 3], [3, 2]] },
  { name: '2x2', count: 5, orients: [[2, 2]] },
  { name: '1x3', count: 4, orients: [[1, 3], [3, 1]] },
  { name: '1x2', count: 4, orients: [[1, 2], [2, 1]] },
];
const TOTAL_CELLS = 4*6 + 5*4 + 4*3 + 4*2; // 64

const GRID = 10; // max extent in any direction, per the rulebook
const TARGET = 250;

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

// Build an irregular "region" mask within a GRIDxGRID box: a random
// orthogonally-connected blob of exactly TOTAL_CELLS cells, grown from a
// seed cell, biased to avoid becoming a perfect rectangle.
function growRegion(rng) {
  const cells = new Set();
  const startR = 2 + Math.floor(rng() * (GRID - 4));
  const startC = 2 + Math.floor(rng() * (GRID - 4));
  cells.add(startR * GRID + startC);
  const frontier = [[startR, startC]];

  function neighbours(r, c) {
    return [[r-1,c],[r+1,c],[r,c-1],[r,c+1]]
      .filter(([nr,nc]) => nr>=0 && nc>=0 && nr<GRID && nc<GRID);
  }

  while (cells.size < TOTAL_CELLS) {
    // pick a random cell adjacent to the current region
    const candidates = [];
    for (const key of cells) {
      const r = Math.floor(key / GRID), c = key % GRID;
      for (const [nr, nc] of neighbours(r, c)) {
        const nk = nr * GRID + nc;
        if (!cells.has(nk)) candidates.push(nk);
      }
    }
    if (!candidates.length) return null; // boxed in, retry with new seed
    const pick = candidates[Math.floor(rng() * candidates.length)];
    cells.add(pick);
  }
  return cells;
}

function bboxOf(cells) {
  let minR = GRID, maxR = -1, minC = GRID, maxC = -1;
  for (const key of cells) {
    const r = Math.floor(key / GRID), c = key % GRID;
    if (r < minR) minR = r; if (r > maxR) maxR = r;
    if (c < minC) minC = c; if (c > maxC) maxC = c;
  }
  return { minR, maxR, minC, maxC };
}

// Is the region exactly a filled rectangle? (i.e. every cell in the bbox
// is present) — if so it's not "non-rectangular" and we reject it.
function isRectangular(cells) {
  const { minR, maxR, minC, maxC } = bboxOf(cells);
  const area = (maxR - minR + 1) * (maxC - minC + 1);
  return area === cells.size;
}

function firstEmpty(occ, region, rows, cols) {
  for (let r = 0; r < rows; r++)
    for (let c = 0; c < cols; c++)
      if (region.has(r * cols + c) && occ[r * cols + c] === -1) return [r, c];
  return null;
}
function fits(occ, region, rows, cols, r, c, h, w) {
  if (r + h > rows || c + w > cols) return false;
  for (let i = r; i < r + h; i++)
    for (let j = c; j < c + w; j++) {
      const k = i * cols + j;
      if (!region.has(k) || occ[k] !== -1) return false;
    }
  return true;
}
function place(occ, cols, r, c, h, w, id) {
  for (let i = r; i < r + h; i++)
    for (let j = c; j < c + w; j++) occ[i * cols + j] = id;
}

function solve(region, rows, cols, rng) {
  const occ = new Array(rows * cols).fill(-1);
  const remaining = PIECE_TYPES.map(p => p.count);
  const panels = [];
  let nodes = 0;

  function bt() {
    if (++nodes > 300000) return false;
    const spot = firstEmpty(occ, region, rows, cols);
    if (!spot) return true;
    const [r, c] = spot;
    const order = shuffle(PIECE_TYPES.map((_, i) => i), rng);
    for (const ti of order) {
      if (remaining[ti] === 0) continue;
      const orients = shuffle([...PIECE_TYPES[ti].orients], rng);
      for (const [h, w] of orients) {
        if (!fits(occ, region, rows, cols, r, c, h, w)) continue;
        const id = panels.length;
        place(occ, cols, r, c, h, w, id);
        panels.push({ id, r, c, h, w, area: h * w });
        remaining[ti]--;
        if (bt()) return true;
        remaining[ti]++;
        panels.pop();
        place(occ, cols, r, c, h, w, -1);
      }
    }
    return false;
  }
  return bt() ? panels : null;
}

function signature(panels) {
  return panels.map(p => `${p.r},${p.c},${p.h},${p.w}`).sort().join('|');
}

const found = [];
const seen = new Set();
let seed = 1, attempts = 0;

while (found.length < TARGET && attempts < 400000) {
  attempts++;
  const rng = mulberry32(seed++);
  const region = growRegion(rng);
  if (!region) continue;
  if (isRectangular(region)) continue; // must be non-rectangular

  const { minR, maxR, minC, maxC } = bboxOf(region);
  const rows = maxR - minR + 1, cols = maxC - minC + 1;
  if (rows > GRID || cols > GRID) continue;

  // normalise region to 0-based
  const norm = new Set();
  for (const key of region) {
    const r = Math.floor(key / GRID) - minR, c = (key % GRID) - minC;
    norm.add(r * cols + c);
  }

  const panels = solve(norm, rows, cols, rng);
  if (!panels) continue;

  const sig = signature(panels) + `@${rows}x${cols}`;
  if (seen.has(sig)) continue;
  seen.add(sig);
  found.push({ rows, cols, panels });
}

console.log(`generated ${found.length} unique non-rectangular layouts after ${attempts} attempts`);

// validate every layout: correct piece multiset, no overlaps, non-rectangular
for (const [i, { rows, cols, panels }] of found.entries()) {
  const counts = {};
  const occ = new Array(rows * cols).fill(-1);
  for (const p of panels) {
    const key = `${Math.min(p.h, p.w)}x${Math.max(p.h, p.w)}`;
    counts[key] = (counts[key] || 0) + 1;
    for (let r = p.r; r < p.r + p.h; r++)
      for (let c = p.c; c < p.c + p.w; c++) {
        const k = r * cols + c;
        if (occ[k] !== -1) { console.error(`layout ${i} overlap`); process.exit(1); }
        occ[k] = p.id;
      }
  }
  const filled = occ.filter(v => v !== -1).length;
  const ok = panels.length === 17 && filled === TOTAL_CELLS &&
    counts['2x3'] === 4 && counts['2x2'] === 5 && counts['1x3'] === 4 && counts['1x2'] === 4;
  if (!ok) { console.error(`layout ${i} FAILED`, counts, filled); process.exit(1); }

  // confirm non-rectangular: not every cell of the bbox is filled
  if (filled === rows * cols) { console.error(`layout ${i} is rectangular!`); process.exit(1); }
}
console.log('all non-rectangular layouts validated');

require('fs').writeFileSync(
  require('path').join(__dirname, 'layouts-nonrect.json'),
  JSON.stringify(found.map(f => ({ rows: f.rows, cols: f.cols, panels: f.panels })), null, 1)
);
console.log('wrote layouts-nonrect.json');
