import crypto from 'node:crypto';
import { config } from '../config.js';
import { getDb } from '../db.js';
import { getCollections, isDuplicateKeyError } from '../schema.js';
import { HttpError } from '../types.js';
import { ensureConversation } from './conversations.js';
import { applyOutboundStatusWebhook } from './outbound.js';
import { emitWorkspaceEvent } from './realtime.js';

const MAX_TIMESTAMP_SKEW_SECONDS = 300;

export interface ParsedPigeonSignature {
  timestampSec: number;
  v1Hex: string;
}

export function parsePigeonSignatureHeader(headerValue: string | string[] | undefined): ParsedPigeonSignature | null {
  const raw = Array.isArray(headerValue) ? headerValue[0] : headerValue;
  if (!raw || typeof raw !== 'string') return null;

  let timestampStr: string | undefined;
  let v1Str: string | undefined;

  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    const val = trimmed.slice(eq + 1).trim();
    if (key === 't') timestampStr = val;
    else if (key === 'v1') v1Str = val;
  }

  if (!timestampStr || !v1Str) return null;
  if (!/^\d+$/.test(timestampStr)) return null;
  if (!/^[0-9a-fA-F]{64}$/.test(v1Str)) return null;

  const timestampSec = Number(timestampStr);
  if (!Number.isSafeInteger(timestampSec)) return null;

  return { timestampSec, v1Hex: v1Str.toLowerCase() };
}

export function verifyPigeonWebhook(
  rawBody: Buffer,
  signatureHeader: string | string[] | undefined,
  nowSec = Math.floor(Date.now() / 1000),
): { valid: boolean; reason?: 'missing_or_malformed' | 'bad_signature' | 'stale_timestamp' } {
  const parsed = parsePigeonSignatureHeader(signatureHeader);
  if (!parsed) {
    return { valid: false, reason: 'missing_or_malformed' };
  }

  const signedPayload = Buffer.concat([Buffer.from(`${parsed.timestampSec}.`, 'utf8'), rawBody]);
  const expected = crypto
    .createHmac('sha256', config.pigeon.webhookSecret)
    .update(signedPayload)
    .digest();
  const actual = Buffer.from(parsed.v1Hex, 'hex');

  if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) {
    return { valid: false, reason: 'bad_signature' };
  }

  if (Math.abs(nowSec - parsed.timestampSec) > MAX_TIMESTAMP_SKEW_SECONDS) {
    return { valid: false, reason: 'stale_timestamp' };
  }

  return { valid: true };
}

export async function processPigeonWebhook(
  rawBody: Buffer,
  signatureHeader: string | string[] | undefined,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const check = verifyPigeonWebhook(rawBody, signatureHeader);
  if (!check.valid) {
    return { status: 401, body: { error: check.reason || 'unauthorized' } };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody.toString('utf8'));
  } catch {
    return { status: 400, body: { error: 'invalid_json' } };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { status: 400, body: { error: 'invalid_payload' } };
  }

  const event = parsed as {
    id?: unknown;
    type?: unknown;
    workspace?: unknown;
    occurred_at?: unknown;
    data?: unknown;
  };

  if (typeof event.id !== 'string' || !event.id || typeof event.type !== 'string' || !event.type) {
    return { status: 400, body: { error: 'missing_event_id_or_type' } };
  }

  if (typeof event.workspace !== 'string' || !config.pigeon.apiKeys[event.workspace]) {
    // Unknown workspace must return 2xx and be ignored
    return { status: 200, body: { ok: true, ignored: 'unknown_workspace' } };
  }

  const db = await getDb();
  const { messages, webhookEvents } = getCollections(db);

  // Fast-path dedup: webhook_events is inserted only after domain persistence succeeds
  const alreadyProcessed = await webhookEvents.findOne({ _id: event.id });
  if (alreadyProcessed) {
    return { status: 200, body: { ok: true, duplicate: true } };
  }

  const workspace = event.workspace;

  if (event.type === 'message.inbound') {
    const data = event.data as Record<string, unknown> | undefined;
    if (
      !data ||
      typeof data !== 'object' ||
      typeof data.message_id !== 'string' ||
      !data.message_id ||
      typeof data.from !== 'string' ||
      !data.from ||
      typeof data.text !== 'string'
    ) {
      return { status: 400, body: { error: 'invalid_inbound_data' } };
    }

    const occurredAt =
      typeof event.occurred_at === 'string' ? new Date(event.occurred_at) : new Date();
    if (Number.isNaN(occurredAt.getTime())) {
      return { status: 400, body: { error: 'invalid_occurred_at' } };
    }

    await ensureConversation({
      workspace,
      contact: data.from,
      occurredAt,
      previewText: data.text,
    });

    let inserted = true;
    try {
      await messages.insertOne({
        workspace,
        contact: data.from,
        kind: 'inbound',
        messageId: data.message_id,
        text: data.text,
        occurredAt,
        createdAt: new Date(),
      });
    } catch (err) {
      if (isDuplicateKeyError(err)) {
        inserted = false;
      } else {
        throw err;
      }
    }

    if (inserted) {
      await emitWorkspaceEvent(
        workspace,
        {
          type: 'message.inbound',
          contact: data.from,
          message_id: data.message_id,
          text: data.text,
          occurred_at: occurredAt.toISOString(),
        },
        `inbound:${data.message_id}`,
      );
    }

    try {
      await webhookEvents.insertOne({
        _id: event.id,
        type: event.type,
        workspace,
        processedAt: new Date(),
      });
    } catch (err) {
      if (!isDuplicateKeyError(err)) throw err;
    }

    return { status: 200, body: { ok: true, duplicate: !inserted } };
  }

  if (event.type === 'message.status') {
    const data = event.data as Record<string, unknown> | undefined;
    if (!data || typeof data !== 'object') {
      return { status: 400, body: { error: 'invalid_status_data' } };
    }

    const clientRef = typeof data.client_ref === 'string' ? data.client_ref : '';
    const status = data.status;
    const providerMessageId = typeof data.message_id === 'string' ? data.message_id : null;

    if (
      clientRef &&
      (status === 'sent' || status === 'delivered' || status === 'failed')
    ) {
      await applyOutboundStatusWebhook({
        workspace,
        clientRef,
        providerMessageId,
        status,
      });
    }

    try {
      await webhookEvents.insertOne({
        _id: event.id,
        type: event.type,
        workspace,
        processedAt: new Date(),
      });
    } catch (err) {
      if (!isDuplicateKeyError(err)) throw err;
    }

    return { status: 200, body: { ok: true } };
  }

  // Unknown event type under a valid signature must answer 2xx
  try {
    await webhookEvents.insertOne({
      _id: event.id,
      type: event.type,
      workspace,
      processedAt: new Date(),
    });
  } catch (err) {
    if (!isDuplicateKeyError(err)) throw err;
  }

  return { status: 200, body: { ok: true, ignored: 'unknown_event_type' } };
}
