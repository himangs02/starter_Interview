import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import type { Redis } from 'ioredis';
import { WebSocket, WebSocketServer } from 'ws';
import { getRedis } from '../redis.js';
import { getSessionFromCookieHeader, userHasWorkspace } from '../services/auth.js';
import { wsEventsKey } from '../services/realtime.js';

const WS_PUB_PREFIX = 'ws:pub:';

interface BufferedFrame {
  seq: number;
  raw: string;
}

interface WsClient {
  ws: WebSocket;
  workspace: string;
  ready: boolean;
  lastSentSeq: number;
  buffer: BufferedFrame[];
}

const rooms = new Map<string, Set<WsClient>>();
let pubSubClient: Redis | undefined;
let wss: WebSocketServer | undefined;
let heartbeatTimer: NodeJS.Timeout | undefined;

function addClientToRoom(workspace: string, client: WsClient): void {
  let set = rooms.get(workspace);
  if (!set) {
    set = new Set();
    rooms.set(workspace, set);
  }
  set.add(client);
}

function removeClientFromRoom(workspace: string, client: WsClient): void {
  const set = rooms.get(workspace);
  if (!set) return;
  set.delete(client);
  if (set.size === 0) {
    rooms.delete(workspace);
  }
}

function rejectUpgrade(socket: Duplex, statusCode: number, reason: string): void {
  try {
    socket.write(
      `HTTP/1.1 ${statusCode} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
    );
  } catch {
    // ignore write error on closing socket
  }
  socket.destroy();
}

function broadcastPubSubFrame(workspace: string, rawFrame: string): void {
  const clients = rooms.get(workspace);
  if (!clients || clients.size === 0) return;

  let seq: number;
  try {
    const parsed = JSON.parse(rawFrame) as { seq?: unknown };
    if (typeof parsed.seq !== 'number') return;
    seq = parsed.seq;
  } catch {
    return;
  }

  for (const client of clients) {
    if (client.ws.readyState !== WebSocket.OPEN) continue;
    if (!client.ready) {
      client.buffer.push({ seq, raw: rawFrame });
      continue;
    }
    if (seq > client.lastSentSeq) {
      client.lastSentSeq = seq;
      client.ws.send(rawFrame);
    }
  }
}

async function onSocketConnected(
  ws: WebSocket,
  workspace: string,
  afterSeq: number | null,
): Promise<void> {
  const client: WsClient = {
    ws,
    workspace,
    ready: afterSeq === null,
    lastSentSeq: afterSeq ?? -1,
    buffer: [],
  };

  // Register before async replay query so concurrent live frames go into client.buffer.
  addClientToRoom(workspace, client);
  ws.on('close', () => removeClientFromRoom(workspace, client));
  ws.on('error', () => removeClientFromRoom(workspace, client));

  if (afterSeq === null) {
    return;
  }

  try {
    const missedRaw = await getRedis().zrangebyscore(
      wsEventsKey(workspace),
      `(${afterSeq}`,
      '+inf',
    );
    if (ws.readyState !== WebSocket.OPEN) {
      removeClientFromRoom(workspace, client);
      return;
    }

    for (const raw of missedRaw) {
      let seq: number | undefined;
      try {
        const parsed = JSON.parse(raw) as { seq?: unknown };
        if (typeof parsed.seq === 'number') seq = parsed.seq;
      } catch {
        continue;
      }
      if (seq !== undefined && seq > client.lastSentSeq) {
        client.lastSentSeq = seq;
        ws.send(raw);
      }
    }

    client.buffer.sort((a, b) => a.seq - b.seq);
    for (const item of client.buffer) {
      if (item.seq > client.lastSentSeq && ws.readyState === WebSocket.OPEN) {
        client.lastSentSeq = item.seq;
        ws.send(item.raw);
      }
    }
    client.buffer = [];
    client.ready = true;
  } catch (err) {
    console.error('[ws] replay error:', err);
    removeClientFromRoom(workspace, client);
    try {
      ws.close(1011, 'replay_failed');
    } catch {
      ws.terminate();
    }
  }
}

async function handleUpgrade(
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
): Promise<void> {
  if (!wss) {
    rejectUpgrade(socket, 503, 'Service Unavailable');
    return;
  }

  let url: URL;
  try {
    url = new URL(req.url ?? '/', 'http://localhost');
  } catch {
    rejectUpgrade(socket, 400, 'Bad Request');
    return;
  }

  if (url.pathname !== '/ws') {
    rejectUpgrade(socket, 404, 'Not Found');
    return;
  }

  const found = await getSessionFromCookieHeader(req.headers.cookie);
  if (!found) {
    rejectUpgrade(socket, 401, 'Unauthorized');
    return;
  }

  const workspace = url.searchParams.get('workspace') ?? '';
  if (!workspace || !userHasWorkspace(found.session, workspace)) {
    rejectUpgrade(socket, 403, 'Forbidden');
    return;
  }

  const afterRaw = url.searchParams.get('after');
  let afterSeq: number | null = null;
  if (afterRaw !== null && afterRaw !== '') {
    const parsed = Number(afterRaw);
    if (!Number.isInteger(parsed) || parsed < 0) {
      rejectUpgrade(socket, 400, 'Bad Request');
      return;
    }
    afterSeq = parsed;
  }

  wss.handleUpgrade(req, socket, head, (ws) => {
    void onSocketConnected(ws, workspace, afterSeq);
  });
}

export async function startWebSocketGateway(server: Server): Promise<void> {
  if (wss) return;
  wss = new WebSocketServer({ noServer: true });

  pubSubClient = getRedis().duplicate();
  pubSubClient.on('pmessage', (_pattern, channel, message) => {
    if (!channel.startsWith(WS_PUB_PREFIX)) return;
    const workspace = channel.slice(WS_PUB_PREFIX.length);
    broadcastPubSubFrame(workspace, message);
  });
  await pubSubClient.psubscribe(`${WS_PUB_PREFIX}*`);

  server.on('upgrade', (req, socket, head) => {
    void handleUpgrade(req, socket, head).catch((err) => {
      console.error('[ws] upgrade error:', err);
      rejectUpgrade(socket, 500, 'Internal Server Error');
    });
  });

  heartbeatTimer = setInterval(() => {
    if (!wss) return;
    for (const client of wss.clients) {
      if (client.readyState === WebSocket.OPEN) {
        client.ping();
      }
    }
  }, 30_000);
  heartbeatTimer.unref();
}

export async function stopWebSocketGateway(): Promise<void> {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = undefined;
  }
  if (pubSubClient) {
    await pubSubClient.quit().catch(() => {});
    pubSubClient = undefined;
  }
  if (wss) {
    for (const client of wss.clients) {
      try {
        client.close(1001, 'shutdown');
      } catch {
        client.terminate();
      }
    }
    await new Promise<void>((resolve) => wss!.close(() => resolve()));
    wss = undefined;
  }
  rooms.clear();
}
