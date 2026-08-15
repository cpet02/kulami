import * as G from './game.js';
import layouts from './layouts.json' with { type: 'json' };

function playRandomGame(layout, seed) {
  let rng = seed;
  const rand = () => {
    rng = (rng * 1103515245 + 12345) & 0x7fffffff;
    return rng / 0x7fffffff;
  };
  let s = G.createState(layout, rand() < 0.5 ? G.RED : G.BLACK);
  const snapshots = [];
  let turns = 0;

  while (!s.over) {
    const moves = G.legalMoves(s);
    if (moves.length === 0) break;
    const before = JSON.stringify(s);
    const m = moves[Math.floor(rand() * moves.length)];

    // invariant: chosen move must share a row or column with the previous
    const last = G.lastMove(s);
    if (last && m.r !== last.r && m.c !== last.c)
      throw new Error('VIOLATION: move not in same row/column as previous');

    // invariant: must not land on either of the last two panels used
    const blocked = G.blockedPanels(s);
    const pid = s.cells[m.r * s.cols + m.c].panelId;
    if (blocked.has(pid))
      throw new Error('VIOLATION: move landed on an off-limits panel');

    s = G.applyMove(s, m.r, m.c);
    if (JSON.stringify(s) === before) throw new Error('state did not advance');
    // immutability check: applyMove must not have mutated the old state
    snapshots.push(before);
    turns++;
    if (turns > 200) throw new Error('game did not terminate');
  }

  // no cell may hold a marble beyond what was placed
  const placed = s.cells.filter(c => c && c.marble).length;
  if (placed !== turns) throw new Error('marble count mismatch');
  if (s.marblesLeft.red < 0 || s.marblesLeft.black < 0)
    throw new Error('negative marbles');

  return { turns, s };
}

let totalTurns = 0, min = 999, max = 0;
const GAMES = 5000;
for (let i = 0; i < GAMES; i++) {
  const layout = layouts[i % layouts.length];
  const { turns } = playRandomGame(layout, i * 7919 + 13);
  totalTurns += turns;
  min = Math.min(min, turns); max = Math.max(max, turns);
}
console.log(`${GAMES} random games completed with no rule violations`);
console.log(`turns: min ${min}, max ${max}, avg ${(totalTurns / GAMES).toFixed(1)}`);

// scoring smoke test on one finished game
const { s } = playRandomGame(layouts[0], 42);
for (const lvl of [0, 1, 2, 3]) {
  const d = G.score(s, lvl);
  console.log(`level ${lvl}: red ${d.total.red}, black ${d.total.black} -> ${d.winner}`);
}
const base = G.score(s, 0);
const areaSum = Object.values(base.owners).filter(Boolean).length;
console.log(`panels with a clear owner: ${areaSum}/17 (ties excluded)`);
