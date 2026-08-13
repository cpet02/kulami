import { handle, markDisconnected, sweepStale, hasPendingDisconnects } from './rooms.js';

const POLL_MS = 30 * 1000; // how often the alarm re-checks while someone's disconnected

export class Lobby {
  constructor(state) {
    this.state = state;
    this.sockets = new Map(); // playerId -> WebSocket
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

    const outbound = handle(playerId, msg);
    for (const { to, msg: m } of outbound) this.sendTo(to, m);
  }

  // A closed socket is just that — a closed connection, not a departure.
  // The room (and this player's seat in it) is a persistent entity that
  // outlives any single connection; only an explicit 'leave' message (or
  // the timeout below) vacates a seat. Here we mark the seat disconnected
  // and arm the alarm so it eventually gets swept if nobody reconnects.
  async webSocketClose(ws) {
    this.rebuildSockets();
    const playerId = ws.deserializeAttachment();
    this.sockets.delete(playerId);
    markDisconnected(playerId);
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
    const outbound = sweepStale();
    this.rebuildSockets();
    for (const { to, msg } of outbound) this.sendTo(to, msg);
    if (hasPendingDisconnects()) await this.state.storage.setAlarm(Date.now() + POLL_MS);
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
