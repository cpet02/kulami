import { handle, disconnect } from './rooms.js';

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

    const playerId = crypto.randomUUID();
    server.serializeAttachment(playerId);
    this.sockets.set(playerId, server);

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
    this.rebuildSockets();
    const playerId = ws.deserializeAttachment();
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    const outbound = handle(playerId, msg);
    for (const { to, msg: m } of outbound) this.sendTo(to, m);
  }

  async webSocketClose(ws) {
    this.rebuildSockets();
    const playerId = ws.deserializeAttachment();
    this.sockets.delete(playerId);
    for (const { to, msg } of disconnect(playerId)) this.sendTo(to, msg);
  }

  async webSocketError(ws) {
    await this.webSocketClose(ws);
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
