// Pure Kulami rules engine. No I/O, no DOM. Shared by server and client.

const RED = 'red', BLACK = 'black';
const MARBLES_PER_PLAYER = 28;

// `marbles` is the per-player starting count (each player gets this many,
// not this many between them). Defaults to the standard 28. Nothing else in
// the engine hardcodes the count — legalMoves() reads marblesLeft[turn], so
// a custom count propagates everywhere for free. Scoring is unaffected.
function createState(layout, firstPlayer, marbles = MARBLES_PER_PLAYER) {
  const n = Number.isFinite(+marbles) && +marbles > 0
    ? Math.round(+marbles) : MARBLES_PER_PLAYER;
  const { rows, cols, panels } = layout;
  const cells = Array(rows * cols).fill(null);
  const panelMap = {};
  for (const p of panels) {
    panelMap[p.id] = p;
    for (let r = p.r; r < p.r + p.h; r++)
      for (let c = p.c; c < p.c + p.w; c++)
        cells[r * cols + c] = { panelId: p.id, marble: null };
  }
  return {
    rows, cols, cells, panels: panelMap,
    turn: firstPlayer,
    history: [],                 // [{r,c,panelId,colour}]
    marblesLeft: { [RED]: n, [BLACK]: n },
    over: false,
  };
}

const idx = (s, r, c) => r * s.cols + c;
const cellAt = (s, r, c) =>
  (r < 0 || c < 0 || r >= s.rows || c >= s.cols) ? null : s.cells[idx(s, r, c)];

const lastMove = s => s.history[s.history.length - 1] || null;
const secondLastMove = s => s.history[s.history.length - 2] || null;

// The two panels most recently used are off limits.
// On turns 1 and 2 the relevant moves don't exist yet, so nothing is blocked.
function blockedPanels(s) {
  return new Set(
    [lastMove(s), secondLastMove(s)].filter(Boolean).map(m => m.panelId)
  );
}

function legalMoves(s) {
  if (s.over) return [];
  if (s.marblesLeft[s.turn] <= 0) return [];

  const last = lastMove(s);
  const blocked = blockedPanels(s);
  const out = [];

  for (let r = 0; r < s.rows; r++) {
    for (let c = 0; c < s.cols; c++) {
      const cell = cellAt(s, r, c);
      if (!cell || cell.marble) continue;
      // NOTE: a row/column continues across holes and gaps in the field,
      // so this is a pure index match, not a contiguity walk.
      if (last && r !== last.r && c !== last.c) continue;
      if (blocked.has(cell.panelId)) continue;
      out.push({ r, c });
    }
  }
  return out;
}

function isLegal(s, r, c) {
  return legalMoves(s).some(m => m.r === r && m.c === c);
}

// Returns a NEW state; never mutates the input.
function applyMove(s, r, c) {
  if (!isLegal(s, r, c)) throw new Error(`illegal move ${r},${c}`);
  const next = structuredClone(s);
  const cell = next.cells[idx(next, r, c)];
  cell.marble = next.turn;
  next.history.push({ r, c, panelId: cell.panelId, colour: next.turn });
  next.marblesLeft[next.turn]--;
  next.turn = next.turn === RED ? BLACK : RED;
  if (legalMoves(next).length === 0) next.over = true;
  return next;
}

// --- Scoring -------------------------------------------------------------

// Base game: each panel goes to whoever holds a majority of its cells.
// Ties are excluded entirely. Score = panel AREA, not marble count.
function scorePanels(s) {
  const score = { [RED]: 0, [BLACK]: 0 };
  const owners = {};
  for (const p of Object.values(s.panels)) {
    let red = 0, black = 0;
    for (let r = p.r; r < p.r + p.h; r++)
      for (let c = p.c; c < p.c + p.w; c++) {
        const m = s.cells[idx(s, r, c)].marble;
        if (m === RED) red++; else if (m === BLACK) black++;
      }
    if (red > black) { score[RED] += p.area; owners[p.id] = RED; }
    else if (black > red) { score[BLACK] += p.area; owners[p.id] = BLACK; }
    else owners[p.id] = null;
  }
  return { score, owners };
}

