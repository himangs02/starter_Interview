# Switchboard

## Overview

Switchboard is a multi-tenant shared team inbox for customer support. Customers write in over a messaging provider (Pigeon), and authenticated support agents view conversations in real time, claim ownership, update conversation status, and send replies with strict workspace isolation.

## Architecture

- **Frontend (`scaffold/web`)**: React 19 + TypeScript + Vite SPA proxying `/api`, `/auth`, `/healthz`, and `/ws` to the backend server.
- **Backend (`scaffold/server`)**: Express + TypeScript HTTP server + `ws` WebSocket gateway, compiled to `dist/` and started via `node scaffold/server/dist/index.js`.
- **MongoDB (`mongo:7`)**: Durable single-node store for `conversations`, `messages` (inbound + outbound outbox), and `webhook_events`.
- **Redis (`redis:7-alpine`)**: Shared across all server instances for PKCE state (`auth:pkce:*`), sessions (`auth:sess:*`), per-workspace WebSocket sequence counters/event logs/Pub-Sub (`ws:seq:*`, `ws:events:*`, `ws:pub:*`), and distributed Pigeon rate limiting/cooldowns (`pigeon:rate:*`, `pigeon:cooloff:*`, `pigeon:outage:*`).
- **Pigeon (`:4010`) & Mock IdP (`:4020`)**: Simulated messaging provider and OpenID Connect (PKCE S256) identity provider.
- **Multi-instance**: Stateless HTTP instances share state through MongoDB and Redis behind a load balancer (`:4000` in the check harness).

## Core Reliability

- **Webhook HMAC & timestamp verification**: `POST /webhooks/pigeon` captures raw request bytes before JSON parsing and verifies `x-pigeon-signature` (`t=<unix_sec>,v1=<hex>`) using `crypto.timingSafeEqual` over `<t>.<rawBody>`, rejecting invalid signatures or timestamps outside `±300` seconds with `401`, malformed JSON with `400`, and unknown event types/workspaces/unknown-ref statuses with `200`.
- **Inbound idempotency & out-of-order handling**: Unique index on `(workspace, messageId)` deduplicates inbound messages; `webhook_events` is written after domain/realtime persistence so crash retries never silently drop events. Threads and snapshots sort by `(occurredAt, messageId)` ascending.
- **Outbound idempotency, durable outbox & crash recovery**: Replies are persisted to MongoDB (`messages`, unique on `(workspace, clientRef)`) before returning `202`. Background workers claim jobs with a 9s atomic lease (`findOneAndUpdate`), send `Idempotency-Key: <workspace>:<clientRef>` to Pigeon with a 6.5s HTTP timeout, and survive `kill -9` or permanent instance failure via lease expiration.
- **Monotonic status lifecycle**: Outbound status transitions (`queued -> sent -> delivered|failed`) only advance forward so out-of-order `sent` webhooks never overwrite terminal statuses.
- **Redis rate limiting & `Retry-After` handling**: An atomic Redis Lua token bucket paces per-workspace sends across all instances; `429` responses record a shared `pigeon:cooloff:<workspace>` window (`Retry-After` + safety buffer), and `503` responses trigger shared exponential outage backoff (`pigeon:outage:<workspace>`).

## Authentication

- OpenID Connect Authorization Code flow with **PKCE (`S256`)** via `OIDC_ISSUER` (`GET /auth/login`, `GET /auth/callback`, `POST /auth/logout`, `GET /api/me`).
- ID tokens are verified against the IdP's `jwks_uri` (`RS256`), validating `iss`, `aud`, `exp`, `iat`, `nonce`, and `sub`.
- Sessions are stored in Redis (`auth:sess:<sid>`) and referenced via an `HttpOnly; SameSite=Lax` cookie (`sb_session`).
- All `/api/*` and `/ws` routes enforce session authentication (`401`) and workspace membership (`403`), scoping every query and mutation to the authorized workspace.

## Realtime

- `emitWorkspaceEvent` executes an atomic Redis Lua script to `INCR ws:seq:<workspace>`, store the frame in `ws:events:<workspace>` (Sorted Set), and `PUBLISH` to `ws:pub:<workspace>`.
- `GET /ws?workspace=<id>&after=<seq>` authenticates the session and workspace membership before upgrading, subscribes to `ws:pub:*`, buffers live frames while replaying `ZRANGEBYSCORE ws:events:<workspace> (<after> +inf`, and drains buffered frames with strict monotonic `seq` deduplication.

## Running Locally

1. **Start infrastructure & simulators** (Docker):
   ```bash
   npm run up
   npm run doctor
   ```
2. **Install & build**:
   ```bash
   npm run scaffold:install
   npm --prefix scaffold/server run build
   ```
3. **Run backend & frontend** (development):
   ```bash
   npm --prefix scaffold/server start
   npm run scaffold:web
   ```
   Open `http://localhost:5173`.
4. **Run unit tests**:
   ```bash
   npm --prefix scaffold/server test
   ```

### Environment Variables

All defaults match `.env.example`:
- `PORT`, `WEB_ORIGIN`, `GRADER_TOKEN`
- `MONGO_URL`, `REDIS_URL`, `ELASTICSEARCH_URL`
- `PIGEON_URL`, `PIGEON_WEBHOOK_SECRET`, `PIGEON_KEY_WS_ACME`, `PIGEON_KEY_WS_GLOBEX`
- `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`, `OIDC_REDIRECT_URI`
- `PAYBOX_URL`, `PAYBOX_SECRET_KEY`, `PAYBOX_PUBLISHABLE_KEY`, `PAYBOX_WEBHOOK_SECRET`

## Verification

Verified results recorded in `CHECK_REPORT.json`:
- **Level 1**: `24/24`
- **Level 2**: `14/14`
- **Level 3**: `22/22`
- **Level 5**: `15/15`
- **Total**: **`75/75`**

*(Note: On Windows, `harness/check.js` uses Linux-style negative-PID `process.kill(-pid, 'SIGKILL')`, which cannot terminate Windows process groups. `harness/check.js` was left unmodified for Linux grading, and the exact same Levels 1, 2, 3, and 5 suite was verified on Windows using a process-tree `taskkill` shim.)*
