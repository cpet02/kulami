// Transport-agnostic room logic. Knows nothing about WebSockets — it just
// receives messages and returns lists of {to, msg} to deliver. This is what
// makes the port to Cloudflare Durable Objects straightforward later.

import * as G from './game.js';
import layouts from './layouts.json' with { type: 'json' };

const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no I/O/0/1
const rooms = new Map(); // code -> {players:[{id,colour,connected}], state, level, seq}

function makeCode() {
  let code;
  do {
    code = Array.from({ length: 4 },
      () => CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)]).join('');
  } while (rooms.has(code));
  return code;
}

// Client never receives the full panel map twice; state is small enough
// (~64 cells) that resending it each turn is simpler than diffing.
function stateFor(room, playerId) {
  const p = room.players.find(x => x.id === playerId);
  return {
    type: 'state',
    seq: room.seq,
    yourColour: p ? p.colour : null,
    state: room.state,
    level: room.level,
  };
}

function broadcast(room) {
  return room.players.map(p => ({ to: p.id, msg: stateFor(room, p.id) }));
}

function handle(playerId, msg) {
  switch (msg.type) {

    case 'create': {
      const code = makeCode();
      const room = {
        code,
        players: [{ id: playerId, colour: null, connected: true }],
        state: null,
        seq: 0,
        level: clampLevel(msg.level),
        // host's table settings, reused on every rematch
        opts: {
          boardIndex: normaliseBoard(msg.boardIndex),
          firstColour: normaliseFirst(msg.firstColour),
          marbles: normaliseMarbles(msg.marbles),
        },
      };
      rooms.set(code, room);
      return [{ to: playerId, msg: { type: 'created', code } }];
    }

    case 'join': {
      const code = (msg.code || '').toUpperCase();
      const room = rooms.get(code);
      if (!room) return [{ to: playerId, msg: { type: 'error', message: 'No such room' } }];

      const existing = room.players.find(p => p.id === playerId);
      if (existing) {
        // Same cid rejoining a room it already has a seat in — this is the
        // reconnect path (dropped socket, backgrounded tab, etc). The room
        // is a persistent entity independent of any one connection, so we
        // just reattach rather than treating this as a new player.
        existing.connected = true;
        existing.disconnectedAt = null;
        return broadcast(room);
      }
      if (room.players.length >= 2) return [{ to: playerId, msg: { type: 'error', message: 'Room is full' } }];

      room.players.push({ id: playerId, colour: null, connected: true });
      deal(room);
      return broadcast(room);
    }

    // Explicit quit — actually vacates the seat, unlike a dropped
    // connection (see markDisconnected, called from the Worker's
    // webSocketClose). Freeing the seat here means the code could accept
    // a fresh second player again.
    case 'leave': {
      return leaveRoom(playerId);
    }

    case 'move': {
      const room = findRoomOf(playerId);
      if (!room || !room.state) return [];
      const me = room.players.find(p => p.id === playerId);

      // authority: reject anything not from the player to move
      if (me.colour !== room.state.turn)
        return [{ to: playerId, msg: { type: 'error', message: 'Not your turn' } }];
      // stale client guard — ignore moves computed against an older state
      if (msg.seq !== room.seq) return [{ to: playerId, msg: stateFor(room, playerId) }];
      if (!G.isLegal(room.state, msg.r, msg.c))
        return [{ to: playerId, msg: { type: 'error', message: 'Illegal move' } }];

      room.state = G.applyMove(room.state, msg.r, msg.c);
      room.seq++;
      return broadcast(room);
    }

    case 'rematch': {
      const room = findRoomOf(playerId);
      if (!room || room.players.length < 2) return [];
      deal(room);
      return broadcast(room);
    }

    default:
      return [];
  }
}

// --- table settings ---------------------------------------------------

const clampLevel = v => ([0, 1, 2].includes(+v) ? +v : 0);
const normaliseBoard = v =>
  Number.isInteger(+v) && +v >= 0 && +v < layouts.length ? +v : -1; // -1 = random
const normaliseFirst = v => (v === G.RED || v === G.BLACK ? v : 'random');
// Per-player marble count. The HOST's choice governs the table, same as
// board index and level — a joiner's local slider is ignored. Clamped to a
// sane band; an over-filled board simply ends when no legal move remains,
// an under-filled one just ends early, both harmless.
const MIN_MARBLES = 5, MAX_MARBLES = 40;
const normaliseMarbles = v =>
  Number.isFinite(+v) ? Math.max(MIN_MARBLES, Math.min(MAX_MARBLES, Math.round(+v)))
                      : G.MARBLES_PER_PLAYER;

// Deals a fresh board into an existing room, honouring the host's settings.
// Colours are reassigned each deal so a fixed "Red starts" doesn't mean the
// same person always moves first.
function deal(room) {
  const { boardIndex, firstColour, marbles } = room.opts;
  const layout = boardIndex >= 0
    ? layouts[boardIndex]
    : layouts[Math.floor(Math.random() * layouts.length)];

  const swap = Math.random() < 0.5 ? 0 : 1;
  room.players[swap].colour = G.RED;
  room.players[1 - swap].colour = G.BLACK;

  const first = firstColour === 'random'
    ? (Math.random() < 0.5 ? G.RED : G.BLACK)
    : firstColour;

  room.state = G.createState(layout, first, marbles);
  room.seq = 0;
}

function findRoomOf(playerId) {
  for (const room of rooms.values())
    if (room.players.some(p => p.id === playerId)) return room;
  return null;
}

// A dropped socket (tab close without an explicit Quit, lost connection,
// backgrounded app) — the room is a persistent entity, not owned by the
// connection, so the seat stays reserved and the room stays alive. The
// same cid can reattach later via 'join' (see the reconnect branch above).
// Freed automatically only after DISCONNECT_TIMEOUT_MS with no reconnect
// (see sweepStale, driven by the Worker's alarm) — otherwise via 'leave'.
const DISCONNECT_TIMEOUT_MS = 2 * 60 * 1000; // 2 minutes

function markDisconnected(playerId) {
  const room = findRoomOf(playerId);
  if (!room) return [];
  const p = room.players.find(x => x.id === playerId);
  if (p) { p.connected = false; p.disconnectedAt = Date.now(); }
  return [];
}

// Called from the Worker's alarm handler. Evicts anyone who's been
// disconnected longer than maxAgeMs, same effect as an explicit leave
// (frees the seat, notifies whoever's left, deletes empty rooms).
function sweepStale(maxAgeMs = DISCONNECT_TIMEOUT_MS) {
  const now = Date.now();
  const outbound = [];
  for (const room of [...rooms.values()]) {
    const stale = room.players.filter(p => !p.connected && (now - (p.disconnectedAt || 0)) >= maxAgeMs);
    for (const p of stale) outbound.push(...leaveRoom(p.id));
  }
  return outbound;
}

// Whether any room still has a disconnected-but-not-yet-timed-out seat —
// the Worker uses this to decide whether to keep polling via alarm() or
// let the loop go quiet.
function hasPendingDisconnects() {
  for (const room of rooms.values())
    if (room.players.some(p => !p.connected)) return true;
  return false;
}

function leaveRoom(playerId) {
  const room = findRoomOf(playerId);
  if (!room) return [];
  room.players = room.players.filter(p => p.id !== playerId);
  if (room.players.length === 0) { rooms.delete(room.code); return []; }
  return room.players.map(p => ({
    to: p.id, msg: { type: 'opponentLeft' },
  }));
}

export { handle, leaveRoom, markDisconnected, sweepStale, hasPendingDisconnects, findRoomOf, rooms };
