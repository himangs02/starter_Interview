import crypto from 'node:crypto';
import type { Redis } from 'ioredis';
import { config } from '../config.js';
import { getDb } from '../db.js';
import { getRedis } from '../redis.js';
import { getCollections, isDuplicateKeyError } from '../schema.js';
import { HttpError, type OutboundMessageDoc, type OutboundStatus } from '../types.js';
import { assertValidWorkspace, ensureConversation } from './conversations.js';
import { emitWorkspaceEvent } from './realtime.js';

const INSTANCE_ID = crypto.randomUUID();
const LEASE_MS = 9_000;
const HTTP_TIMEOUT_MS = 6_500;
const POLL_INTERVAL_MS = 350;
const MAX_CONCURRENT_JOBS = 4;
const OUTBOX_WAKE_CHANNEL = 'outbox:wake';

// Redis token bucket per workspace: capacity 6, refill 3.5/sec (conservatively below Pigeon's 8 burst / 4/sec)
// Returns { allowed (1|0), waitMs, reason ('ok'|'cooloff'|'outage'|'rate') }
const ACQUIRE_SEND_PERMIT_LUA = `
local cooloffKey = KEYS[1]
local outageKey = KEYS[2]
local bucketKey = KEYS[3]
local nowMs = tonumber(ARGV[1])

local cooloff = tonumber(redis.call('GET', cooloffKey) or '0')
if cooloff > nowMs then
  return {0, math.ceil(cooloff - nowMs), 'cooloff'}
end

local outage = tonumber(redis.call('GET', outageKey) or '0')
if outage > nowMs then
  return {0, math.ceil(outage - nowMs), 'outage'}
end

local cap = 6.0
local rate = 3.5
local tokens = tonumber(redis.call('HGET', bucketKey, 'tokens'))
local at = tonumber(redis.call('HGET', bucketKey, 'at'))
if not tokens or not at then
  tokens = cap
  at = nowMs
else
  local elapsed = math.max(0, (nowMs - at) / 1000.0)
  tokens = math.min(cap, tokens + elapsed * rate)
  at = nowMs
end

if tokens < 1.0 then
  local waitMs = math.ceil(((1.0 - tokens) / rate) * 1000.0)
  redis.call('HSET', bucketKey, 'tokens', tostring(tokens), 'at', tostring(at))
  redis.call('EXPIRE', bucketKey, 60)
  return {0, math.max(50, waitMs), 'rate'}
end

tokens = tokens - 1.0
redis.call('HSET', bucketKey, 'tokens', tostring(tokens), 'at', tostring(at))
redis.call('EXPIRE', bucketKey, 60)
return {1, 0, 'ok'}
`;

const SET_MAX_TIMESTAMP_LUA = `
local key = KEYS[1]
local newUntil = tonumber(ARGV[1])
local ttlMs = tonumber(ARGV[2])
local cur = tonumber(redis.call('GET', key) or '0')
if newUntil > cur then
  redis.call('SET', key, tostring(newUntil), 'PX', ttlMs)
  return newUntil
end
return cur
`;

export function normalizeOutboundStatus(status: string): OutboundStatus {
  if (status === 'sent' || status === 'delivered' || status === 'failed') {
    return status;
  }
  return 'queued';
}

export async function queueOutboundReply(params: {
  workspace: string;
  contact: string;
  text: string;
  clientRef: string;
  senderSub?: string | null;
}): Promise<{ created: boolean; message: OutboundMessageDoc }> {
  const { workspace, contact, text, clientRef, senderSub } = params;
  assertValidWorkspace(workspace);
  if (!contact || typeof contact !== 'string') {
    throw new HttpError(400, 'contact is required');
  }
  if (!text || typeof text !== 'string') {
    throw new HttpError(400, 'text is required');
  }
  if (!clientRef || typeof clientRef !== 'string') {
    throw new HttpError(400, 'client_ref is required');
  }

  const now = new Date();
  await ensureConversation({
    workspace,
    contact,
    occurredAt: now,
    previewText: text,
  });

  const db = await getDb();
  const { messages } = getCollections(db);

  const doc: OutboundMessageDoc = {
    workspace,
    contact,
    kind: 'outbound',
    clientRef,
    idempotencyKey: `${workspace}:${clientRef}`,
    providerMessageId: null,
    text,
    senderSub: senderSub ?? null,
    status: 'queued',
    providerAccepted: false,
    attemptCount: 0,
    nextAttemptAt: now,
    lockedBy: null,
    lockedUntil: null,
    lastError: null,
    occurredAt: now,
    createdAt: now,
    updatedAt: now,
  };

  try {
    const res = await messages.insertOne(doc);
    doc._id = res.insertedId;
  } catch (err) {
    if (isDuplicateKeyError(err)) {
      const existing = await messages.findOne({ workspace, kind: 'outbound', clientRef });
      if (existing && existing.kind === 'outbound') {
        return { created: false, message: existing };
      }
    }
    throw err;
  }

  await emitWorkspaceEvent(
    workspace,
    {
      type: 'message.status',
      contact,
      client_ref: clientRef,
      status: 'queued',
    },
    `status:${clientRef}:queued`,
  );

  void wakeOutboxWorker(workspace);
  return { created: true, message: doc };
}

