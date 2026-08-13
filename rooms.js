// Transport-agnostic room logic. Knows nothing about WebSockets — it just
// receives messages and returns lists of {to, msg} to deliver. This is what
// makes the port to Cloudflare Durable Objects straightforward later.

import * as G from './game.js';
import layouts from './layouts.json' with { type: 'json' };

const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no I/O/0/1
const rooms = new Map(); // code -> {players:[{id,colour}], state, level, seq}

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
        players: [{ id: playerId, colour: null }],
        state: null,
        seq: 0,
        level: clampLevel(msg.level),
        // host's table settings, reused on every rematch
        opts: {
          boardIndex: normaliseBoard(msg.boardIndex),
          firstColour: normaliseFirst(msg.firstColour),
        },
      };
      rooms.set(code, room);
      return [{ to: playerId, msg: { type: 'created', code } }];
    }

    case 'join': {
      const code = (msg.code || '').toUpperCase();
      const room = rooms.get(code);
      if (!room) return [{ to: playerId, msg: { type: 'error', message: 'No such room' } }];
      if (room.players.some(p => p.id === playerId)) {
        // already in this room (e.g. duplicate join) — just resend state
        return broadcast(room);
      }
      if (room.players.length >= 2) return [{ to: playerId, msg: { type: 'error', message: 'Room is full' } }];

      room.players.push({ id: playerId, colour: null });
      deal(room);
      return broadcast(room);
    }

    // Explicit quit — frees the seat so someone else could join with the
    // code again. A dropped socket (tab close, lost connection) is treated
    // exactly the same way — see leaveRoom(), called from both here and
    // from the Worker's webSocketClose.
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

// Deals a fresh board into an existing room, honouring the host's settings.
// Colours are reassigned each deal so a fixed "Red starts" doesn't mean the
// same person always moves first.
function deal(room) {
  const { boardIndex, firstColour } = room.opts;
  const layout = boardIndex >= 0
    ? layouts[boardIndex]
    : layouts[Math.floor(Math.random() * layouts.length)];

  const swap = Math.random() < 0.5 ? 0 : 1;
  room.players[swap].colour = G.RED;
  room.players[1 - swap].colour = G.BLACK;

  const first = firstColour === 'random'
    ? (Math.random() < 0.5 ? G.RED : G.BLACK)
    : firstColour;

  room.state = G.createState(layout, first);
  room.seq = 0;
}

function findRoomOf(playerId) {
  for (const room of rooms.values())
    if (room.players.some(p => p.id === playerId)) return room;
  return null;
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

export { handle, leaveRoom, findRoomOf, rooms };
