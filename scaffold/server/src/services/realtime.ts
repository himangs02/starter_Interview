import { getRedis } from '../redis.js';

const EMIT_WS_EVENT_LUA = `
local seq = redis.call('INCR', KEYS[1])
local payload = ARGV[1]
local frame = '{"seq":' .. seq .. ',' .. string.sub(payload, 2)
redis.call('ZADD', KEYS[2], seq, frame)
redis.call('PUBLISH', KEYS[3], frame)
return seq
`;

export function wsSeqKey(workspace: string): string {
  return `ws:seq:${workspace}`;
}

export function wsEventsKey(workspace: string): string {
  return `ws:events:${workspace}`;
}

export function wsPubChannel(workspace: string): string {
  return `ws:pub:${workspace}`;
}

/**
 * Atomically assigns a monotonic per-workspace sequence number, persists the frame
 * to the Redis replay ZSET, and publishes to Redis Pub/Sub.
 * Optional dedupKey prevents emitting duplicate frames if a webhook retries after a crash.
 */
export async function emitWorkspaceEvent(
  workspace: string,
  payload: Record<string, unknown>,
  dedupKey?: string,
): Promise<number | null> {
  const redis = getRedis();

  if (dedupKey) {
    const ok = await redis.set(`ws:dedup:${workspace}:${dedupKey}`, '1', 'EX', 3600, 'NX');
    if (ok !== 'OK') return null;
  }

  const json = JSON.stringify(payload);
  const seq = await redis.eval(
    EMIT_WS_EVENT_LUA,
    3,
    wsSeqKey(workspace),
    wsEventsKey(workspace),
    wsPubChannel(workspace),
    json,
  );
  return Number(seq);
}

/**
 * Clears application state keys in Redis (realtime sequences, replay buffers, rate/cooloff state)
 * while preserving auth:* session and PKCE keys.
 */
export async function resetAppRedisState(): Promise<void> {
  const redis = getRedis();
  const prefixes = ['ws:*', 'pigeon:*'];
  for (const pattern of prefixes) {
    let cursor = '0';
    do {
      const [nextCursor, keys] = await redis.scan(cursor, 'MATCH', pattern, 'COUNT', 500);
      cursor = nextCursor;
      if (keys.length > 0) {
        await redis.del(...keys);
      }
    } while (cursor !== '0');
  }
}
