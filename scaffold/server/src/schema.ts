import type { Collection, Db } from 'mongodb';
import type { ConversationDoc, MessageDoc, WebhookEventDoc } from './types.js';

export function getCollections(db: Db): {
  conversations: Collection<ConversationDoc>;
  messages: Collection<MessageDoc>;
  webhookEvents: Collection<WebhookEventDoc>;
} {
  return {
    conversations: db.collection<ConversationDoc>('conversations'),
    messages: db.collection<MessageDoc>('messages'),
    webhookEvents: db.collection<WebhookEventDoc>('webhook_events'),
  };
}

export async function ensureIndexes(db: Db): Promise<void> {
  const { conversations, messages } = getCollections(db);

  await Promise.all([
    conversations.createIndexes([
      {
        key: { workspace: 1, contact: 1 },
        name: 'uniq_workspace_contact',
        unique: true,
      },
      {
        key: { workspace: 1, lastMessageAt: -1, _id: -1 },
        name: 'idx_workspace_activity',
      },
    ]),
    messages.createIndexes([
      {
        key: { workspace: 1, messageId: 1 },
        name: 'uniq_inbound_workspace_message_id',
        unique: true,
        partialFilterExpression: { kind: 'inbound', messageId: { $type: 'string' } },
      },
      {
        key: { workspace: 1, clientRef: 1 },
        name: 'uniq_outbound_workspace_client_ref',
        unique: true,
        partialFilterExpression: { kind: 'outbound', clientRef: { $type: 'string' } },
      },
      {
        key: { workspace: 1, contact: 1, occurredAt: 1, messageId: 1, _id: 1 },
        name: 'idx_thread_order',
      },
      {
        key: { kind: 1, status: 1, providerAccepted: 1, nextAttemptAt: 1, lockedUntil: 1 },
        name: 'idx_outbox_poll',
      },
    ]),
  ]);
}

export function isDuplicateKeyError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as { code?: number }).code;
  return code === 11000;
}
