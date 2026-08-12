// Generates valid Kulami board layouts by exact-packing the 17 panels.
// Panel set (from the rules): 4x(6 fields), 5x(4 fields), 4x(3 fields), 4x(2 fields)
//   -> 4x(2x3), 5x(2x2), 4x(1x3), 4x(1x2) = 24+20+12+8 = 64 cells

const PIECE_TYPES = [
  { name: '2x3', count: 4, orients: [[2, 3], [3, 2]] },
  { name: '2x2', count: 5, orients: [[2, 2]] },
  { name: '1x3', count: 4, orients: [[1, 3], [3, 1]] },
  { name: '1x2', count: 4, orients: [[1, 2], [2, 1]] },
];

const ROWS = 8, COLS = 8;
const TARGET = 250;

function shuffle(a, rng) {
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// Simple seeded RNG so results are reproducible
function mulberry32(seed) {
  return function () {
    seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function firstEmpty(grid) {
  for (let r = 0; r < ROWS; r++)
    for (let c = 0; c < COLS; c++)
      if (grid[r][c] === -1) return [r, c];
  return null;
}

function fits(grid, r, c, h, w) {
  if (r + h > ROWS || c + w > COLS) return false;
  for (let i = r; i < r + h; i++)
    for (let j = c; j < c + w; j++)
      if (grid[i][j] !== -1) return false;
  return true;
}

function place(grid, r, c, h, w, id) {
  for (let i = r; i < r + h; i++)
    for (let j = c; j < c + w; j++) grid[i][j] = id;
}

function solve(seed) {
  const rng = mulberry32(seed);
  const grid = Array.from({ length: ROWS }, () => Array(COLS).fill(-1));
  const remaining = PIECE_TYPES.map(p => p.count);
  const panels = [];
  let nodes = 0;

  function bt() {
    if (++nodes > 500000) return false; // bail on pathological branches
    const spot = firstEmpty(grid);
    if (!spot) return true;
    const [r, c] = spot;

    // try piece types in random order for layout variety
    const order = shuffle(PIECE_TYPES.map((_, i) => i), rng);
    for (const ti of order) {
      if (remaining[ti] === 0) continue;
      const orients = shuffle([...PIECE_TYPES[ti].orients], rng);
      for (const [h, w] of orients) {
        if (!fits(grid, r, c, h, w)) continue;
        const id = panels.length;
        place(grid, r, c, h, w, id);
        panels.push({ id, r, c, h, w, area: h * w });
        remaining[ti]--;
        if (bt()) return true;
        remaining[ti]++;
        panels.pop();
        place(grid, r, c, h, w, -1);
      }
    }
    return false;
  }

  return bt() ? { grid, panels } : null;
}

// canonical signature to dedupe identical layouts
function signature(panels) {
  return panels
    .map(p => `${p.r},${p.c},${p.h},${p.w}`)
    .sort()
    .join('|');
}

const found = [];
const seen = new Set();
let seed = 1;
while (found.length < TARGET && seed < 200000) {
  const res = solve(seed++);
  if (res) {
    const sig = signature(res.panels);
    if (!seen.has(sig)) {
      seen.add(sig);
      found.push(res);
    }
  }
}

console.log(`generated ${found.length} unique layouts after ${seed - 1} seeds`);

// sanity check every layout
for (const [i, { grid, panels }] of found.entries()) {
  const counts = {};
  for (const p of panels) {
    const key = `${Math.min(p.h, p.w)}x${Math.max(p.h, p.w)}`;
    counts[key] = (counts[key] || 0) + 1;
  }
  const cells = grid.flat();
  const ok =
    panels.length === 17 &&
    cells.every(v => v !== -1) &&
    cells.length === 64 &&
    counts['2x3'] === 4 && counts['2x2'] === 5 &&
    counts['1x3'] === 4 && counts['1x2'] === 4;
  if (!ok) { console.error(`layout ${i} FAILED`, counts); process.exit(1); }
}
console.log('all layouts validated: 17 panels, 64 cells, correct piece multiset');

// print one for eyeballing
console.log('\nsample layout 0:');
for (const row of found[0].grid) {
  console.log(row.map(v => v.toString(36)).join(' '));
}

require('fs').writeFileSync(
  require('path').join(__dirname, 'layouts.json'),
  JSON.stringify(found.map(f => ({ rows: ROWS, cols: COLS, panels: f.panels })), null, 1)
);
console.log('\nwrote layouts.json');
