export type WorkspaceRole = 'admin' | 'agent';
export type ConversationStatus = 'open' | 'closed';
export type OutboundStatus = 'queued' | 'sent' | 'delivered' | 'failed';

export interface WorkspaceMembership {
  id: string;
  role: WorkspaceRole;
}

export interface MeResponse {
  sub: string;
  name: string;
  email: string;
  workspaces: WorkspaceMembership[];
}

export interface Conversation {
  _id?: string;
  workspace: string;
  contact: string;
  assignee: string | null;
  status: ConversationStatus;
  lastMessageAt: string | null;
  lastMessagePreview: string | null;
}

export interface Message {
  _id?: string;
  workspace: string;
  contact: string;
  kind: 'inbound' | 'outbound';
  messageId?: string;
  clientRef?: string;
  text: string;
  senderSub?: string | null;
  status?: OutboundStatus;
  occurredAt: string;
}

export interface WsFrame {
  seq: number;
  type: 'message.inbound' | 'message.status' | 'conversation.assigned' | 'conversation.updated';
  contact: string;
  message_id?: string;
  text?: string;
  occurred_at?: string;
  client_ref?: string;
  status?: string;
  assignee?: string | null;
}
