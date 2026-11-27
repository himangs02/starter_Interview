import { config } from '../config.js';
import { getDb } from '../db.js';
import { getCollections, isDuplicateKeyError } from '../schema.js';
import { HttpError, type ConversationDoc, type ConversationStatus } from '../types.js';
import { emitWorkspaceEvent } from './realtime.js';

export function assertValidWorkspace(workspace: string): void {
  if (!workspace || typeof workspace !== 'string' || !config.pigeon.apiKeys[workspace]) {
    throw new HttpError(400, `Unknown workspace: ${String(workspace)}`, 'unknown_workspace');
  }
}

export async function ensureConversation(params: {
  workspace: string;
  contact: string;
  occurredAt: Date | null;
  previewText?: string | null;
}): Promise<ConversationDoc> {
  const { workspace, contact, occurredAt, previewText } = params;
  const db = await getDb();
  const { conversations } = getCollections(db);
  const now = new Date();

  let doc: ConversationDoc | null = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const update: Record<string, unknown> = {
        $setOnInsert: {
          workspace,
          contact,
          assignee: null,
          status: 'open' as ConversationStatus,
          lastMessagePreview: previewText ?? null,
          createdAt: now,
        },
        $set: { updatedAt: now },
      };
      if (occurredAt) {
        update.$max = { lastMessageAt: occurredAt };
      } else {
        (update.$setOnInsert as Record<string, unknown>).lastMessageAt = null;
      }

      doc = await conversations.findOneAndUpdate(
        { workspace, contact },
        update,
        { upsert: true, returnDocument: 'after' },
      );
      break;
    } catch (err) {
      if (isDuplicateKeyError(err) && attempt === 0) continue;
      throw err;
    }
  }

  if (!doc) {
    throw new Error('Failed to upsert conversation');
  }

  // Keep preview pointing at the latest chronological message even under out-of-order arrivals.
  if (previewText && occurredAt) {
    await conversations.updateOne(
      {
        workspace,
        contact,
        $or: [{ lastMessageAt: null }, { lastMessageAt: { $lte: occurredAt } }],
      },
      {
        $set: {
          lastMessagePreview: previewText,
          lastMessageAt: occurredAt,
          updatedAt: new Date(),
        },
      },
    );
  }

  return doc;
}

export type ClaimResult =
  | { outcome: 'claimed'; conversation: ConversationDoc }
  | { outcome: 'already_owner'; conversation: ConversationDoc }
  | { outcome: 'conflict'; assignee: string; conversation: ConversationDoc };

/**
 * Atomically claims a conversation for an agent.
 * Uses MongoDB single-document atomic findOneAndUpdate + unique (workspace, contact) index
 * so concurrent races across any number of server instances have exactly one winner.
 */
export async function claimConversation(params: {
  workspace: string;
  contact: string;
  agent: string;
}): Promise<ClaimResult> {
  const { workspace, contact, agent } = params;
  assertValidWorkspace(workspace);
  if (!contact || typeof contact !== 'string') {
    throw new HttpError(400, 'contact is required');
  }
  if (!agent || typeof agent !== 'string') {
    throw new HttpError(400, 'agent is required');
  }

  const db = await getDb();
  const { conversations } = getCollections(db);

  for (let attempt = 0; attempt < 3; attempt++) {
    const now = new Date();
    try {
      const claimed = await conversations.findOneAndUpdate(
        { workspace, contact, assignee: null },
        {
          $set: { assignee: agent, updatedAt: now },
          $setOnInsert: {
            workspace,
            contact,
            status: 'open' as ConversationStatus,
            lastMessageAt: null,
            lastMessagePreview: null,
            createdAt: now,
          },
        },
        { upsert: true, returnDocument: 'after' },
      );

      if (claimed) {
        await emitWorkspaceEvent(workspace, {
          type: 'conversation.assigned',
          contact,
          assignee: agent,
        });
        return { outcome: 'claimed', conversation: claimed };
      }
    } catch (err) {
      if (!isDuplicateKeyError(err)) throw err;
    }

    const existing = await conversations.findOne({ workspace, contact });
    if (!existing || existing.assignee === null) {
      continue;
    }
    if (existing.assignee === agent) {
      return { outcome: 'already_owner', conversation: existing };
    }
    return { outcome: 'conflict', assignee: existing.assignee, conversation: existing };
  }

  const fallback = await conversations.findOne({ workspace, contact });
  if (fallback && fallback.assignee === agent) {
    return { outcome: 'already_owner', conversation: fallback };
  }
  if (fallback && fallback.assignee) {
    return { outcome: 'conflict', assignee: fallback.assignee, conversation: fallback };
  }
  throw new Error('Could not resolve conversation claim race');
}

