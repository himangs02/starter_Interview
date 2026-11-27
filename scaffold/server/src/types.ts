import type { ObjectId } from 'mongodb';

export type OutboundStatus = 'queued' | 'sent' | 'delivered' | 'failed';
export type ConversationStatus = 'open' | 'closed';
export type WorkspaceRole = 'admin' | 'agent';

export interface WorkspaceMembership {
  id: string;
  role: WorkspaceRole;
}

export interface SessionData {
  sub: string;
  name: string;
  email: string;
  workspaces: WorkspaceMembership[];
  createdAt: number;
}

export interface ConversationDoc {
  _id?: ObjectId;
  workspace: string;
  contact: string;
  assignee: string | null;
  status: ConversationStatus;
  lastMessageAt: Date | null;
  lastMessagePreview: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface InboundMessageDoc {
  _id?: ObjectId;
  workspace: string;
  contact: string;
  kind: 'inbound';
  messageId: string;
  text: string;
  occurredAt: Date;
  createdAt: Date;
}

export interface OutboundMessageDoc {
  _id?: ObjectId;
  workspace: string;
  contact: string;
  kind: 'outbound';
  clientRef: string;
  idempotencyKey: string;
  providerMessageId: string | null;
  text: string;
  senderSub: string | null;
  status: OutboundStatus;
  providerAccepted: boolean;
  attemptCount: number;
  nextAttemptAt: Date;
  lockedBy: string | null;
  lockedUntil: Date | null;
  lastError: string | null;
  occurredAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

export type MessageDoc = InboundMessageDoc | OutboundMessageDoc;

export interface WebhookEventDoc {
  _id: string;
  type: string;
  workspace: string;
  processedAt: Date;
}

export class HttpError extends Error {
  constructor(
    public readonly statusCode: number,
    message: string,
    public readonly code?: string,
  ) {
    super(message);
    this.name = 'HttpError';
  }
}
