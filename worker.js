import {
  handle, markDisconnected, sweepStale, sweepAbandoned,
  hasPendingDisconnects, needsAlarm, hydrate, drainChanges,
} from './rooms.js';

const POLL_MS = 30 * 1000; // how often the alarm re-checks while someone's disconnected
const ROOM_PREFIX = 'room:';

export class Lobby {
  constructor(state) {
    this.state = state;
    this.sockets = new Map(); // playerId -> WebSocket
    this.loaded = false;      // has room state been read from storage this wake?
  }

  // Room state has to come out of storage, not memory. The WebSocket
  // Hibernation API deliberately evicts this object between messages —
  // that's the whole point of it — which wipes rooms.js's module-level Map
  // exactly the way it wipes this.sockets. Sockets are rebuilt in
  // rebuildSockets(); this is the equivalent for the rooms themselves.
  // Without it, a hibernation mid-game left findRoomOf() returning null and
  // every later move silently did nothing.
  async load() {
    if (this.loaded) return;
    const stored = await this.state.storage.list({ prefix: ROOM_PREFIX });
    hydrate([...stored.values()]);
    this.loaded = true;
  }

  // Writes back only the rooms that actually changed during this message.
  // One key per room rather than a single blob: keeps each write small and
  // avoids any chance of hitting the per-value size limit as rooms pile up.
  async persist() {
    const { changed, removed } = drainChanges();
    const writes = [];
    for (const room of changed)
      writes.push(this.state.storage.put(ROOM_PREFIX + room.code, room));
    for (const code of removed)
      writes.push(this.state.storage.delete(ROOM_PREFIX + code));
    if (writes.length) await Promise.all(writes);
  }

  async fetch(request) {
    if (request.headers.get('Upgrade') !== 'websocket') {
      return new Response('expected websocket', { status: 400 });
    }
    const { 0: client, 1: server } = new WebSocketPair();
    this.state.acceptWebSocket(server);
    // No id assigned yet — the client's own persistent cid (sent with its
    // first message) becomes this connection's identity, so a reconnect
    // from the same browser resumes the same seat instead of getting a
    // fresh, unrecognised one.
    return new Response(null, { status: 101, webSocket: client });
  }

  // Hibernation wipes this.sockets. On every wake, rebuild it from every
  // currently-open connection (not just the one that triggered the wake) —
  // otherwise a player who's idly waiting (no messages sent) drops out of
  // the map and never receives the next broadcast.
  rebuildSockets() {
    for (const ws of this.state.getWebSockets()) {
      const id = ws.deserializeAttachment();
      if (id) this.sockets.set(id, ws);
    }
  }

  async webSocketMessage(ws, raw) {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    const playerId = msg.cid;
    if (!playerId) return; // malformed — every message must carry the client id

    // First message on this socket: remember its identity for future
    // wakes/close events.
    if (!ws.deserializeAttachment()) ws.serializeAttachment(playerId);

    this.rebuildSockets();
    this.sockets.set(playerId, ws);

    // Heartbeats carry no state, and every client sends one every 20s.
    // Answer them without hydrating from storage — otherwise idle rooms
    // generate a storage read per client per 20s for no reason.
    if (msg.type === 'ping') { this.sendTo(playerId, { type: 'pong' }); return; }

    await this.load();
    const outbound = handle(playerId, msg);
    await this.persist();
    for (const { to, msg: m } of outbound) this.sendTo(to, m);

    // Keep the alarm loop alive while any room exists, so the abandoned
    // sweep eventually reclaims rooms nobody came back to.
    if (needsAlarm()) await this.state.storage.setAlarm(Date.now() + POLL_MS);
  }

  // A closed socket is just that — a closed connection, not a departure.
  // The room (and this player's seat in it) is a persistent entity that
  // outlives any single connection; only an explicit 'leave' message (or
  // the timeout below) vacates a seat. Here we mark the seat disconnected
  // and arm the alarm so it eventually gets swept if nobody reconnects.
  // Sockets are keyed by cid, and a client that quits and immediately
  // reconnects reuses its cid — so the OLD socket's close event would
  // otherwise delete the NEW socket's entry and silently black-hole every
  // later send. Only act if this exact socket is still the live one.
  async webSocketClose(ws) {
    const playerId = ws.deserializeAttachment();
    if (!playerId) return;
    this.rebuildSockets();

    const current = this.sockets.get(playerId);
    if (current && current !== ws) return; // superseded by a newer connection

    // Nor should a superseded socket mark the seat disconnected: the player
    // is right there on a live connection.
    for (const open of this.state.getWebSockets())
      if (open !== ws && open.deserializeAttachment() === playerId) return;

    this.sockets.delete(playerId);
    await this.load();
    markDisconnected(playerId);
    await this.persist();
    await this.state.storage.setAlarm(Date.now() + POLL_MS);
  }

  async webSocketError(ws) {
    await this.webSocketClose(ws);
  }

  // Frees any seat that's been disconnected too long (rooms otherwise
  // live forever — someone has to evict a seat nobody's coming back to).
  // Reschedules itself while any room still has a pending disconnect;
  // goes quiet once nothing's waiting, and gets re-armed by the next
  // webSocketClose.
  async alarm() {
    await this.load();
    const outbound = sweepStale();
    sweepAbandoned();
    await this.persist();
    this.rebuildSockets();
    for (const { to, msg } of outbound) this.sendTo(to, msg);
    if (hasPendingDisconnects() || needsAlarm())
      await this.state.storage.setAlarm(Date.now() + POLL_MS);
  }

  sendTo(playerId, msg) {
    const ws = this.sockets.get(playerId);
    if (ws) ws.send(JSON.stringify(msg));
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname !== '/ws') return new Response('not found', { status: 404 });

    const id = env.LOBBY.idFromName('lobby'); // single shared instance
    const stub = env.LOBBY.get(id);
    return stub.fetch(request);
  }
};
