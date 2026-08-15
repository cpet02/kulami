// Static files + WebSocket transport. Run: node server.js
import http from 'http';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { WebSocketServer } from 'ws';
import * as Rooms from './rooms.js';
import { fileURLToPath } from 'url';
import { dirname } from 'path';

const __dirname = dirname(fileURLToPath(import.meta.url));

const PORT = process.env.PORT || 3000;
const TYPES = {
  '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css',
  '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml',
  '.webmanifest': 'application/manifest+json',
};
const ROOTS = [path.join(__dirname, 'client'), __dirname];

const server = http.createServer((req, res) => {
  let rel = decodeURIComponent(req.url.split('?')[0]);
  if (rel === '/') rel = '/index.html';
  rel = rel.replace(/^\/+/, '');

  for (const root of ROOTS) {
    const file = path.join(root, rel);
    if (!file.startsWith(root)) continue;
    if (fs.existsSync(file) && fs.statSync(file).isFile()) {
      res.writeHead(200, {
        'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream',
        'Cache-Control': 'no-cache',
      });
      return fs.createReadStream(file).pipe(res);
    }
  }
  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('404');
});

const wss = new WebSocketServer({ server });
const sockets = new Map(); // playerId -> ws
let nextId = 1;

function deliver(outbox) {
  for (const { to, msg } of outbox) {
    const ws = sockets.get(to);
    if (ws && ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
  }
}

wss.on('connection', ws => {
  const id = nextId++;
  sockets.set(id, ws);

  ws.on('message', raw => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    try {
      deliver(Rooms.handle(id, msg));
    } catch (e) {
      ws.send(JSON.stringify({ type: 'error', message: e.message }));
    }
  });

  ws.on('close', () => {
    deliver(Rooms.markDisconnected(id));
    sockets.delete(id);
  });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`\n  Kulami running:\n`);
  console.log(`    this device:  http://localhost:${PORT}`);
  for (const list of Object.values(os.networkInterfaces()))
    for (const i of list)
      if (i.family === 'IPv4' && !i.internal)
        console.log(`    your phone:   http://${i.address}:${PORT}`);
  console.log('');
});