export async function applyOutboundStatusWebhook(params: {
  workspace: string;
  clientRef: string;
  providerMessageId?: string | null;
  status: 'sent' | 'delivered' | 'failed';
}): Promise<{ matched: boolean; updated: boolean }> {
  const { workspace, clientRef, providerMessageId, status } = params;
  const db = await getDb();
  const { messages } = getCollections(db);

  const existing = await messages.findOne({ workspace, kind: 'outbound', clientRef });
  if (!existing || existing.kind !== 'outbound') {
    return { matched: false, updated: false };
  }

  const allowedPrev: OutboundStatus[] = status === 'sent' ? ['queued'] : ['queued', 'sent'];
  const updated = await messages.findOneAndUpdate(
    {
      workspace,
      kind: 'outbound',
      clientRef,
      status: { $in: allowedPrev },
    },
    {
      $set: {
        status,
        providerAccepted: true,
        ...(providerMessageId ? { providerMessageId } : {}),
        lockedBy: null,
        lockedUntil: null,
        updatedAt: new Date(),
      },
    },
    { returnDocument: 'after' },
  );

  if (!updated || updated.kind !== 'outbound') {
    return { matched: true, updated: false };
  }

  await emitWorkspaceEvent(
    workspace,
    {
      type: 'message.status',
      contact: updated.contact,
      client_ref: clientRef,
      status,
    },
    `status:${clientRef}:${status}`,
  );

  return { matched: true, updated: true };
}

async function acquireSendPermit(workspace: string): Promise<{
  allowed: boolean;
  waitMs: number;
  reason: string;
}> {
  const redis = getRedis();
  const nowMs = Date.now();
  const res = (await redis.eval(
    ACQUIRE_SEND_PERMIT_LUA,
    3,
    `pigeon:cooloff:${workspace}`,
    `pigeon:outage:${workspace}`,
    `pigeon:rate:${workspace}`,
    String(nowMs),
  )) as [number, number, string];

  return {
    allowed: Number(res[0]) === 1,
    waitMs: Number(res[1]) || 0,
    reason: String(res[2] || 'rate'),
  };
}

async function recordCoolOff(workspace: string, retryAfterSeconds: number): Promise<number> {
  const redis = getRedis();
  const delayMs = Math.max(1000, Math.ceil(retryAfterSeconds * 1000)) + 250;
  const untilMs = Date.now() + delayMs;
  const effectiveUntil = await redis.eval(
    SET_MAX_TIMESTAMP_LUA,
    1,
    `pigeon:cooloff:${workspace}`,
    String(untilMs),
    String(delayMs + 1000),
  );
  return Number(effectiveUntil);
}

async function recordOutage503(workspace: string): Promise<number> {
  const redis = getRedis();
  const streakKey = `pigeon:outage_streak:${workspace}`;
  const streak = await redis.incr(streakKey);
  await redis.expire(streakKey, 20);

  const delayMs =
    streak <= 1 ? 300 : streak === 2 ? 800 : streak === 3 ? 1400 : 2000;
  const untilMs = Date.now() + delayMs;
  const effectiveUntil = await redis.eval(
    SET_MAX_TIMESTAMP_LUA,
    1,
    `pigeon:outage:${workspace}`,
    String(untilMs),
    String(delayMs + 1000),
  );
  return Number(effectiveUntil);
}

async function clearOutageStreak(workspace: string): Promise<void> {
  const redis = getRedis();
  await redis.del(`pigeon:outage_streak:${workspace}`, `pigeon:outage:${workspace}`);
}

