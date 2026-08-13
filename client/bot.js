// Kulami CPU opponent. Pure — operates only against game.js, never touches
// the DOM, the client, or rooms.js. Safe to run in the browser or in Node
// (selfplay.js can drive two bots against each other from here).
//
// Difficulty 1-5, chosen by the player:
//   1  random legal move
//   2  greedy on immediate score delta only
//   3  greedy + tiebreak on restricting the opponent's replies
//   4  negamax, depth 2 (bot move + opponent's best reply), alpha-beta
//   5  negamax, depth 4, alpha-beta
//
// Depths 4/5 are bounded by both a node budget and a branching cap, so a
// pathological board can't hang the tab. The search degrades to a shallower
// but still-sane answer rather than running long.

import * as G from './game.js';

const other = c => (c === G.RED ? G.BLACK : G.RED);

// Positive = good for `colour`. Uses the same scoring the game is actually
// won by, so the bot optimises the real objective rather than a proxy.
function evaluate(s, colour, level) {
  const d = G.score(s, level);
  return d.total[colour] - d.total[other(colour)];
}

// How much this move changes our score margin right now, ignoring replies.
function immediateGain(s, move, colour, level) {
  const next = G.applyMove(s, move.r, move.c);
  return evaluate(next, colour, level);
}

// Denying the opponent options is worth real tempo in Kulami: a move that
// leaves them few legal squares often forces them onto a panel we already
// hold. Used as a tiebreak, never as the primary signal.
function opponentMobility(s, move) {
  const next = G.applyMove(s, move.r, move.c);
  return G.legalMoves(next).length;
}

function pickRandom(moves) {
  return moves[Math.floor(Math.random() * moves.length)];
}

// Shuffle so equal-scoring moves don't always resolve to the same corner —
// keeps repeat games from playing out identically.
function shuffled(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function greedy(s, colour, level, useMobilityTiebreak) {
  const moves = shuffled(G.legalMoves(s));
  let best = null, bestGain = -Infinity, bestMob = Infinity;
  for (const m of moves) {
    const gain = immediateGain(s, m, colour, level);
    if (gain > bestGain) {
      best = m; bestGain = gain;
      bestMob = useMobilityTiebreak ? opponentMobility(s, m) : 0;
    } else if (useMobilityTiebreak && gain === bestGain) {
      const mob = opponentMobility(s, m);
      if (mob < bestMob) { best = m; bestMob = mob; }
    }
  }
  return best;
}

// --- search --------------------------------------------------------------

const NODE_BUDGET = 20000;

// Order moves by their immediate gain before recursing. Good ordering is
// what makes alpha-beta actually prune, and it also lets us safely take
// only the top `cap` candidates at depth.
function orderedMoves(s, colour, level, cap) {
  const scored = shuffled(G.legalMoves(s))
    .map(m => ({ m, v: immediateGain(s, m, colour, level) }))
    .sort((a, b) => b.v - a.v);
  return scored.slice(0, cap).map(x => x.m);
}

function negamax(s, depth, alpha, beta, colour, level, cap, ctx) {
  if (ctx.nodes++ > NODE_BUDGET) return evaluate(s, colour, level);
  if (depth === 0 || s.over) return evaluate(s, colour, level);

  const moves = orderedMoves(s, s.turn, level, cap);
  if (moves.length === 0) return evaluate(s, colour, level);

  let best = -Infinity;
  for (const m of moves) {
    const next = G.applyMove(s, m.r, m.c);
    // Negate: the child is evaluated from the mover's perspective, and the
    // side to move alternates, so a good child score is a bad one for us.
    const v = -negamax(next, depth - 1, -beta, -alpha, other(colour), level, cap, ctx);
    if (v > best) best = v;
    if (best > alpha) alpha = best;
    if (alpha >= beta) break;      // opponent would never allow this line
  }
  return best;
}

function searchBest(s, depth, colour, level, cap) {
  const ctx = { nodes: 0 };
  const moves = orderedMoves(s, colour, level, cap);
  if (moves.length === 0) return null;

  let best = moves[0], bestVal = -Infinity;
  for (const m of moves) {
    const next = G.applyMove(s, m.r, m.c);
    const v = -negamax(next, depth - 1, -Infinity, Infinity, other(colour), level, cap, ctx);
    if (v > bestVal) { bestVal = v; best = m; }
  }
  return best;
}

// --- public API ----------------------------------------------------------

// Returns {r,c} or null if there are no legal moves. `level` is the SCORING
// level (0/1/2) the game is being played at — the bot evaluates against the
// same rules the humans are scored by. `difficulty` is 1-5.
function chooseMove(state, level = 0, difficulty = 3) {
  if (!state || state.over) return null;
  const moves = G.legalMoves(state);
  if (moves.length === 0) return null;
  if (moves.length === 1) return moves[0];

  const colour = state.turn;
  const d = Math.max(1, Math.min(5, Math.round(+difficulty) || 3));

  switch (d) {
    case 1: return pickRandom(moves);
    case 2: return greedy(state, colour, level, false);
    case 3: return greedy(state, colour, level, true);
    case 4: return searchBest(state, 2, colour, level, 12);
    case 5: return searchBest(state, 4, colour, level, 8);
    default: return greedy(state, colour, level, true);
  }
}

const KulamiBot = { chooseMove, evaluate };

if (typeof window !== 'undefined') globalThis.KulamiBot = KulamiBot;

export { chooseMove, evaluate };
