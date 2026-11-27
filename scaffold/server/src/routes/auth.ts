import express from 'express';
import {
  buildClearSessionCookie,
  buildSessionCookie,
  deleteSessionByCookieHeader,
  finishOidcCallback,
  startOidcLogin,
} from '../services/auth.js';

export function createAuthRouter(): express.Router {
  const router = express.Router();

  router.get('/login', async (req, res, next) => {
    try {
      const redirectUrl = await startOidcLogin(req.query.return_to);
      res.redirect(302, redirectUrl);
    } catch (err) {
      next(err);
    }
  });

  router.get('/callback', async (req, res, next) => {
    try {
      const errorParam = typeof req.query.error === 'string' ? req.query.error : '';
      if (errorParam) {
        res.status(401).json({ error: errorParam });
        return;
      }

      const code = typeof req.query.code === 'string' ? req.query.code : '';
      const state = typeof req.query.state === 'string' ? req.query.state : '';
      if (!code || !state) {
        res.status(400).json({ error: 'missing_code_or_state' });
        return;
      }

      const { sid, returnTo } = await finishOidcCallback(code, state);
      res.setHeader('Set-Cookie', buildSessionCookie(sid));
      res.redirect(302, returnTo);
    } catch (err) {
      next(err);
    }
  });

  router.post('/logout', async (req, res, next) => {
    try {
      await deleteSessionByCookieHeader(req.headers.cookie);
      res.setHeader('Set-Cookie', buildClearSessionCookie());
      res.status(200).json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