interface ConversationCursor {
  lastMessageAt: string | null;
  id: string;
}

export async function listConversations(params: {
  workspace: string;
  status?: ConversationStatus;
  limit?: number;
  cursor?: string;
}): Promise<{ conversations: ConversationDoc[]; nextCursor: string | null }> {
  const { ObjectId } = await import('mongodb');
  const db = await getDb();
  const { conversations } = getCollections(db);

  const limit = Math.min(Math.max(params.limit ?? 25, 1), 100);
  const filter: Record<string, unknown> = { workspace: params.workspace };
  if (params.status === 'open' || params.status === 'closed') {
    filter.status = params.status;
  }

  if (params.cursor) {
    let parsed: ConversationCursor | null = null;
    try {
      parsed = JSON.parse(
        Buffer.from(params.cursor, 'base64url').toString('utf8'),
      ) as ConversationCursor;
    } catch {
      throw new HttpError(400, 'Invalid pagination cursor', 'invalid_cursor');
    }
    if (!parsed || typeof parsed.id !== 'string' || !ObjectId.isValid(parsed.id)) {
      throw new HttpError(400, 'Invalid pagination cursor', 'invalid_cursor');
    }
    const cursorId = new ObjectId(parsed.id);
    if (parsed.lastMessageAt === null) {
      filter.lastMessageAt = null;
      filter._id = { $lt: cursorId };
    } else {
      const cursorDate = new Date(parsed.lastMessageAt);
      if (Number.isNaN(cursorDate.getTime())) {
        throw new HttpError(400, 'Invalid pagination cursor', 'invalid_cursor');
      }
      filter.$or = [
        { lastMessageAt: { $lt: cursorDate } },
        { lastMessageAt: cursorDate, _id: { $lt: cursorId } },
        { lastMessageAt: null },
      ];
    }
  }

  const rows = await conversations
    .find(filter)
    .sort({ lastMessageAt: -1, _id: -1 })
    .limit(limit + 1)
    .toArray();

  let nextCursor: string | null = null;
  if (rows.length > limit) {
    rows.pop();
    const tail = rows[rows.length - 1];
    if (tail && tail._id) {
      const payload: ConversationCursor = {
        lastMessageAt: tail.lastMessageAt ? tail.lastMessageAt.toISOString() : null,
        id: String(tail._id),
      };
      nextCursor = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    }
  }

  return { conversations: rows, nextCursor };
}

export async function getConversationWithMessages(params: {
  workspace: string;
  contact: string;
}) {
  const db = await getDb();
  const { conversations, messages } = getCollections(db);
  const conversation = await conversations.findOne({
    workspace: params.workspace,
    contact: params.contact,
  });
  if (!conversation) return null;

  const thread = await messages
    .find({ workspace: params.workspace, contact: params.contact })
    .sort({ occurredAt: 1, messageId: 1, _id: 1 })
    .toArray();

  return { conversation, messages: thread };
}

export async function updateConversationStatus(params: {
  workspace: string;
  contact: string;
  status: ConversationStatus;
}): Promise<ConversationDoc | null> {
  const db = await getDb();
  const { conversations } = getCollections(db);
  const updated = await conversations.findOneAndUpdate(
    { workspace: params.workspace, contact: params.contact },
    { $set: { status: params.status, updatedAt: new Date() } },
    { returnDocument: 'after' },
  );
  if (!updated) return null;

  await emitWorkspaceEvent(params.workspace, {
    type: 'conversation.updated',
    contact: params.contact,
    status: params.status,
  });

  return updated;
}
