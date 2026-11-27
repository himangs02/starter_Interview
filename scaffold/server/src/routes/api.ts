import crypto from 'node:crypto';
import express from 'express';
import {
  type AuthenticatedRequest,
  requireAuth,
  requireWorkspaceMember,
} from '../services/auth.js';
import {
  claimConversation,
  getConversationWithMessages,
  listConversations,
  updateConversationStatus,
} from '../services/conversations.js';
import { queueOutboundReply } from '../services/outbound.js';
import { HttpError, type ConversationStatus } from '../types.js';

function extractWorkspace(req: express.Request): string {
  const qWs = typeof req.query.workspace === 'string' ? req.query.workspace.trim() : '';
  const body = req.body as { workspace?: unknown } | undefined;
  const bWs = typeof body?.workspace === 'string' ? body.workspace.trim() : '';
  if (qWs && bWs && qWs !== bWs) {
    throw new HttpError(400, 'Conflicting workspace parameters', 'workspace_mismatch');
  }
  return qWs || bWs;
}

export function createApiRouter(): express.Router {
  const router = express.Router();

  router.get('/me', requireAuth, (req, res) => {
    const { session } = req as AuthenticatedRequest;
    res.json({
      sub: session!.sub,
      name: session!.name,
      email: session!.email,
      workspaces: session!.workspaces,
    });
  });

  const guardWorkspace = requireWorkspaceMember(extractWorkspace);

  router.get('/conversations', guardWorkspace, async (req, res, next) => {
    try {
      const workspace = (req as AuthenticatedRequest).authorizedWorkspace!;
      const statusRaw = typeof req.query.status === 'string' ? req.query.status : undefined;
      if (statusRaw !== undefined && statusRaw !== 'open' && statusRaw !== 'closed') {
        res.status(400).json({ error: 'invalid_status' });
        return;
      }
      const limitRaw = typeof req.query.limit === 'string' ? Number(req.query.limit) : undefined;
      const limit = limitRaw !== undefined && Number.isFinite(limitRaw) ? limitRaw : undefined;
      const cursor = typeof req.query.cursor === 'string' ? req.query.cursor : undefined;

      const result = await listConversations({
        workspace,
        status: statusRaw as ConversationStatus | undefined,
        limit,
        cursor,
      });
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  router.get('/conversations/:contact/messages', guardWorkspace, async (req, res, next) => {
    try {
      const workspace = (req as AuthenticatedRequest).authorizedWorkspace!;
      const contact = req.params.contact;
      const result = await getConversationWithMessages({ workspace, contact });
      if (!result) {
        res.status(404).json({ error: 'conversation_not_found' });
        return;
      }
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  router.post('/conversations/:contact/claim', guardWorkspace, async (req, res, next) => {
    try {
      const authReq = req as AuthenticatedRequest;
      const workspace = authReq.authorizedWorkspace!;
      const contact = req.params.contact;
      const agent = authReq.session!.sub;

      const result = await claimConversation({ workspace, contact, agent });
      if (result.outcome === 'conflict') {
        res.status(409).json({
          error: 'already_claimed',
          assignee: result.assignee,
        });
        return;
      }
      res.status(200).json({ conversation: result.conversation });
    } catch (err) {
      next(err);
    }
  });

  router.post('/conversations/:contact/status', guardWorkspace, async (req, res, next) => {
    try {
      const workspace = (req as AuthenticatedRequest).authorizedWorkspace!;
      const contact = req.params.contact;
      const status = (req.body as { status?: unknown } | undefined)?.status;
      if (status !== 'open' && status !== 'closed') {
        res.status(400).json({ error: 'invalid_status' });
        return;
      }

      const updated = await updateConversationStatus({ workspace, contact, status });
      if (!updated) {
        res.status(404).json({ error: 'conversation_not_found' });
        return;
      }
      res.status(200).json({ conversation: updated });
    } catch (err) {
      next(err);
    }
  });

  router.post('/conversations/:contact/reply', guardWorkspace, async (req, res, next) => {
    try {
      const authReq = req as AuthenticatedRequest;
      const workspace = authReq.authorizedWorkspace!;
      const contact = req.params.contact;
      const body = (req.body ?? {}) as { text?: unknown; client_ref?: unknown };

      if (typeof body.text !== 'string' || !body.text.trim()) {
        res.status(400).json({ error: 'text_required' });
        return;
      }
      if (
        body.client_ref !== undefined &&
        (typeof body.client_ref !== 'string' || !body.client_ref.trim())
      ) {
        res.status(400).json({ error: 'invalid_client_ref' });
        return;
      }

      const clientRef =
        typeof body.client_ref === 'string' && body.client_ref.trim()
          ? body.client_ref.trim()
          : `cli_${crypto.randomUUID()}`;

      const queued = await queueOutboundReply({
        workspace,
        contact,
        text: body.text,
        clientRef,
        senderSub: authReq.session!.sub,
      });

      if (!queued.created && queued.message.contact !== contact) {
        res.status(409).json({ error: 'client_ref_conflict' });
        return;
      }

      res.status(202).json({
        ok: true,
        client_ref: clientRef,
        message: queued.message,
      });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
