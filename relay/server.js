'use strict';
/**
 * PhonePilot relay (v1).
 *
 * Pairs exactly one agent (controlled phone) with one controller (main phone)
 * per 6-digit room code. Forwards JSON control messages and binary JPEG frames
 * between the two peers. Stores nothing, logs no message content and no codes.
 *
 * See PROTOCOL.md in the repo root for the message format.
 */
const http = require('http');
const { WebSocketServer } = require('ws');

const PORT = Number(process.env.PORT || 3000);
const PING_MS = 30_000;

// code -> { agent: WebSocket|null, controller: WebSocket|null }
const rooms = new Map();

function roomStats() {
  let peers = 0;
  for (const room of rooms.values()) {
    if (room.agent) peers += 1;
    if (room.controller) peers += 1;
  }
  return { rooms: rooms.size, peers };
}

function send(ws, obj) {
  if (ws && ws.readyState === 1) {
    ws.send(JSON.stringify(obj));
  }
}

function peerOf(ws) {
  const room = rooms.get(ws._ppCode);
  if (!room) return null;
  return ws._ppRole === 'agent' ? room.controller : room.agent;
}

function cleanup(ws) {
  const code = ws._ppCode;
  if (!code) return;
  const room = rooms.get(code);
  if (!room) return;
  if (room.agent === ws) room.agent = null;
  if (room.controller === ws) room.controller = null;
  const peer = ws._ppRole === 'agent' ? room.controller : room.agent;
  if (peer) send(peer, { type: 'peer_left' });
  if (!room.agent && !room.controller) rooms.delete(code);
}

const server = http.createServer((req, res) => {
  if (req.method === 'GET' && req.url.split('?')[0] === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, ...roomStats() }));
    return;
  }
  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ ok: false, error: 'not_found' }));
});

const wss = new WebSocketServer({ noServer: true });

server.on('upgrade', (req, socket, head) => {
  // Accept WebSocket upgrades on any path; the room is chosen by the hello message.
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
});

wss.on('connection', (ws) => {
  ws._ppJoined = false;
  ws._ppAlive = true;

  ws.on('pong', () => {
    ws._ppAlive = true;
  });

  ws.on('message', (data, isBinary) => {
    if (isBinary) {
      // Binary frames: agent -> controller only. Anything else is dropped.
      if (!ws._ppJoined || ws._ppRole !== 'agent') return;
      const peer = peerOf(ws);
      if (peer && peer.readyState === 1) peer.send(data, { binary: true });
      return;
    }

    let msg;
    try {
      msg = JSON.parse(data.toString('utf8'));
    } catch {
      send(ws, { type: 'error', message: 'invalid_json' });
      return;
    }
    if (!msg || typeof msg !== 'object') {
      send(ws, { type: 'error', message: 'invalid_message' });
      return;
    }

    if (!ws._ppJoined) {
      if (msg.type !== 'hello') {
        send(ws, { type: 'error', message: 'hello_required' });
        ws.close(1008, 'hello_required');
        return;
      }
      const code = String(msg.code || '');
      const role = msg.role;
      if (!/^\d{6}$/.test(code) || (role !== 'agent' && role !== 'controller')) {
        send(ws, { type: 'error', message: 'invalid_hello' });
        ws.close(1008, 'invalid_hello');
        return;
      }
      let room = rooms.get(code);
      if (!room) {
        room = { agent: null, controller: null };
        rooms.set(code, room);
      }
      if (room[role]) {
        send(ws, { type: 'error', message: 'slot_taken' });
        ws.close(1008, 'slot_taken');
        return;
      }
      room[role] = ws;
      ws._ppCode = code;
      ws._ppRole = role;
      ws._ppJoined = true;
      const peer = peerOf(ws);
      send(ws, { type: 'joined', role, peer: Boolean(peer) });
      if (peer) send(peer, { type: 'peer_joined', role });
      return;
    }

    // Joined: forward JSON to the peer, untouched except for the envelope.
    // The relay never inspects control payloads beyond routing.
    const peer = peerOf(ws);
    if (peer && peer.readyState === 1) {
      peer.send(JSON.stringify(msg));
    }
  });

  ws.on('close', () => cleanup(ws));
  ws.on('error', () => cleanup(ws));
});

// Heartbeat: drop connections that miss a pong.
setInterval(() => {
  for (const ws of wss.clients) {
    if (ws._ppAlive === false) {
      ws.terminate();
      continue;
    }
    ws._ppAlive = false;
    try {
      ws.ping();
    } catch {
      /* terminating on next tick */
    }
  }
}, PING_MS);

server.listen(PORT, () => {
  console.log(`phonepilot-relay listening on port ${PORT}`);
});
