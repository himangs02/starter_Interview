import express from 'express';
import { config } from '../config.js';
import { getDb } from '../db.js';
import { getCollections } from '../schema.js';
import { claimConversation } from '../services/conversations.js';
import { normalizeOutboundStatus, queueOutboundReply } from '../services/outbound.js';
import { resetAppRedisState } from '../services/realtime.js';
import { HttpError, type OutboundStatus } from '../types.js';

function requireGraderToken(
  req: express.Request,
  res: express.Response,
  next: express.NextFunction,
): void {
  const token = req.header('x-grader-token');
  if (!token || token !== config.graderToken) {
    res.status(401).json({ error: 'unauthorized' });
    return;
  }
  next();
}

export function createGraderRouter(): express.Router {
  const router = express.Router();
  router.use(requireGraderToken);

  router.post('/reset', async (_req, res, next) => {
    try {
      const db = await getDb();
      const { conversations, messages, webhookEvents } = getCollections(db);
      await Promise.all([
        conversations.deleteMany({}),
        messages.deleteMany({}),
        webhookEvents.deleteMany({}),
        resetAppRedisState(),
      ]);
      res.status(200).json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  router.get('/snapshot', async (_req, res, next) => {
    try {
      const db = await getDb();
      const { conversations, messages } = getCollections(db);

      const workspaces: Record<
        string,
        {
          contacts: Record<string, { inbound: string[]; assignee: string | null }>;
          outbound: Record<string, OutboundStatus>;
        }
      > = {};

      for (const ws of Object.keys(config.pigeon.apiKeys)) {
        workspaces[ws] = { contacts: {}, outbound: {} };
      }

      const [convDocs, inboundDocs, outboundDocs] = await Promise.all([
        conversations.find({}).toArray(),
        messages
          .find({ kind: 'inbound' })
          .sort({ occurredAt: 1, messageId: 1 })
          .toArray(),
        messages.find({ kind: 'outbound' }).toArray(),
      ]);

      for (const conv of convDocs) {
        const wsEntry =
          workspaces[conv.workspace] ??
          (workspaces[conv.workspace] = { contacts: {}, outbound: {} });
        wsEntry.contacts[conv.contact] = {
          inbound: [],
          assignee: conv.assignee ?? null,
        };
      }

      for (const msg of inboundDocs) {
        if (msg.kind !== 'inbound') continue;
        const wsEntry =
          workspaces[msg.workspace] ??
          (workspaces[msg.workspace] = { contacts: {}, outbound: {} });
        const contactEntry =
          wsEntry.contacts[msg.contact] ??
          (wsEntry.contacts[msg.contact] = { inbound: [], assignee: null });
        contactEntry.inbound.push(msg.messageId);
      }

      for (const msg of outboundDocs) {
        if (msg.kind !== 'outbound') continue;
        const wsEntry =
          workspaces[msg.workspace] ??
          (workspaces[msg.workspace] = { contacts: {}, outbound: {} });
        wsEntry.outbound[msg.clientRef] = normalizeOutboundStatus(msg.status);
      }

      res.status(200).json({ workspaces });
    } catch (err) {
      next(err);
    }
  });

  router.post('/reply', async (req, res, next) => {
    try {
      const { workspace, contact, text, client_ref } = (req.body ?? {}) as {
        workspace?: string;
        contact?: string;
        text?: string;
        client_ref?: string;
      };
      await queueOutboundReply({
        workspace: workspace ?? '',
        contact: contact ?? '',
        text: text ?? '',
        clientRef: client_ref ?? '',
      });
      res.status(202).json({ ok: true, client_ref });
    } catch (err) {
      next(err);
    }
  });

  router.post('/claim', async (req, res, next) => {
    try {
      const { workspace, contact, agent } = (req.body ?? {}) as {
        workspace?: string;
        contact?: string;
        agent?: string;
      };
      const result = await claimConversation({
        workspace: workspace ?? '',
        contact: contact ?? '',
        agent: agent ?? '',
      });
      if (result.outcome === 'conflict') {
        res.status(409).json({
          error: 'already_claimed',
          assignee: result.assignee,
        });
        return;
      }
      res.status(200).json({
        ok: true,
        workspace,
        contact,
        assignee: agent,
      });
    } catch (err) {
      if (err instanceof HttpError) {
        res.status(err.statusCode).json({ error: err.code || err.message });
        return;
      }
      next(err);
    }
  });

  return router;
}