async function claimNextJob(): Promise<OutboundMessageDoc | null> {
  const db = await getDb();
  const { messages } = getCollections(db);
  const now = new Date();
  const lockUntil = new Date(now.getTime() + LEASE_MS);

  const doc = await messages.findOneAndUpdate(
    {
      kind: 'outbound',
      status: 'queued',
      providerAccepted: false,
      nextAttemptAt: { $lte: now },
      $or: [{ lockedUntil: null }, { lockedUntil: { $lt: now } }],
    },
    {
      $set: {
        lockedBy: INSTANCE_ID,
        lockedUntil: lockUntil,
        updatedAt: now,
      },
    },
    {
      sort: { nextAttemptAt: 1, createdAt: 1 },
      returnDocument: 'after',
    },
  );

  return doc && doc.kind === 'outbound' ? doc : null;
}

async function releaseJobForRetry(params: {
  jobId: OutboundMessageDoc['_id'];
  nextAttemptAt: Date;
  incrementAttempt: boolean;
  lastError?: string | null;
}): Promise<void> {
  const db = await getDb();
  const { messages } = getCollections(db);
  const update: Record<string, unknown> = {
    $set: {
      lockedBy: null,
      lockedUntil: null,
      nextAttemptAt: params.nextAttemptAt,
      updatedAt: new Date(),
      ...(params.lastError !== undefined ? { lastError: params.lastError } : {}),
    },
  };
  if (params.incrementAttempt) {
    update.$inc = { attemptCount: 1 };
  }
  await messages.updateOne(
    { _id: params.jobId, lockedBy: INSTANCE_ID },
    update,
  );
}

async function deferWorkspaceQueuedJobs(workspace: string, nextAttemptAt: Date): Promise<void> {
  const db = await getDb();
  const { messages } = getCollections(db);
  await messages.updateMany(
    {
      kind: 'outbound',
      workspace,
      status: 'queued',
      providerAccepted: false,
      lockedBy: null,
      nextAttemptAt: { $lt: nextAttemptAt },
    },
    {
      $set: { nextAttemptAt, updatedAt: new Date() },
    },
  );
}

