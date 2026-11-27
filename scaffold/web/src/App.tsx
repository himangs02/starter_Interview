import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  Conversation,
  ConversationStatus,
  MeResponse,
  Message,
  OutboundStatus,
  WsFrame,
} from './types';

function formatTime(iso: string | null | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function getInitials(label: string): string {
  const cleaned = label.trim();
  if (!cleaned) return '?';
  if (cleaned.startsWith('+')) return cleaned.slice(-2);
  const parts = cleaned.split(/\s+/);
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
  return cleaned.slice(0, 2).toUpperCase();
}

function makeClientRef(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `web_${crypto.randomUUID()}`;
  }
  return `web_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

function BrandLogo() {
  return (
    <div className="brand-mark">
      <span className="brand-icon" aria-hidden="true">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
          <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
        </svg>
      </span>
      Switchboard
    </div>
  );
}

export function App() {
  const [me, setMe] = useState<MeResponse | null>(null);
  const [authLoading, setAuthLoading] = useState(true);
  const [authError, setAuthError] = useState<string | null>(null);
  const [loggingIn, setLoggingIn] = useState(false);

  const [workspace, setWorkspace] = useState('');
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [convLoading, setConvLoading] = useState(false);
  const [convError, setConvError] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState<'all' | ConversationStatus>('all');
  const [searchQuery, setSearchQuery] = useState('');

  const [selectedContact, setSelectedContact] = useState<string | null>(null);
  const [selectedConv, setSelectedConv] = useState<Conversation | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [msgLoading, setMsgLoading] = useState(false);
  const [msgError, setMsgError] = useState<string | null>(null);

  const [claimLoading, setClaimLoading] = useState(false);
  const [statusLoading, setStatusLoading] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const [replyText, setReplyText] = useState('');
  const [replyLoading, setReplyLoading] = useState(false);
  const [replyError, setReplyError] = useState<string | null>(null);

  const [wsState, setWsState] = useState<'connected' | 'reconnecting'>('reconnecting');
  const lastSeqRef = useRef<number | null>(null);
  const selectedContactRef = useRef<string | null>(null);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);

  selectedContactRef.current = selectedContact;

  // Check current session
  useEffect(() => {
    let active = true;
    setAuthLoading(true);
    setAuthError(null);
    fetch('/api/me')
      .then(async (res) => {
        if (!active) return;
        if (res.status === 401) {
          setMe(null);
          return;
        }
        if (!res.ok) {
          throw new Error(`Failed to load session (${res.status})`);
        }
        const data = (await res.json()) as MeResponse;
        setMe(data);
        if (data.workspaces.length > 0) {
          setWorkspace((prev) =>
            prev && data.workspaces.some((w) => w.id === prev) ? prev : data.workspaces[0].id,
          );
        }
      })
      .catch((err) => {
        if (active) setAuthError(err instanceof Error ? err.message : 'Auth check failed');
      })
      .finally(() => {
        if (active) setAuthLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  // Load conversations for active workspace
  const loadConversations = useCallback(
    async (ws: string, cursor?: string | null) => {
      if (!ws) return;
      setConvLoading(true);
      setConvError(null);
      try {
        const params = new URLSearchParams({ workspace: ws, limit: '30' });
        if (cursor) params.set('cursor', cursor);
        const res = await fetch(`/api/conversations?${params.toString()}`);
        if (res.status === 401) {
          setMe(null);
          return;
        }
        if (!res.ok) {
          throw new Error(`Failed to load conversations (${res.status})`);
        }
        const data = (await res.json()) as {
          conversations: Conversation[];
          nextCursor: string | null;
        };
        setConversations((prev) =>
          cursor ? [...prev, ...data.conversations] : data.conversations,
        );
        setNextCursor(data.nextCursor);
      } catch (err) {
        setConvError(err instanceof Error ? err.message : 'Failed to load conversations');
      } finally {
        setConvLoading(false);
      }
    },
    [],
  );

  useEffect(() => {
    if (!me || !workspace) return;
    setSelectedContact(null);
    setSelectedConv(null);
    setMessages([]);
    lastSeqRef.current = null;
    void loadConversations(workspace);
  }, [me, workspace, loadConversations]);

  // Load messages for selected contact
  const loadThread = useCallback(async (ws: string, contact: string) => {
    setMsgLoading(true);
    setMsgError(null);
    setActionError(null);
    try {
      const res = await fetch(
        `/api/conversations/${encodeURIComponent(contact)}/messages?workspace=${encodeURIComponent(ws)}`,
      );
      if (res.status === 401) {
        setMe(null);
        return;
      }
      if (!res.ok) {
        throw new Error(`Failed to load messages (${res.status})`);
      }
      const data = (await res.json()) as {
        conversation: Conversation;
        messages: Message[];
      };
      setSelectedConv(data.conversation);
      setMessages(data.messages);
    } catch (err) {
      setMsgError(err instanceof Error ? err.message : 'Failed to load messages');
    } finally {
      setMsgLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!workspace || !selectedContact) return;
    void loadThread(workspace, selectedContact);
  }, [workspace, selectedContact, loadThread]);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages.length]);

  // Real-time WebSocket with automatic reconnect + after=<seq> replay
  useEffect(() => {
    if (!me || !workspace) return;
    let closed = false;
    let socket: WebSocket | null = null;
    let reconnectTimer: number | undefined;
    let backoffMs = 1000;

    const connect = () => {
      if (closed) return;
      setWsState('reconnecting');
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const after = lastSeqRef.current !== null ? `&after=${lastSeqRef.current}` : '';
      const url = `${proto}//${window.location.host}/ws?workspace=${encodeURIComponent(workspace)}${after}`;
      socket = new WebSocket(url);

      socket.onopen = () => {
        backoffMs = 1000;
        setWsState('connected');
      };

      socket.onmessage = (event) => {
        let frame: WsFrame;
        try {
          frame = JSON.parse(String(event.data)) as WsFrame;
        } catch {
          return;
        }
        if (typeof frame.seq === 'number') {
          lastSeqRef.current = Math.max(lastSeqRef.current ?? -1, frame.seq);
        }

        if (frame.type === 'message.inbound' && frame.contact) {
          const occurredAt = frame.occurred_at ?? new Date().toISOString();
          setConversations((prev) => {
            const existing = prev.find((c) => c.contact === frame.contact);
            const updated: Conversation = existing
              ? {
                  ...existing,
                  lastMessageAt: occurredAt,
                  lastMessagePreview: frame.text ?? existing.lastMessagePreview,
                }
              : {
                  workspace,
                  contact: frame.contact,
                  assignee: null,
                  status: 'open',
                  lastMessageAt: occurredAt,
                  lastMessagePreview: frame.text ?? null,
                };
            return [updated, ...prev.filter((c) => c.contact !== frame.contact)];
          });

          if (selectedContactRef.current === frame.contact && frame.message_id) {
            setMessages((prev) => {
              if (prev.some((m) => m.messageId === frame.message_id)) return prev;
              return [
                ...prev,
                {
                  workspace,
                  contact: frame.contact,
                  kind: 'inbound',
                  messageId: frame.message_id,
                  text: frame.text ?? '',
                  occurredAt,
                },
              ];
            });
          }
        } else if (frame.type === 'message.status' && frame.client_ref && frame.status) {
          const nextStatus = frame.status as OutboundStatus;
          setMessages((prev) =>
            prev.map((m) =>
              m.kind === 'outbound' && m.clientRef === frame.client_ref
                ? { ...m, status: nextStatus }
                : m,
            ),
          );
        } else if (frame.type === 'conversation.assigned' && frame.contact) {
          setConversations((prev) =>
            prev.map((c) =>
              c.contact === frame.contact ? { ...c, assignee: frame.assignee ?? null } : c,
            ),
          );
          if (selectedContactRef.current === frame.contact) {
            setSelectedConv((prev) =>
              prev ? { ...prev, assignee: frame.assignee ?? null } : prev,
            );
          }
        } else if (frame.type === 'conversation.updated' && frame.contact && frame.status) {
          const nextStatus = frame.status as ConversationStatus;
          setConversations((prev) =>
            prev.map((c) =>
              c.contact === frame.contact ? { ...c, status: nextStatus } : c,
            ),
          );
          if (selectedContactRef.current === frame.contact) {
            setSelectedConv((prev) => (prev ? { ...prev, status: nextStatus } : prev));
          }
        }
      };

      socket.onclose = () => {
        if (closed) return;
        setWsState('reconnecting');
        reconnectTimer = window.setTimeout(connect, backoffMs);
        backoffMs = Math.min(5000, backoffMs * 2);
      };

      socket.onerror = () => {
        socket?.close();
      };
    };

    connect();

    return () => {
      closed = true;
      if (reconnectTimer !== undefined) window.clearTimeout(reconnectTimer);
      socket?.close();
    };
  }, [me, workspace]);

  const filteredConversations = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return conversations.filter((c) => {
      if (statusFilter !== 'all' && c.status !== statusFilter) return false;
      if (!q) return true;
      return (
        c.contact.toLowerCase().includes(q) ||
        (c.lastMessagePreview ?? '').toLowerCase().includes(q)
      );
    });
  }, [conversations, statusFilter, searchQuery]);

  const handleLogin = () => {
    setLoggingIn(true);
    const returnTo = encodeURIComponent(`${window.location.origin}/`);
    window.location.assign(`/auth/login?return_to=${returnTo}`);
  };

  const handleLogout = async () => {
    await fetch('/auth/logout', { method: 'POST' });
    setMe(null);
    setConversations([]);
    setSelectedContact(null);
    setSelectedConv(null);
    setMessages([]);
  };

  const handleClaim = async () => {
    if (!workspace || !selectedContact) return;
    setClaimLoading(true);
    setActionError(null);
    try {
      const res = await fetch(
        `/api/conversations/${encodeURIComponent(selectedContact)}/claim?workspace=${encodeURIComponent(workspace)}`,
        { method: 'POST' },
      );
      if (res.status === 409) {
        const body = (await res.json()) as { assignee?: string };
        setActionError(`Already claimed by ${body.assignee ?? 'another agent'}.`);
        await loadThread(workspace, selectedContact);
        return;
      }
      if (!res.ok) {
        throw new Error(`Claim failed (${res.status})`);
      }
      const data = (await res.json()) as { conversation: Conversation };
      setSelectedConv(data.conversation);
      setConversations((prev) =>
        prev.map((c) =>
          c.contact === selectedContact ? { ...c, assignee: data.conversation.assignee } : c,
        ),
      );
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Claim failed');
    } finally {
      setClaimLoading(false);
    }
  };

  const handleStatusChange = async (nextStatus: ConversationStatus) => {
    if (!workspace || !selectedContact) return;
    setStatusLoading(true);
    setActionError(null);
    try {
      const res = await fetch(
        `/api/conversations/${encodeURIComponent(selectedContact)}/status?workspace=${encodeURIComponent(workspace)}`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ status: nextStatus }),
        },
      );
      if (!res.ok) {
        throw new Error(`Status update failed (${res.status})`);
      }
      const data = (await res.json()) as { conversation: Conversation };
      setSelectedConv(data.conversation);
      setConversations((prev) =>
        prev.map((c) => (c.contact === selectedContact ? { ...c, status: nextStatus } : c)),
      );
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Status update failed');
    } finally {
      setStatusLoading(false);
    }
  };

  const handleSendReply = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!workspace || !selectedContact || !replyText.trim()) return;
    setReplyLoading(true);
    setReplyError(null);
    const clientRef = makeClientRef();
    try {
      const res = await fetch(
        `/api/conversations/${encodeURIComponent(selectedContact)}/reply?workspace=${encodeURIComponent(workspace)}`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ text: replyText.trim(), client_ref: clientRef }),
        },
      );
      if (!res.ok) {
        throw new Error(`Failed to send reply (${res.status})`);
      }
      const data = (await res.json()) as { message: Message };
      setReplyText('');
      setMessages((prev) => {
        if (prev.some((m) => m.clientRef === data.message.clientRef)) return prev;
        return [...prev, data.message];
      });
      setConversations((prev) => {
        const current = prev.find((c) => c.contact === selectedContact);
        const updated: Conversation = current
          ? {
              ...current,
              lastMessageAt: data.message.occurredAt,
              lastMessagePreview: data.message.text,
            }
          : {
              workspace,
              contact: selectedContact,
              assignee: selectedConv?.assignee ?? null,
              status: selectedConv?.status ?? 'open',
              lastMessageAt: data.message.occurredAt,
              lastMessagePreview: data.message.text,
            };
        return [updated, ...prev.filter((c) => c.contact !== selectedContact)];
      });
    } catch (err) {
      setReplyError(err instanceof Error ? err.message : 'Failed to send reply');
    } finally {
      setReplyLoading(false);
    }
  };

  if (authLoading) {
    return (
      <div className="login-shell">
        <div className="login-card">
          <BrandLogo />
          <h1 className="login-title">Signing you in</h1>
          <p className="login-subtitle">Checking your active workspace session…</p>
        </div>
      </div>
    );
  }

  if (!me) {
    return (
      <div className="login-shell">
        <div className="login-card">
          <BrandLogo />
          <h1 className="login-title">Welcome to Switchboard</h1>
          <p className="login-subtitle">
            Sign in with your workspace identity provider to view live customer conversations and reply.
          </p>
          {authError && <div className="alert alert-error">{authError}</div>}
          <button
            type="button"
            className="btn btn-primary btn-full"
            onClick={handleLogin}
            disabled={loggingIn}
          >
            {loggingIn ? 'Redirecting to identity provider…' : 'Sign in'}
          </button>
        </div>
      </div>
    );
  }

  const activeMembership = me.workspaces.find((w) => w.id === workspace);
  const activeConv =
    selectedConv ?? conversations.find((c) => c.contact === selectedContact) ?? null;

  return (
    <div className={`app-shell ${selectedContact ? 'has-selection' : ''}`}>
      <aside className="sidebar">
        <div className="sidebar-top">
          <div className="sidebar-header-row">
            <BrandLogo />
            <span className={`ws-pill ${wsState === 'connected' ? 'ws-live' : 'ws-reconnecting'}`}>
              <span className="ws-dot" />
              {wsState === 'connected' ? 'Live' : 'Reconnecting'}
            </span>
          </div>

          <div className="user-card">
            <div className="user-left">
              <span className="avatar">{getInitials(me.name)}</span>
              <div className="user-meta">
                <div className="user-name">{me.name}</div>
                <div className="user-email">
                  {me.email}
                  {activeMembership ? ` · ${activeMembership.role}` : ''}
                </div>
              </div>
            </div>
            <button type="button" className="btn btn-ghost" onClick={handleLogout}>
              Logout
            </button>
          </div>

          {me.workspaces.length > 0 && (
            <select
              aria-label="Workspace"
              className="workspace-select"
              value={workspace}
              onChange={(e) => setWorkspace(e.target.value)}
            >
              {me.workspaces.map((w) => (
                <option key={w.id} value={w.id}>
                  {w.id} ({w.role})
                </option>
              ))}
            </select>
          )}

          <div className="sidebar-controls">
            <input
              type="search"
              className="search-input"
              placeholder="Search contacts or previews…"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              aria-label="Filter conversations"
            />
            <div className="filter-tabs" role="tablist" aria-label="Conversation status filter">
              {(['all', 'open', 'closed'] as const).map((tab) => (
                <button
                  key={tab}
                  type="button"
                  role="tab"
                  aria-selected={statusFilter === tab}
                  className={`filter-tab ${statusFilter === tab ? 'active' : ''}`}
                  onClick={() => setStatusFilter(tab)}
                >
                  {tab === 'all' ? 'All' : tab === 'open' ? 'Open' : 'Closed'}
                </button>
              ))}
            </div>
          </div>
        </div>

        <div className="conv-list">
          {convError && (
            <div style={{ padding: 12 }}>
              <div className="alert alert-error">{convError}</div>
            </div>
          )}
          {convLoading && conversations.length === 0 && (
            <div className="empty-state">Loading conversations…</div>
          )}
          {!convLoading && filteredConversations.length === 0 && !convError && (
            <div className="empty-state">
              {conversations.length === 0
                ? `No conversations yet in ${workspace}.`
                : 'No conversations match your filter.'}
            </div>
          )}
          {filteredConversations.map((c) => (
            <button
              key={c.contact}
              type="button"
              className={`conv-item ${selectedContact === c.contact ? 'active' : ''}`}
              onClick={() => setSelectedContact(c.contact)}
            >
              <span className="avatar avatar-contact">{getInitials(c.contact)}</span>
              <div className="conv-body">
                <div className="conv-row-top">
                  <span className="conv-contact">{c.contact}</span>
                  <span className="conv-time">{formatTime(c.lastMessageAt)}</span>
                </div>
                <div className="conv-preview">{c.lastMessagePreview || 'No messages yet'}</div>
                <div className="conv-badges">
                  <span className={`badge ${c.status === 'open' ? 'badge-open' : 'badge-closed'}`}>
                    {c.status === 'open' ? 'Open' : 'Closed'}
                  </span>
                  {c.assignee && (
                    <span className={`badge ${c.assignee === me.sub ? 'badge-mine' : ''}`}>
                      {c.assignee === me.sub ? 'Claimed by you' : c.assignee}
                    </span>
                  )}
                </div>
              </div>
            </button>
          ))}
          {nextCursor && (
            <div className="load-more-wrap">
              <button
                type="button"
                className="btn btn-full"
                onClick={() => loadConversations(workspace, nextCursor)}
                disabled={convLoading}
              >
                {convLoading ? 'Loading…' : 'Load more'}
              </button>
            </div>
          )}
        </div>
      </aside>

      <main className="main-panel">
        {!selectedContact ? (
          <div className="empty-state empty-thread">
            <h3>Select a conversation</h3>
            <p>Choose a contact from the left sidebar to read their messages, claim ownership, or reply.</p>
          </div>
        ) : (
          <>
            <header className="thread-header">
              <div className="thread-title">
                <button
                  type="button"
                  className="btn mobile-back"
                  onClick={() => setSelectedContact(null)}
                >
                  Back
                </button>
                <span className="avatar avatar-contact">{getInitials(selectedContact)}</span>
                <h2>{selectedContact}</h2>
                {activeConv && (
                  <span
                    className={`badge ${
                      activeConv.status === 'open' ? 'badge-open' : 'badge-closed'
                    }`}
                  >
                    {activeConv.status === 'open' ? 'Open' : 'Closed'}
                  </span>
                )}
                {activeConv?.assignee && (
                  <span className={`badge ${activeConv.assignee === me.sub ? 'badge-mine' : ''}`}>
                    {activeConv.assignee === me.sub ? 'Claimed by you' : activeConv.assignee}
                  </span>
                )}
              </div>

              <div className="thread-actions">
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={handleClaim}
                  disabled={claimLoading || activeConv?.assignee === me.sub}
                >
                  {claimLoading
                    ? 'Claiming…'
                    : activeConv?.assignee === me.sub
                      ? 'Claimed'
                      : 'Claim conversation'}
                </button>
                {activeConv && (
                  <button
                    type="button"
                    className="btn"
                    disabled={statusLoading}
                    onClick={() =>
                      handleStatusChange(activeConv.status === 'open' ? 'closed' : 'open')
                    }
                  >
                    {statusLoading
                      ? 'Updating…'
                      : activeConv.status === 'open'
                        ? 'Close'
                        : 'Open'}
                  </button>
                )}
              </div>
            </header>

            <div className="messages-pane">
              {actionError && <div className="alert alert-error">{actionError}</div>}
              {msgError && <div className="alert alert-error">{msgError}</div>}
              {msgLoading && messages.length === 0 && (
                <div className="empty-state">Loading messages…</div>
              )}
              {!msgLoading && messages.length === 0 && !msgError && (
                <div className="empty-state">No messages in this conversation yet.</div>
              )}
              {messages.map((m, idx) => (
                <div
                  key={m._id ?? m.messageId ?? m.clientRef ?? idx}
                  className={`msg-row ${m.kind}`}
                >
                  <div className="msg-bubble">{m.text}</div>
                  <div className="msg-meta">
                    <span>{m.kind === 'inbound' ? 'Customer' : m.senderSub || 'Agent'}</span>
                    <span>·</span>
                    <span>{formatTime(m.occurredAt)}</span>
                    {m.kind === 'outbound' && m.status && (
                      <>
                        <span>·</span>
                        <span className={`status-${m.status}`}>{m.status}</span>
                      </>
                    )}
                  </div>
                </div>
              ))}
              <div ref={messagesEndRef} />
            </div>

            <form className="composer" onSubmit={handleSendReply}>
              {replyError && <div className="alert alert-error">{replyError}</div>}
              <div className="composer-row">
                <textarea
                  aria-label="Reply message"
                  placeholder={`Reply to ${selectedContact}…`}
                  value={replyText}
                  onChange={(e) => setReplyText(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey) {
                      e.preventDefault();
                      if (replyText.trim() && !replyLoading) {
                        void handleSendReply(e);
                      }
                    }
                  }}
                />
                <button
                  type="submit"
                  className="btn btn-primary"
                  disabled={!replyText.trim() || replyLoading}
                >
                  {replyLoading ? 'Sending…' : 'Send'}
                </button>
              </div>
              <div className="composer-hint">Press Enter to send · Shift+Enter for a new line</div>
            </form>
          </>
        )}
      </main>
    </div>
  );
}
