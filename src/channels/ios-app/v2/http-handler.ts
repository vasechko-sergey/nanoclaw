// HTTP request handler for the v2 ios-app adapter's non-WS surface.
//
// Routes:
//   GET  /ios/health             — liveness echo (unauthenticated; matches
//                                    the legacy adapter so existing health
//                                    probes don't break).
//   GET  /ios/health/requests?platformId=X
//                                — list pending health-fetch requests for
//                                    a device. Bearer auth.
//   POST /ios/health/upload      — ingest daily aggregates + clear the
//                                    serviced request. Bearer auth.
//   POST /ios/proactive          — HTTP fallback for proactive triggers
//                                    when the WS is offline. Bearer auth.
//                                    Routes by the token's platform_id; any
//                                    body.platformId is ignored (no cross-
//                                    person injection).
//   GET  /ios/pending?since=N    — pull queued notification-worthy messages
//                                    (read-only; does not consume the queue).
//                                    Bearer auth; token's platform_id only.
//   POST /ios/reply              — lock-screen reply → user message to the
//                                    token's agent session. Bearer auth.
//   /ios/form/*                  — workout clips, see form-routes.ts. Bearer auth.
//
// Extracted into a standalone factory so tests can mount it on a stub
// `http.Server` without spinning up the full adapter (which requires env
// vars + a live ws server).
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, createReadStream, unlinkSync } from 'node:fs';
import { join } from 'node:path';

import type { ChannelSetup } from '../../adapter.js';
import type { ImageCache } from './image-cache.js';
import { HealthUploadBody } from '../../../../shared/ios-app-protocol/index.js';
import { sickDayCheck, type SickDayRow } from '../../../modules/health-trigger/sick-day.js';
import { republishOnNight } from '../../../modules/health-trigger/republish.js';
import { noteDeviceTz } from '../../../modules/person-tz/index.js';
import { readEnvFile } from '../../../env.js';
import { userMemoryRoot, userGlobalRoot } from '../../../user-memory.js';
import { appendHealthHistory } from './health-ingest.js';
import type { FormRoutes } from './form-routes.js';
import { healthRequestsDir, isSafeRequestId, scanHealthRequestFiles } from './health-requests-scan.js';
import { openHealthDb, readHealthDays, readNightPulse } from './health-db.js';
import type { HealthRequestsStore } from './health-requests-store.js';
import { answerJson, readBody } from './http-body.js';
import type { OutboundQueueRow } from './types.js';
import { parseProfile } from './profiles.js';

function loadAllHealthRows(agentRoot: string): SickDayRow[] {
  const dbPath = join(agentRoot, 'health', 'health.db');
  if (!existsSync(dbPath)) return [];
  const db = openHealthDb(dbPath);
  try {
    // The sick-day rule caps Apple's resting heart rate by the night's pulse,
    // which lives in the interval buckets, not in health_days.
    const night = readNightPulse(db);
    return readHealthDays(db).map((r) => ({ ...r, ...night.get(r.date) })); // oldest→newest by date
  } finally {
    db.close();
  }
}

export interface HttpHandlerDeps {
  /**
   * Resolve a raw bearer token to its identity, or null if unknown. Identity
   * for every protected route comes from here — NEVER from `body.platformId`
   * or a query param (those are client-supplied and may not match the server's
   * platform_id).
   */
  resolveToken: (rawToken: string) => { platform_id: string; person_key: string } | null;
  healthRequestsStore: HealthRequestsStore;
  /**
   * Read queued notification-worthy envelopes for a device (token-resolved
   * platform_id), seq > sinceSeq. Read-only — see OutboundQueue.listPendingNotify.
   */
  listPending: (platformId: string, sinceSeq: number) => OutboundQueueRow[];
  /** Default agent slug when a reply omits agent_id. */
  defaultAgentSlug: string;
  /** Route a lock-screen reply as a user message to the named agent's session.
   *  platform_id is the token's identity (never body.platformId). */
  routeReply: (platform_id: string, agentId: string, text: string) => void;
  /**
   * Folder name of the agent that owns health data (e.g. `greg`). Health
   * uploads land under `data/user-memory/<person>/<healthAgentFolder>`.
   */
  healthAgentFolder: string;
  /** Where proactive HTTP fallbacks go — same hook as the WS path. */
  getChannelSetup: () => ChannelSetup | null;
  /**
   * Host-side image byte cache for by-reference image delivery. Serves
   * `GET /ios/image?slug=&sha=`. Absent → that route 404s (feature off).
   */
  imageCache?: ImageCache;
  /** `/ios/form/*`, workout clips (form-routes.ts). Absent → 404. */
  formRoutes?: FormRoutes;
  log: (msg: string, ctx?: Record<string, unknown>) => void;
  logWarn: (msg: string, ctx?: Record<string, unknown>) => void;
}