// Level 1: largest orthogonally-connected same-colour region.
// Diagonal adjacency does NOT connect (explicit in the rules).
function largestArea(s, colour) {
  const seen = new Set();
  let best = [];
  for (let r = 0; r < s.rows; r++) {
    for (let c = 0; c < s.cols; c++) {
      const cell = cellAt(s, r, c);
      if (!cell || cell.marble !== colour || seen.has(idx(s, r, c))) continue;
      const stack = [[r, c]], region = [];
      seen.add(idx(s, r, c));
      while (stack.length) {
        const [cr, cc] = stack.pop();
        region.push({ r: cr, c: cc });
        for (const [dr, dc] of [[1,0],[-1,0],[0,1],[0,-1]]) {
          const nr = cr + dr, nc = cc + dc;
          const n = cellAt(s, nr, nc);
          if (!n || n.marble !== colour || seen.has(idx(s, nr, nc))) continue;
          seen.add(idx(s, nr, nc));
          stack.push([nr, nc]);
        }
      }
      if (region.length > best.length) best = region;
    }
  }
  return best;
}

// Level 2: straight runs of >=5 same-colour marbles. Runs cross gaps? No -
// a chain is a contiguous line of marbles, so adjacency is required here.
function chains(s, colour, min = 5) {
  const dirs = [[0,1],[1,0],[1,1],[1,-1]];
  const found = [];
  for (let r = 0; r < s.rows; r++) {
    for (let c = 0; c < s.cols; c++) {
      const cell = cellAt(s, r, c);
      if (!cell || cell.marble !== colour) continue;
      for (const [dr, dc] of dirs) {
        const prev = cellAt(s, r - dr, c - dc);
        if (prev && prev.marble === colour) continue; // not the run's start
        const run = [];
        let nr = r, nc = c, n = cell;
        while (n && n.marble === colour) {
          run.push({ r: nr, c: nc });
          nr += dr; nc += dc;
          n = cellAt(s, nr, nc);
        }
        if (run.length >= min) found.push(run);
      }
    }
  }
  return found;
}

function score(s, level = 0) {
  const { score: base, owners } = scorePanels(s);
  const total = { [RED]: base[RED], [BLACK]: base[BLACK] };
  const detail = { panels: { ...base }, owners };

  if (level >= 1) {
    const ra = largestArea(s, RED).length, ba = largestArea(s, BLACK).length;
    detail.areas = { [RED]: ra, [BLACK]: ba };
    // "the player who controls the larger area adds his points surplus"
    if (ra > ba) total[RED] += ra - ba;
    else if (ba > ra) total[BLACK] += ba - ra;
  }
  if (level >= 2) {
    const rc = chains(s, RED), bc = chains(s, BLACK);
    const rSum = rc.reduce((a, x) => a + x.length, 0);
    const bSum = bc.reduce((a, x) => a + x.length, 0);
    detail.chains = { [RED]: rc, [BLACK]: bc, sums: { [RED]: rSum, [BLACK]: bSum } };
    if (rSum > bSum) total[RED] += rSum - bSum;
    else if (bSum > rSum) total[BLACK] += bSum - rSum;
  }

  detail.total = total;
  detail.winner = total[RED] > total[BLACK] ? RED
                : total[BLACK] > total[RED] ? BLACK : 'tie';
  return detail;
}

// Helper: cell indices belonging to a colour's largest connected area.
function largestAreaCells(s, colour) {
  return new Set(largestArea(s, colour).map(({ r, c }) => idx(s, r, c)));
}

// Helper: chain id -> Set of cell indices, for every qualifying (5+) chain.
function chainCellsMap(s, colour) {
  const found = chains(s, colour, 5);
  const map = new Map();
  for (let i = 0; i < found.length; i++)
    map.set(i, new Set(found[i].map(({ r, c }) => idx(s, r, c))));
  return map;
}

const KulamiRules = {
  RED, BLACK, MARBLES_PER_PLAYER,
  createState, legalMoves, isLegal, applyMove,
  score, scorePanels, largestArea, largestAreaCells, chains, chainCellsMap,
  lastMove, blockedPanels,
};

// ESM export for the Worker (and Node, via package.json "type":"module").
// Also set as a global in case client/index.html still loads this as a
// plain <script> — harmless when loaded as type="module" too.
if (typeof window !== 'undefined') globalThis.KulamiRules = KulamiRules;

export {
  RED, BLACK, MARBLES_PER_PLAYER,
  createState, legalMoves, isLegal, applyMove,
  score, scorePanels, largestArea, largestAreaCells, chains, chainCellsMap,
  lastMove, blockedPanels,
};
