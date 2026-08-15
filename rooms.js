// Transport-agnostic room logic. Knows nothing about WebSockets — it just
// receives messages and returns lists of {to, msg} to deliver. This is what
// makes the port to Cloudflare Durable Objects straightforward later.

import * as G from './game.js';
import layouts from './layouts.json' with { type: 'json' };
import nonRectLayouts from './nonrect_layouts.json' with { type: 'json' };

function listFor(boardType) {
  return boardType === 'nonRectangular' ? nonRectLayouts : layouts;
}

// Minimal shape check so a malformed/hostile customBoard payload can't
// crash the room or corrupt game state.
function validateCustomBoard(layout) {
  if (!layout || typeof layout !== 'object') return null;
  const { rows, cols, panels } = layout;
  if (!Number.isInteger(rows) || !Number.isInteger(cols)) return null;
  if (rows <= 0 || cols <= 0 || rows > 12 || cols > 12) return null;
  if (!Array.isArray(panels) || panels.length === 0 || panels.length > 40) return null;
  const seen = Array(rows * cols).fill(false);
  for (const p of panels) {
    const { r, c, h, w } = p;
    if (![r, c, h, w].every(Number.isInteger)) return null;
    if (h <= 0 || w <= 0) return null;
    if (r < 0 || c < 0 || r + h > rows || c + w > cols) return null;
    for (let i = r; i < r + h; i++)
      for (let j = c; j < c + w; j++) {
        const cellIdx = i * cols + j;
        if (seen[cellIdx]) return null; // overlap
        seen[cellIdx] = true;
      }
  }
  return { rows, cols, panels: panels.map((p, i) => ({ ...p, id: i, area: p.h * p.w })) };
}

const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no I/O/0/1

// In-memory working set. This is a CACHE, not the source of truth: the
// Durable Object hibernates between moves and that wipes module state, so
// the Worker rehydrates this from DO storage on every wake (see hydrate)
// and writes back whatever changed (see drainChanges). Before that existed,
// a hibernation mid-game silently dropped the room and every subsequent
// move vanished with no error.
const rooms = new Map(); // code -> {players:[{id,colour,connected}], state, level, seq}

// Codes touched since the last drain, so the Worker writes only what moved
// rather than rewriting every room on every message.
const dirty = new Set();
const removed = new Set();

// Call after ANY mutation to a room. Also stamps last-activity, which is
// what the abandoned-room sweep keys off.
function touch(room) {
  room.touchedAt = Date.now();
  dirty.add(room.code);
  removed.delete(room.code);
}

function drop(code) {
  rooms.delete(code);
  dirty.delete(code);
  removed.add(code);
}

// --- persistence bridge (called only by worker.js) ----------------------

// Replaces the working set with what came out of storage. Called on each
// wake before any message is handled.
function hydrate(roomList) {
  rooms.clear();
  dirty.clear();
  removed.clear();
  for (const room of roomList || []) if (room && room.code) rooms.set(room.code, room);
}

// Hands back the pending writes and clears them. Rooms are stored one key
// each rather than as a single blob: a per-room key keeps writes small and
// avoids any chance of bumping the per-value size limit as rooms pile up.
function drainChanges() {
  const changed = [...dirty].map(c => rooms.get(c)).filter(Boolean);
  const gone = [...removed];
  dirty.clear();
  removed.clear();
  return { changed, removed: gone };
}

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

// Belt-and-braces: no caller should ever broadcast a room that hasn't been
// dealt, and a 'state' message carrying null is unrenderable by the client.
function broadcast(room) {
  if (!room.state) return [];
  return room.players.map(p => ({ to: p.id, msg: stateFor(room, p.id) }));
}