export function createIosHttpHandler(deps: HttpHandlerDeps) {
  const {
    resolveToken,
    healthRequestsStore,
    healthAgentFolder,
    getChannelSetup,
    imageCache,
    formRoutes,
    listPending,
    defaultAgentSlug,
    routeReply,
    log,
    logWarn,
  } = deps;

  const MAX_REPLY_CHARS = 4000;

  const AGENT_META: Record<string, { title: string; icon: string }> = {
    greg: { title: 'Здоровье · Greg', icon: '🩺' },
    gordon: { title: 'Питание · Gordon', icon: '🍽' },
    payne: { title: 'Тренировки · Payne', icon: '🏋' },
    scrooge: { title: 'Финансы · Scrooge', icon: '💰' },
    jarvis: { title: 'Фокус · Jarvis', icon: '🧭' },
  };
  const AGENT_ORDER = ['jarvis', 'payne', 'greg', 'scrooge', 'gordon'];

  const authIdentity = (req: http.IncomingMessage): { platform_id: string; person_key: string } | null => {
    const auth = req.headers.authorization ?? '';
    if (!auth.startsWith('Bearer ')) return null;
    return resolveToken(auth.slice('Bearer '.length));
  };

  return (req: http.IncomingMessage, res: http.ServerResponse): void => {
    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://localhost');
    } catch {
      // Not every request line is an address (`//` is none), and nobody else catches it here.
      res.writeHead(400, { 'Content-Type': 'application/json' }).end('{"error":"bad request"}');
      return;
    }

    // Liveness — unauthenticated (load balancers, monitors, etc.). This
    // matches the legacy adapter's behavior.
    if (req.method === 'GET' && url.pathname === '/ios/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"ok":true}');
      return;
    }

    if (formRoutes && url.pathname.startsWith('/ios/form/')) {
      const id = authIdentity(req);
      if (!id) return answerJson(req, res, 401, { error: 'unauthorized' });
      formRoutes(req, res, url, id);
      return;
    }

    if (req.method === 'GET' && url.pathname === '/ios/health/requests') {
      const id = authIdentity(req);
      if (!id) {
        res.writeHead(401, { 'Content-Type': 'application/json' }).end('{"error":"unauthorized"}');
        return;
      }
      // Drain the health agent's drop directory first: the agent writes
      // `health/requests/<id>.json` on every daily run, and this poll is the
      // only thing that turns those files into queue rows.
      const requestsDir = healthRequestsDir(userMemoryRoot(id.person_key, healthAgentFolder));
      for (const r of scanHealthRequestFiles(requestsDir)) {
        healthRequestsStore.enqueueWindow(id.platform_id, r.requestId, r.from, r.to);
      }
      // Device is identified by the token, not the query param. Ignore any
      // ?platformId= the client sends — the token's platform_id is canonical.
      // Shape is pinned by the client's decoder: an envelope with `from`/`to`
      // per request (`HealthRequests.swift`), not a bare array.
      const requests = healthRequestsStore
        .listForDevice(id.platform_id)
        .filter((r) => r.from_date && r.to_date)
        .map((r) => ({ requestId: r.request_id, from: r.from_date, to: r.to_date }));
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ requests }));
      return;
    }

    // By-reference image bytes. The client receives an `image_ready { slug,
    // sha256 }` envelope on the WS and fetches the bytes here, so multi-MB
    // base64 never rides the realtime stream. Bearer auth; slug/sha are
    // validated against a strict charset (path-traversal guard) by ImageCache.
    if (req.method === 'GET' && url.pathname === '/ios/image') {
      const id = authIdentity(req);
      if (!id) {
        res.writeHead(401, { 'Content-Type': 'application/json' }).end('{"error":"unauthorized"}');
        return;
      }
      const slug = url.searchParams.get('slug') ?? '';
      const sha = url.searchParams.get('sha') ?? '';
      if (!imageCache || !slug || !sha) {
        res.writeHead(400, { 'Content-Type': 'application/json' }).end('{"error":"slug and sha required"}');
        return;
      }
      let filePath: string;
      try {
        filePath = imageCache.path(slug, sha); // throws on a malformed (traversal) key
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' }).end('{"error":"invalid slug or sha"}');
        return;
      }
      if (!imageCache.has(slug, sha)) {
        res.writeHead(404, { 'Content-Type': 'application/json' }).end('{"error":"not found"}');
        return;
      }
      // sha-pinned content is immutable — let the client cache it forever.
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Cache-Control': 'public, max-age=31536000, immutable',
      });
      const stream = createReadStream(filePath);
      stream.on('error', (err) => {
        logWarn('image stream failed', { slug, error: String(err) });
        if (!res.headersSent) res.writeHead(500).end();
        else res.end();
      });
      stream.pipe(res);
      return;
    }

    if (req.method === 'POST' && url.pathname === '/ios/health/upload') {
      const id = authIdentity(req);
      if (!id) {
        res.writeHead(401, { 'Content-Type': 'application/json' }).end('{"error":"unauthorized"}');
        return;
      }
      readBody(req)
        .then((body) => {
          const parsed = HealthUploadBody.safeParse(JSON.parse(body));
          if (!parsed.success) {
            res
              .writeHead(400, { 'Content-Type': 'application/json' })
              .end(JSON.stringify({ error: 'invalid body', issues: parsed.error.issues }));
            return;
          }
          // Routing is by TOKEN identity, never by body.platformId (which is
          // the client's local id and may not match the server platform_id).
          const requestId = parsed.data.requestId;
          const days = parsed.data.days;
          // The person's HEALTH agent folder under user-memory:
          //   data/user-memory/<person>/<healthAgent>
          const memHealthRoot = userMemoryRoot(id.person_key, healthAgentFolder);
          appendHealthHistory(memHealthRoot, days);
          if (requestId) {
            healthRequestsStore.clear(requestId);
            // `requestId` is the drop-file basename, echoed back by the client
            // — untrusted input on its way into a path. Only ids that could
            // have come from the scanner get near the filesystem.
            if (isSafeRequestId(requestId)) {
              try {
                unlinkSync(join(healthRequestsDir(memHealthRoot), `${requestId}.json`));
              } catch {
                // Already gone, or never a drop file (a future MCP-tool
                // producer would have no file at all). Nothing to undo.
              }
            }
          }
          log('health_history (http)', {
            personKey: id.person_key,
            platformId: id.platform_id,
            count: days.length,
            requestId: requestId ?? null,
          });
          // Fire-and-forget sick-day trigger. Failures here must not block the upload
          // response — we log and move on. The trigger reads the full health.db
          // (cheap, ~14 rows typical) and only does work if the rule fires.
          // Install-specific: SICK_DAY_TARGET_AGENT_GROUP_ID must be set to the
          // agent-group id of the Greg agent (i.e. "greg").
          // Unset = trigger is a no-op, safe default.
          try {
            // Read the SAME per-person rows we just wrote.
            const allRows = loadAllHealthRows(memHealthRoot);
            // Read from .env (process.env fallback for tests / explicit exports).
            // The host doesn't auto-load .env into process.env, so reading the
            // file directly is the canonical pattern (see src/env.ts).
            const targetAgentGroupId =
              process.env.SICK_DAY_TARGET_AGENT_GROUP_ID ||
              readEnvFile(['SICK_DAY_TARGET_AGENT_GROUP_ID']).SICK_DAY_TARGET_AGENT_GROUP_ID;
            void sickDayCheck({
              agentGroupId: targetAgentGroupId,
              ownerKey: id.person_key,
              allRows,
            }).catch((err) => {
              logWarn('sick-day trigger failed', { err: err instanceof Error ? err.message : String(err) });
            });
            // The morning card went out before the watch handed the night over:
            // rebuild it now that this upload brought it (republish.ts).
            void republishOnNight({
              agentGroupId: targetAgentGroupId,
              ownerKey: id.person_key,
              memRoot: memHealthRoot,
              rows: allRows,
            }).catch((err) => {
              logWarn('card republish failed', { err: err instanceof Error ? err.message : String(err) });
            });
          } catch (err) {
            logWarn('sick-day trigger setup failed', { err: err instanceof Error ? err.message : String(err) });
          }
          res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"ok":true}');
        })
        .catch((err) => {
          logWarn('health upload failed', { err: err instanceof Error ? err.message : String(err) });
          res
            .writeHead(400, { 'Content-Type': 'application/json' })
            .end(JSON.stringify({ error: String(err instanceof Error ? err.message : err) }));
        });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/ios/proactive') {
      const id = authIdentity(req);
      if (!id) {
        res.writeHead(401, { 'Content-Type': 'application/json' }).end('{"error":"unauthorized"}');
        return;
      }
      readBody(req)
        .then((body) => {
          const obj = JSON.parse(body) as {
            threadId?: string | null;
            text?: string;
            trigger?: string;
            ts?: string;
            tz?: string;
            payload?: Record<string, unknown>;
          };
          // Routing is by TOKEN identity, never by body.platformId. A body
          // platform id is client-supplied and could name a DIFFERENT person's
          // session — accepting it would let an authenticated caller inject a
          // proactive prompt into someone else's agent (confused deputy). We
          // ignore it entirely; only `trigger` must be present in the body.
          const pid = id.platform_id;
          const trigger = obj.trigger ?? null;
          if (!trigger) {
            res.writeHead(400, { 'Content-Type': 'application/json' }).end('{"error":"trigger required"}');
            return;
          }
          const cfg = getChannelSetup();
          if (!cfg) {
            res.writeHead(503, { 'Content-Type': 'application/json' }).end('{"error":"adapter not ready"}');
            return;
          }
          // Build the same multi-line marker the legacy adapter produced
          // so the agent prompt looks identical post-cutover.
          const ts = obj.ts ?? new Date().toISOString();
          const tz = obj.tz ?? '';
          noteDeviceTz(id.person_key, tz);
          let text = `[proactive trigger=${trigger} ts=${ts}${tz ? ` tz=${tz}` : ''}]`;
          const inlinePayload = obj.payload && typeof obj.payload === 'object' ? obj.payload : {};
          const lines = Object.entries(inlinePayload).map(
            ([k, v]) => `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`,
          );
          if (lines.length > 0) text += '\n' + lines.join(' ');
          if (obj.text) text += '\n' + obj.text;
          text += '\n---';
          const threadId = obj.threadId ?? null;
          cfg.onInbound(pid, threadId, {
            id: randomUUID(),
            kind: 'chat',
            content: { text, senderId: pid },
            timestamp: new Date().toISOString(),
          });
          res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"ok":true}');
        })
        .catch((err) => {
          logWarn('proactive failed', { err: err instanceof Error ? err.message : String(err) });
          res
            .writeHead(400, { 'Content-Type': 'application/json' })
            .end(JSON.stringify({ error: String(err instanceof Error ? err.message : err) }));
        });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/ios/state') {
      const id = authIdentity(req);
      if (!id) {
        res.writeHead(401, { 'Content-Type': 'application/json' }).end('{"error":"unauthorized"}');
        return;
      }
      // Per-person cross-agent profiles: data/user-memory/<person>/global/profiles
      const profilesDir = join(userGlobalRoot(id.person_key), 'profiles');
      const parsed = new Map<string, ReturnType<typeof parseProfile>>();
      try {
        for (const f of readdirSync(profilesDir)) {
          if (!f.endsWith('.md')) continue;
          const key = f.slice(0, -3);
          if (!AGENT_META[key]) continue;
          try {
            parsed.set(key, parseProfile(key, readFileSync(join(profilesDir, f), 'utf8')));
          } catch {
            /* skip unreadable fragment */
          }
        }
      } catch {
        /* no profiles dir yet */
      }

      const greg = parsed.get('greg');
      const levels = {
        energy: greg?.levels?.energy ?? null,
        stress: greg?.levels?.stress ?? null,
        recovery: greg?.levels?.recovery ?? null,
        readiness: greg?.levels?.readiness ?? null,
        illness: greg?.levels?.illness ?? null,
        recovery7d: greg?.recovery7d ?? null,
        updated: greg?.updated ?? null,
      };
      const agents = AGENT_ORDER.filter((k) => parsed.has(k)).map((k) => {
        const p = parsed.get(k)!;
        return {
          key: k,
          title: AGENT_META[k].title,
          icon: AGENT_META[k].icon,
          summary: p.summary,
          detail: p.detail,
          updated: p.updated,
          metrics: p.metrics,
          action: p.action,
        };
      });
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ levels, agents }));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/ios/pending') {
      const id = authIdentity(req);
      if (!id) {
        res.writeHead(401, { 'Content-Type': 'application/json' }).end('{"error":"unauthorized"}');
        return;
      }
      noteDeviceTz(id.person_key, url.searchParams.get('tz') ?? '');
      const sinceRaw = url.searchParams.get('since');
      const since = sinceRaw ? parseInt(sinceRaw, 10) : 0;
      const safeSince = Number.isFinite(since) && since > 0 ? since : 0;
      const messages = listPending(id.platform_id, safeSince).map((row) => {
        let agent_id: string | null = null;
        let text = '';
        let ts: number | null = null;
        try {
          const p = JSON.parse(row.payload_json) as { text?: unknown; agent_id?: unknown; ts?: unknown };
          if (typeof p.text === 'string') text = p.text;
          if (typeof p.agent_id === 'string') agent_id = p.agent_id;
          if (typeof p.ts === 'number') ts = p.ts;
        } catch {
          /* malformed payload — surface id/seq with empty text */
        }
        // `ts` lets the iOS pull path insert a chat row sorted by authored time.
        // The message payload may omit it; `created_at` (always on the row) is a
        // safe monotonic fallback.
        if (ts === null) ts = row.created_at;
        return { id: row.id, seq: row.seq, type: row.type, agent_id, text, ts };
      });
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ messages }));
      return;
    }

    if (req.method === 'POST' && url.pathname === '/ios/reply') {
      const id = authIdentity(req);
      if (!id) {
        res.writeHead(401, { 'Content-Type': 'application/json' }).end('{"error":"unauthorized"}');
        return;
      }
      readBody(req)
        .then((body) => {
          const obj = JSON.parse(body) as { text?: unknown; agent_id?: unknown };
          const text = typeof obj.text === 'string' ? obj.text.trim() : '';
          if (!text || text.length > MAX_REPLY_CHARS) {
            res.writeHead(400, { 'Content-Type': 'application/json' }).end('{"error":"text required (1..4000 chars)"}');
            return;
          }
          const agentId = typeof obj.agent_id === 'string' && obj.agent_id ? obj.agent_id : defaultAgentSlug;
          // Routing is by TOKEN identity, never body.platformId (confused-deputy guard).
          routeReply(id.platform_id, agentId, text);
          res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"ok":true}');
        })
        .catch((err) => {
          logWarn('reply failed', { err: err instanceof Error ? err.message : String(err) });
          res
            .writeHead(400, { 'Content-Type': 'application/json' })
            .end(JSON.stringify({ error: String(err instanceof Error ? err.message : err) }));
        });
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' }).end('{"error":"not found"}');
  };
}