async function processJob(job: OutboundMessageDoc): Promise<void> {
  const db = await getDb();
  const { messages } = getCollections(db);
  const apiKey = config.pigeon.apiKeys[job.workspace];

  if (!apiKey) {
    await messages.updateOne(
      { _id: job._id },
      {
        $set: {
          status: 'failed',
          lockedBy: null,
          lockedUntil: null,
          lastError: `Missing API key for workspace ${job.workspace}`,
          updatedAt: new Date(),
        },
      },
    );
    return;
  }

  const permit = await acquireSendPermit(job.workspace);
  if (!permit.allowed) {
    const nextAt = new Date(Date.now() + Math.max(50, permit.waitMs));
    await releaseJobForRetry({
      jobId: job._id,
      nextAttemptAt: nextAt,
      incrementAttempt: false,
    });
    if (permit.reason === 'cooloff' || permit.reason === 'outage') {
      await deferWorkspaceQueuedJobs(job.workspace, nextAt);
    }
    scheduleDrain(Math.min(500, permit.waitMs + 25));
    return;
  }

  try {
    const res = await fetch(`${config.pigeon.url}/v1/messages`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${apiKey}`,
        'content-type': 'application/json',
        'idempotency-key': job.idempotencyKey,
      },
      body: JSON.stringify({
        to: job.contact,
        text: job.text,
        client_ref: job.clientRef,
      }),
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });

    if (res.status === 200) {
      const data = (await res.json().catch(() => ({}))) as { id?: string };
      await clearOutageStreak(job.workspace);
      await messages.updateOne(
        { _id: job._id },
        {
          $set: {
            providerAccepted: true,
            ...(data.id ? { providerMessageId: data.id } : {}),
            lockedBy: null,
            lockedUntil: null,
            lastError: null,
            updatedAt: new Date(),
          },
        },
      );
      return;
    }

    if (res.status === 429) {
      const retryAfterSec = Number(res.headers.get('retry-after')) || 2;
      const untilMs = await recordCoolOff(job.workspace, retryAfterSec);
      const nextAt = new Date(untilMs);
      await releaseJobForRetry({
        jobId: job._id,
        nextAttemptAt: nextAt,
        incrementAttempt: true,
        lastError: '429 rate limited',
      });
      await deferWorkspaceQueuedJobs(job.workspace, nextAt);
      scheduleDrain(Math.max(100, untilMs - Date.now() + 25));
      return;
    }

    if (res.status >= 500) {
      const untilMs = await recordOutage503(job.workspace);
      const nextAt = new Date(untilMs);
      await releaseJobForRetry({
        jobId: job._id,
        nextAttemptAt: nextAt,
        incrementAttempt: true,
        lastError: `HTTP ${res.status}`,
      });
      await deferWorkspaceQueuedJobs(job.workspace, nextAt);
      scheduleDrain(Math.max(100, untilMs - Date.now() + 25));
      return;
    }

    // Non-retryable 4xx (except 429)
    const errText = await res.text().catch(() => '');
    await messages.updateOne(
      { _id: job._id },
      {
        $set: {
          status: 'failed',
          lockedBy: null,
          lockedUntil: null,
          lastError: `HTTP ${res.status}: ${errText.slice(0, 200)}`,
          updatedAt: new Date(),
        },
      },
    );
    await emitWorkspaceEvent(
      job.workspace,
      {
        type: 'message.status',
        contact: job.contact,
        client_ref: job.clientRef,
        status: 'failed',
      },
      `status:${job.clientRef}:failed`,
    );
  } catch (err) {
    // Handles 12s slow-acceptance timeout or transient network failures.
    // First check if a status webhook already marked this message sent/delivered/failed.
    const latest = await messages.findOne({ _id: job._id });
    if (latest && latest.kind === 'outbound' && latest.status !== 'queued') {
      await messages.updateOne(
        { _id: job._id },
        {
          $set: {
            providerAccepted: true,
            lockedBy: null,
            lockedUntil: null,
            updatedAt: new Date(),
          },
        },
      );
      return;
    }

    const backoffMs = Math.min(2000, 400 * Math.pow(1.5, Math.min(job.attemptCount, 4)));
    await releaseJobForRetry({
      jobId: job._id,
      nextAttemptAt: new Date(Date.now() + backoffMs),
      incrementAttempt: true,
      lastError: err instanceof Error ? err.message : String(err),
    });
    scheduleDrain(backoffMs + 25);
  }
}

let running = false;
let draining = false;
let pollTimer: NodeJS.Timeout | undefined;
let wakeSub: Redis | undefined;
const activeJobs = new Set<Promise<void>>();

function scheduleDrain(delayMs = 0): void {
  if (!running) return;
  if (pollTimer) clearTimeout(pollTimer);
  pollTimer = setTimeout(() => {
    void drainLoop();
  }, delayMs);
}

async function drainLoop(): Promise<void> {
  if (!running || draining) return;
  draining = true;
  try {
    while (running && activeJobs.size < MAX_CONCURRENT_JOBS) {
      const job = await claimNextJob();
      if (!job) break;
      const p = processJob(job)
        .catch((err) => {
          console.error('[outbox] job error:', err);
        })
        .finally(() => {
          activeJobs.delete(p);
          if (running) scheduleDrain(10);
        });
      activeJobs.add(p);
    }
  } catch (err) {
    console.error('[outbox] drain error:', err);
  } finally {
    draining = false;
    if (running) {
      scheduleDrain(POLL_INTERVAL_MS);
    }
  }
}

export async function wakeOutboxWorker(workspace: string): Promise<void> {
  scheduleDrain(0);
  try {
    await getRedis().publish(OUTBOX_WAKE_CHANNEL, workspace);
  } catch {
    // Poll fallback handles recovery if publish fails
  }
}

export async function startOutboxWorker(): Promise<void> {
  if (running) return;
  running = true;

  wakeSub = getRedis().duplicate();
  wakeSub.on('message', () => {
    scheduleDrain(0);
  });
  await wakeSub.subscribe(OUTBOX_WAKE_CHANNEL);

  scheduleDrain(0);
}

export async function stopOutboxWorker(): Promise<void> {
  running = false;
  if (pollTimer) {
    clearTimeout(pollTimer);
    pollTimer = undefined;
  }
  if (wakeSub) {
    await wakeSub.quit().catch(() => {});
    wakeSub = undefined;
  }
  await Promise.allSettled(Array.from(activeJobs));
}