function handle(playerId, msg) {
  switch (msg.type) {

    // Keepalive only. Deliberately does nothing to room state — the Worker
    // short-circuits these before touching storage, so a heartbeat every
    // 20s per client never costs a read/write.
    case 'ping':
      return [{ to: playerId, msg: { type: 'pong' } }];

    case 'create': {
      const boardType = normaliseBoardType(msg.boardType);
      let customBoard = null;
      if (boardType === 'custom') {
        customBoard = validateCustomBoard(msg.customBoard);
        if (!customBoard)
          return [{ to: playerId, msg: { type: 'error', message: 'Invalid custom board' } }];
      }

      const code = makeCode();
      const room = {
        code,
        players: [{ id: playerId, colour: null, connected: true }],
        state: null,
        seq: 0,
        level: clampLevel(msg.level),
        // host's table settings, reused on every rematch
        opts: {
          boardType,
          boardIndex: normaliseBoard(msg.boardIndex, boardType),
          customBoard,
          firstColour: normaliseFirst(msg.firstColour),
          marbles: normaliseMarbles(msg.marbles),
        },
      };
      rooms.set(code, room);
      touch(room);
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
        touch(room);
        // A room with no opponent yet has no game state. Sending a 'state'
        // message here hands the client state:null, which it renders as an
        // empty board (host creates, socket drops, reconnect rejoins its
        // own one-seat room). Put them back on the waiting screen instead.
        if (!room.state) return [{ to: playerId, msg: { type: 'created', code } }];
        return broadcast(room);
      }
      if (room.players.length >= 2) return [{ to: playerId, msg: { type: 'error', message: 'Room is full' } }];

      room.players.push({ id: playerId, colour: null, connected: true });
      deal(room);
      touch(room);
      return broadcast(room);
    }

    // Explicit quit — tears the whole room down, unlike a dropped
    // connection (see markDisconnected, called from the Worker's
    // webSocketClose). Quitting is a deliberate "this game is over" from a
    // human, so it ends the game for both seats even if the opponent is
    // currently disconnected and can't be told right now.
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
      touch(room);
      return broadcast(room);
    }

    case 'rematch': {
      const room = findRoomOf(playerId);
      if (!room || room.players.length < 2) return [];
      deal(room);
      touch(room);
      return broadcast(room);
    }

    default:
      return [];
  }
}

// --- table settings ---------------------------------------------------

const clampLevel = v => ([0, 1, 2].includes(+v) ? +v : 0);
const normaliseBoardType = v =>
  ['rectangular', 'nonRectangular', 'custom'].includes(v) ? v : 'rectangular';
const normaliseBoard = (v, boardType) => {
  if (boardType === 'custom') return -1;
  const list = listFor(boardType);
  return Number.isInteger(+v) && +v >= 0 && +v < list.length ? +v : -1; // -1 = random
};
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
  const { boardType, boardIndex, customBoard, firstColour, marbles } = room.opts;
  let layout;
  if (boardType === 'custom' && customBoard) {
    layout = customBoard;
  } else {
    const list = listFor(boardType);
    layout = boardIndex >= 0
      ? list[boardIndex]
      : list[Math.floor(Math.random() * list.length)];
  }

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
  if (p) { p.connected = false; p.disconnectedAt = Date.now(); touch(room); }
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
// Rooms whose players all vanished without an explicit Quit used to just
// leak — harmless while state was in memory (hibernation cleared it), but
// now that rooms persist they'd accumulate in storage forever. Anything
// untouched for this long is gone for good, so reclaim it.
const ABANDONED_MS = 2 * 60 * 60 * 1000; // 2 hours

function sweepAbandoned(maxAgeMs = ABANDONED_MS) {
  const now = Date.now();
  for (const room of [...rooms.values()])
    if (now - (room.touchedAt || 0) >= maxAgeMs) drop(room.code);
}

// True while anything still needs the alarm loop running — either a seat
// waiting out its disconnect timeout, or any room at all still alive and
// eligible for the abandoned sweep.
function needsAlarm() {
  return rooms.size > 0;
}

function hasPendingDisconnects() {
  for (const room of rooms.values())
    if (room.players.some(p => !p.connected)) return true;
  return false;
}

// A deliberate departure ends the ROOM, not just the seat. Leaving a
// one-seat husk behind meant a host could Quit while the opponent was
// X'ed out, and that opponent would later rejoin into a still-live room
// whose game had already been abandoned. Deleting outright means the
// rejoin correctly fails ('No such room') and drops them at the menu.
// Note this also covers the timeout path: sweepStale() calls through here,
// so a timed-out seat likewise closes the room rather than stranding the
// remaining player in a game they can never finish.
function leaveRoom(playerId) {
  const room = findRoomOf(playerId);
  if (!room) return [];
  const others = room.players.filter(p => p.id !== playerId);
  drop(room.code);
  return others.map(p => ({ to: p.id, msg: { type: 'opponentLeft' } }));
}

export {
  handle, leaveRoom, markDisconnected, sweepStale, sweepAbandoned,
  hasPendingDisconnects, needsAlarm, findRoomOf, rooms,
  hydrate, drainChanges,
};
