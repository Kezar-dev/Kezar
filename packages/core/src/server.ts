import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { resolveEnvTemplate } from './config.js';
import { formatComplianceAuditCsv, type KezarEngine } from './engine.js';
import { runAutopilotTriage } from './autopilot.js';
import { attachWebhookNotifier } from './notifier.js';
import {
  handleSlackInteraction,
  verifySlackSignature,
  type SlackInteractionPayload,
} from './slack.js';
import {
  KezarError,
  type ActorIdentity,
  type ConnectorName,
  type SessionStatus,
  type KezarConfig,
} from './types.js';

const MAX_JSON_BODY_BYTES = 1_048_576; // 1 MB

export interface StartDaemonOptions {
  tokenPath?: string;
  uiDistDir?: string;
}

export interface RunningDaemon {
  apiUrl: string;
  uiUrl: string;
  tokenPath: string;
  token: string;
  close(): Promise<void>;
}

function tokensEqual(provided: unknown, expected: string): boolean {
  if (typeof provided !== 'string') return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function safeDecode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw new KezarError('INVALID_URI', 'Malformed URI component', 400);
  }
}

async function readRawBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.byteLength;
    if (totalBytes > MAX_JSON_BODY_BYTES) {
      throw new KezarError('PAYLOAD_TOO_LARGE', 'Request body exceeds 1 MB limit', 413);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const text = (await readRawBody(req)).trim();
  if (!text) return {};
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new KezarError('INVALID_JSON', 'Request body must be a JSON object', 400);
    }
    return parsed as Record<string, unknown>;
  } catch (err) {
    if (err instanceof KezarError) throw err;
    throw new KezarError('INVALID_JSON', 'Invalid JSON request body', 400);
  }
}

function sendJson(
  res: ServerResponse,
  statusCode: number,
  body: unknown,
  corsOrigin?: string,
  scrub?: (v: unknown) => unknown,
): void {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  };
  if (corsOrigin) {
    headers['Access-Control-Allow-Origin'] = corsOrigin;
    headers['Vary'] = 'Origin';
  }
  const safeBody = scrub ? scrub(body) : body;
  res.writeHead(statusCode, headers);
  res.end(JSON.stringify(safeBody));
}

function defaultFallbackHtml(): string {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Kezar — Action PRs</title>
  </head>
  <body>
    <div id="root">Kezar UI bundle not built yet. Run pnpm build.</div>
  </body>
</html>`;
}

export async function startDaemon(
  engine: KezarEngine,
  config: KezarConfig,
  options: StartDaemonOptions = {},
): Promise<RunningDaemon> {
  const bindHost = config.security.bind_host;
  engine.recoverStaleCommittingSessions();
  const tokenPath =
    options.tokenPath ?? path.join(os.homedir(), '.kezar', 'daemon.token');
  mkdirSync(path.dirname(path.resolve(tokenPath)), { recursive: true });
  const token = randomBytes(24).toString('hex');
  writeFileSync(tokenPath, `${token}\n`, { mode: 0o600 });

  // Build token -> ActorIdentity resolver (local daemon token + optional team agent/reviewer tokens)
  const teamIdentities: Array<{ secret: string; actor: ActorIdentity }> = [];
  if (config.team?.enabled) {
    for (const agent of config.team.agents) {
      const resolved = resolveEnvTemplate(agent.token).value.trim();
      if (resolved) {
        teamIdentities.push({
          secret: resolved,
          actor: { type: 'agent', id: agent.id, label: agent.label },
        });
      }
    }
    for (const rev of config.team.reviewers) {
      const resolved = resolveEnvTemplate(rev.token).value.trim();
      if (resolved) {
        teamIdentities.push({
          secret: resolved,
          actor: {
            type: 'human',
            id: rev.id,
            label: rev.name || rev.email,
            role: rev.role,
          },
        });
      }
    }
  }

  const resolveActor = (candidate: unknown): ActorIdentity | null => {
    if (tokensEqual(candidate, token)) {
      return { type: 'system', id: 'local_daemon', label: 'Local Operator', role: 'admin' };
    }
    for (const entry of teamIdentities) {
      if (tokensEqual(candidate, entry.secret)) {
        return entry.actor;
      }
    }
    return null;
  };

  const formatHost = (h: string): string => (h.includes(':') ? `[${h}]` : h);
  let apiPort = config.security.daemon_port;
  let uiPort = config.security.ui_port;
  let apiUrl = `http://${formatHost(bindHost)}:${apiPort}`;
  let uiUrl = `http://${formatHost(bindHost)}:${uiPort}`;

  const allowedOrigins = (): Set<string> => {
    const set = new Set<string>([uiUrl]);
    if (bindHost === '127.0.0.1' || bindHost === '::1') {
      set.add(`http://localhost:${uiPort}`);
    }
    return set;
  };

  const allowedUiHosts = (): Set<string> => {
    const set = new Set<string>([`${formatHost(bindHost)}:${uiPort}`.toLowerCase()]);
    if (bindHost === '127.0.0.1' || bindHost === '::1') {
      set.add(`localhost:${uiPort}`);
    } else if (bindHost === 'localhost') {
      set.add(`127.0.0.1:${uiPort}`);
    }
    return set;
  };

  const allowedApiHosts = (): Set<string> => {
    const set = new Set<string>([`${formatHost(bindHost)}:${apiPort}`.toLowerCase()]);
    if (bindHost === '127.0.0.1' || bindHost === '::1') {
      set.add(`localhost:${apiPort}`);
    } else if (bindHost === 'localhost') {
      set.add(`127.0.0.1:${apiPort}`);
    }
    return set;
  };

  const replyJson = (
    res: ServerResponse,
    statusCode: number,
    body: unknown,
    corsOrigin?: string,
  ): void => sendJson(res, statusCode, body, corsOrigin, (v) => engine.scrubValue(v));

  const sseClients = new Set<ServerResponse>();
  const unsubscribe = engine.onEvent((evt) => {
    const data = `event: ${evt.type}\ndata: ${JSON.stringify(engine.scrubValue(evt))}\n\n`;
    for (const client of sseClients) {
      try {
        client.write(data);
      } catch {
        sseClients.delete(client);
      }
    }
  });
  const unsubscribeNotifier = attachWebhookNotifier(engine, config, () => uiUrl);

  const apiServer: Server = createServer(async (req, res) => {
    const method = req.method ?? 'GET';
    const rawUrl = req.url ?? '/';
    const pathname = new URL(rawUrl, 'http://127.0.0.1').pathname;
    const isHmacWebhookRoute =
      method === 'POST' &&
      (pathname === '/v1/integrations/slack/interact' ||
        pathname === '/v1/integrations/slack/events');

    const hostHeader = req.headers.host;
    if (!isHmacWebhookRoute && hostHeader && !allowedApiHosts().has(hostHeader.toLowerCase())) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Forbidden Host');
      return;
    }

    const originHeader = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
    const origins = allowedOrigins();
    const corsOrigin = originHeader && origins.has(originHeader) ? originHeader : undefined;

    if (method === 'OPTIONS') {
      if (originHeader && !origins.has(originHeader)) {
        res.writeHead(403);
        res.end();
        return;
      }
      res.writeHead(204, {
        ...(corsOrigin ? { 'Access-Control-Allow-Origin': corsOrigin } : {}),
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, X-Kezar-Token',
        Vary: 'Origin',
      });
      res.end();
      return;
    }

    try {
      if (method === 'GET' && pathname === '/v1/health') {
        replyJson(res, 200, { ok: true, api_url: apiUrl, ui_url: uiUrl }, corsOrigin);
        return;
      }

      // Slack Interactive Approvals webhook (authenticated via HMAC-SHA256 X-Slack-Signature)
      if (method === 'POST' && pathname === '/v1/integrations/slack/interact') {
        const rawSecret = config.notifications.slack_signing_secret;
        const signingSecret = rawSecret ? resolveEnvTemplate(rawSecret).value.trim() : '';
        if (!signingSecret) {
          replyJson(
            res,
            404,
            { error: 'SLACK_NOT_CONFIGURED', message: 'Slack signing secret is not configured.' },
            corsOrigin,
          );
          return;
        }
        const rawBody = await readRawBody(req);
        const tsHeader =
          typeof req.headers['x-slack-request-timestamp'] === 'string'
            ? req.headers['x-slack-request-timestamp']
            : undefined;
        const sigHeader =
          typeof req.headers['x-slack-signature'] === 'string'
            ? req.headers['x-slack-signature']
            : undefined;
        if (!verifySlackSignature(rawBody, tsHeader, sigHeader, signingSecret)) {
          replyJson(
            res,
            403,
            { error: 'INVALID_SLACK_SIGNATURE', message: 'Invalid or expired Slack signature.' },
            corsOrigin,
          );
          return;
        }
        const contentType = String(req.headers['content-type'] ?? '');
        let payloadObj: SlackInteractionPayload;
        try {
          if (contentType.includes('application/x-www-form-urlencoded')) {
            const params = new URLSearchParams(rawBody);
            payloadObj = JSON.parse(params.get('payload') ?? '{}') as SlackInteractionPayload;
          } else {
            payloadObj = JSON.parse(rawBody) as SlackInteractionPayload;
          }
        } catch {
          throw new KezarError('INVALID_SLACK_PAYLOAD', 'Malformed Slack interaction payload.', 400);
        }
        const reply = await handleSlackInteraction(payloadObj, engine, config, uiUrl);
        if (
          typeof payloadObj.response_url === 'string' &&
          payloadObj.response_url.startsWith('https://hooks.slack.com/')
        ) {
          void fetch(payloadObj.response_url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(reply),
            signal: AbortSignal.timeout(5_000),
          }).catch(() => {});
        }
        replyJson(res, 200, reply, corsOrigin);
        return;
      }

      // Slack Events API webhook (url_verification + inbound #support message triage)
      if (method === 'POST' && pathname === '/v1/integrations/slack/events') {
        const rawSecret = config.notifications.slack_signing_secret;
        const signingSecret = rawSecret ? resolveEnvTemplate(rawSecret).value.trim() : '';
        if (!signingSecret) {
          replyJson(
            res,
            404,
            { error: 'SLACK_NOT_CONFIGURED', message: 'Slack signing secret is not configured.' },
            corsOrigin,
          );
          return;
        }
        const rawBody = await readRawBody(req);
        const tsHeader =
          typeof req.headers['x-slack-request-timestamp'] === 'string'
            ? req.headers['x-slack-request-timestamp']
            : undefined;
        const sigHeader =
          typeof req.headers['x-slack-signature'] === 'string'
            ? req.headers['x-slack-signature']
            : undefined;
        if (!verifySlackSignature(rawBody, tsHeader, sigHeader, signingSecret)) {
          replyJson(
            res,
            403,
            { error: 'INVALID_SLACK_SIGNATURE', message: 'Invalid or expired Slack signature.' },
            corsOrigin,
          );
          return;
        }
        const evtBody = JSON.parse(rawBody || '{}') as {
          type?: string;
          challenge?: string;
          event?: { type?: string; text?: string; user?: string; channel?: string; bot_id?: string };
        };
        if (evtBody.type === 'url_verification' && typeof evtBody.challenge === 'string') {
          replyJson(res, 200, { challenge: evtBody.challenge }, corsOrigin);
          return;
        }
        if (
          evtBody.type === 'event_callback' &&
          evtBody.event &&
          !evtBody.event.bot_id &&
          typeof evtBody.event.text === 'string' &&
          evtBody.event.text.trim()
        ) {
          const result = await runAutopilotTriage(
            engine,
            {
              source: 'slack',
              from: evtBody.event.user,
              channel: evtBody.event.channel,
              body: evtBody.event.text,
            },
            uiUrl,
          );
          replyJson(res, 200, { ok: true, autopilot: result }, corsOrigin);
          return;
        }
        replyJson(res, 200, { ok: true, ignored: true }, corsOrigin);
        return;
      }

      // All non-health routes enforce Origin (when present) and X-Kezar-Token
      // (SSE EventSource also accepts ?token= because browsers cannot set custom headers on EventSource)
      if (originHeader && !origins.has(originHeader)) {
        replyJson(
          res,
          403,
          { error: 'FORBIDDEN_ORIGIN', message: 'Disallowed Origin header' },
          corsOrigin,
        );
        return;
      }

      const reqUrl = new URL(rawUrl, 'http://127.0.0.1');
      const headerToken = req.headers['x-kezar-token'];
      const queryToken =
        method === 'GET' && pathname === '/v1/events' ? reqUrl.searchParams.get('token') : null;
      const actor = resolveActor(headerToken) ?? resolveActor(queryToken);
      if (!actor) {
        replyJson(
          res,
          403,
          { error: 'FORBIDDEN', message: 'Missing or invalid X-Kezar-Token' },
          corsOrigin,
        );
        return;
      }

      if (method === 'GET' && pathname === '/v1/me') {
        replyJson(res, 200, { actor }, corsOrigin);
        return;
      }

      if (method === 'GET' && pathname === '/v1/config/summary') {
        replyJson(res, 200, engine.getConfigSummary(), corsOrigin);
        return;
      }

      if (method === 'GET' && pathname === '/v1/stats') {
        replyJson(res, 200, engine.getGovernanceStats(), corsOrigin);
        return;
      }

      if (method === 'GET' && pathname === '/v1/audit/export') {
        if (actor.type === 'agent') {
          replyJson(
            res,
            403,
            { error: 'INSUFFICIENT_SCOPE', message: 'Agent keys cannot export compliance audit logs.' },
            corsOrigin,
          );
          return;
        }
        const format = (reqUrl.searchParams.get('format') ?? 'json').toLowerCase();
        const statusParam = reqUrl.searchParams.get('status') ?? undefined;
        const sinceParam = reqUrl.searchParams.get('since') ?? undefined;
        const untilParam = reqUrl.searchParams.get('until') ?? undefined;
        const limitParam = reqUrl.searchParams.get('limit');
        const limit = limitParam ? Number(limitParam) : undefined;
        const bundle = engine.exportComplianceAudit({
          status: statusParam as SessionStatus | undefined,
          since: sinceParam,
          until: untilParam,
          limit: Number.isFinite(limit) && (limit as number) > 0 ? limit : undefined,
        });
        const dateTag = new Date().toISOString().slice(0, 10);
        if (format === 'csv') {
          const csv = formatComplianceAuditCsv(bundle);
          res.writeHead(200, {
            'Content-Type': 'text/csv; charset=utf-8',
            'Content-Disposition': `attachment; filename="kezar-audit-${dateTag}.csv"`,
            'X-Kezar-Bundle-SHA256': bundle.bundle_sha256,
            ...(corsOrigin ? { 'Access-Control-Allow-Origin': corsOrigin, Vary: 'Origin' } : {}),
            'Access-Control-Expose-Headers': 'X-Kezar-Bundle-SHA256',
          });
          res.end(csv);
          return;
        }
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Disposition': `attachment; filename="kezar-audit-${dateTag}.json"`,
          'X-Kezar-Bundle-SHA256': bundle.bundle_sha256,
          ...(corsOrigin ? { 'Access-Control-Allow-Origin': corsOrigin, Vary: 'Origin' } : {}),
          'Access-Control-Expose-Headers': 'X-Kezar-Bundle-SHA256',
        });
        res.end(JSON.stringify(bundle, null, 2));
        return;
      }

      if (method === 'GET' && pathname === '/v1/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
          ...(corsOrigin ? { 'Access-Control-Allow-Origin': corsOrigin } : {}),
        });
        res.write(': connected\n\n');
        sseClients.add(res);
        req.on('close', () => {
          sseClients.delete(res);
        });
        return;
      }

      if (method === 'GET' && pathname === '/v1/sessions') {
        const statusParam = reqUrl.searchParams.get('status') ?? undefined;
        const qParam = reqUrl.searchParams.get('q') ?? undefined;
        const limitParam = reqUrl.searchParams.get('limit');
        const offsetParam = reqUrl.searchParams.get('offset');
        const limit = limitParam ? Number(limitParam) : undefined;
        const offset = offsetParam ? Number(offsetParam) : undefined;
        replyJson(
          res,
          200,
          {
            sessions: engine.listSessions({
              status: statusParam as SessionStatus | undefined,
              q: qParam,
              limit: Number.isFinite(limit) && (limit as number) > 0 ? limit : undefined,
              offset: Number.isFinite(offset) && (offset as number) >= 0 ? offset : undefined,
            }),
            mode: config.mode,
          },
          corsOrigin,
        );
        return;
      }

      const detailMatch = /^\/v1\/sessions\/([^/]+)$/.exec(pathname);
      if (method === 'GET' && detailMatch) {
        const detail = engine.getSessionDetail(safeDecode(detailMatch[1]));
        replyJson(res, 200, detail, corsOrigin);
        return;
      }

      // Mutating POST routes
      if (method === 'POST') {
        if (actor.type === 'human' && actor.role === 'viewer') {
          replyJson(
            res,
            403,
            { error: 'INSUFFICIENT_SCOPE', message: 'Viewer role is read-only.' },
            corsOrigin,
          );
          return;
        }

        if (pathname === '/v1/triggers/inbound' || pathname === '/v1/integrations/email/inbound') {
          const body = await readJsonBody(req);
          const isEmailRoute = pathname === '/v1/integrations/email/inbound';
          const source = isEmailRoute
            ? 'email'
            : ((['email', 'slack', 'webhook', 'manual'].includes(String(body.source))
                ? String(body.source)
                : 'webhook') as 'email' | 'slack' | 'webhook' | 'manual');
          const result = await runAutopilotTriage(
            engine,
            {
              source,
              from: typeof body.from === 'string' ? body.from : undefined,
              subject: typeof body.subject === 'string' ? body.subject : undefined,
              body: String(body.body ?? body.text ?? ''),
              channel: typeof body.channel === 'string' ? body.channel : undefined,
              ticket_id: typeof body.ticket_id === 'string' ? body.ticket_id : undefined,
            },
            uiUrl,
          );
          replyJson(res, 201, result, corsOrigin);
          return;
        }

        if (pathname === '/v1/sessions') {
          const body = await readJsonBody(req);
          const session = engine.createSession(
            typeof body.title === 'string' && body.title.trim()
              ? body.title.trim()
              : 'Untitled Action PR',
            actor,
          );
          replyJson(
            res,
            201,
            {
              session_id: session.id,
              status: session.status,
              review_url: `${uiUrl}/prs/${session.id}`,
              session,
            },
            corsOrigin,
          );
          return;
        }

        const editMatch = /^\/v1\/sessions\/([^/]+)\/ops\/([^/]+)\/edit$/.exec(pathname);
        if (editMatch) {
          if (actor.type === 'agent') {
            replyJson(
              res,
              403,
              { error: 'INSUFFICIENT_SCOPE', message: 'Agent keys cannot edit submitted Action PRs.' },
              corsOrigin,
            );
            return;
          }
          const sessionId = safeDecode(editMatch[1]);
          const opId = safeDecode(editMatch[2]);
          const body = await readJsonBody(req);
          const detail = await engine.editOp(sessionId, opId, body, actor);
          replyJson(res, 200, detail, corsOrigin);
          return;
        }

        const actionMatch =
          /^\/v1\/sessions\/([^/]+)\/(invoke|submit|approve|rebase|merge|reject|title|check-occ)$/.exec(
            pathname,
          );
        if (actionMatch) {
          const sessionId = safeDecode(actionMatch[1]);
          const action = actionMatch[2];
          if (action === 'title') {
            const body = await readJsonBody(req);
            const updated = await engine.renameSession(sessionId, String(body.title ?? ''));
            replyJson(res, 200, { session: updated }, corsOrigin);
            return;
          }
          if (action === 'invoke') {
            const body = await readJsonBody(req);
            const result = await engine.invoke(
              sessionId,
              body.connector as ConnectorName,
              String(body.tool_name ?? ''),
              (body.input && typeof body.input === 'object' ? body.input : {}) as Record<
                string,
                unknown
              >,
              actor,
            );
            replyJson(res, 200, result, corsOrigin);
            return;
          }
          if (action === 'submit') {
            const body = await readJsonBody(req);
            const result = await engine.submit(
              sessionId,
              String(body.title ?? ''),
              String(body.summary ?? ''),
              actor,
            );
            replyJson(
              res,
              200,
              {
                ...result,
                review_url: `${uiUrl}/prs/${sessionId}`,
              },
              corsOrigin,
            );
            return;
          }
          if (action === 'check-occ') {
            const result = await engine.checkConflicts(sessionId);
            replyJson(res, 200, result, corsOrigin);
            return;
          }
          if (action === 'approve') {
            const body = await readJsonBody(req).catch(() => ({} as Record<string, unknown>));
            const expectedPlanHash =
              typeof body.expected_plan_hash === 'string' && body.expected_plan_hash.trim()
                ? body.expected_plan_hash.trim()
                : undefined;
            const detail = await engine.approve(sessionId, actor, expectedPlanHash);
            replyJson(res, 200, detail, corsOrigin);
            return;
          }
          if (action === 'rebase') {
            if (actor.type === 'agent') {
              replyJson(
                res,
                403,
                { error: 'INSUFFICIENT_SCOPE', message: 'Agent keys cannot rebase conflicted Action PRs.' },
                corsOrigin,
              );
              return;
            }
            const detail = await engine.rebase(sessionId, actor);
            replyJson(res, 200, detail, corsOrigin);
            return;
          }
          if (action === 'merge') {
            const body = await readJsonBody(req).catch(() => ({} as Record<string, unknown>));
            const expectedPlanHash =
              typeof body.expected_plan_hash === 'string' && body.expected_plan_hash.trim()
                ? body.expected_plan_hash.trim()
                : undefined;
            const detail = await engine.merge(sessionId, actor, expectedPlanHash);
            replyJson(res, 200, detail, corsOrigin);
            return;
          }
          if (action === 'reject') {
            const detail = await engine.reject(sessionId, actor);
            replyJson(res, 200, detail, corsOrigin);
            return;
          }
        }
      }

      replyJson(res, 404, { error: 'NOT_FOUND', message: `No route for ${method} ${pathname}` }, corsOrigin);
    } catch (err) {
      if (err instanceof KezarError) {
        sendJson(
          res,
          err.statusCode,
          {
            error: err.code,
            message: engine.scrub(err.message),
            details: err.details !== undefined ? engine.scrubValue(err.details) : undefined,
          },
          corsOrigin,
        );
        return;
      }
      sendJson(
        res,
        500,
        { error: 'INTERNAL_ERROR', message: engine.scrub((err as Error).message) },
        corsOrigin,
      );
    }
  });

  const uiDistDir = options.uiDistDir ?? path.resolve(process.cwd(), 'packages', 'ui', 'dist');

  const uiServer: Server = createServer((req, res) => {
    const hostHeader = req.headers.host;
    if (hostHeader && !allowedUiHosts().has(hostHeader.toLowerCase())) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Forbidden Host');
      return;
    }

    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    if (pathname === '/app.js' || pathname === '/app.css') {
      const assetPath = path.join(uiDistDir, pathname.slice(1));
      if (existsSync(assetPath)) {
        res.writeHead(200, {
          'Content-Type':
            pathname.endsWith('.js')
              ? 'application/javascript; charset=utf-8'
              : 'text/css; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Frame-Options': 'DENY',
          'Content-Security-Policy': "frame-ancestors 'none'",
        });
        res.end(readFileSync(assetPath));
        return;
      }
      res.writeHead(404);
      res.end('Asset not found');
      return;
    }

    const indexPath = path.join(uiDistDir, 'index.html');
    let html = existsSync(indexPath) ? readFileSync(indexPath, 'utf8') : defaultFallbackHtml();
    const bootstrap = `<script>window.__KEZAR_TOKEN__=${JSON.stringify(token)};window.__KEZAR_API__=${JSON.stringify(apiUrl)};</script>`;
    if (html.includes('</head>')) {
      html = html.replace('</head>', () => `  ${bootstrap}\n  </head>`);
    } else {
      html = `${bootstrap}\n${html}`;
    }
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Frame-Options': 'DENY',
      'Content-Security-Policy': "frame-ancestors 'none'",
    });
    res.end(html);
  });

  await new Promise<void>((resolve, reject) => {
    apiServer.once('error', reject);
    apiServer.listen(apiPort, bindHost, () => {
      apiPort = (apiServer.address() as AddressInfo).port;
      apiUrl = `http://${formatHost(bindHost)}:${apiPort}`;
      resolve();
    });
  });

  try {
    await new Promise<void>((resolve, reject) => {
      uiServer.once('error', reject);
      uiServer.listen(uiPort, bindHost, () => {
        uiPort = (uiServer.address() as AddressInfo).port;
        uiUrl = `http://${formatHost(bindHost)}:${uiPort}`;
        resolve();
      });
    });
  } catch (err) {
    unsubscribe();
    unsubscribeNotifier();
    await new Promise<void>((resolve) => apiServer.close(() => resolve()));
    throw err;
  }

  return {
    apiUrl,
    uiUrl,
    tokenPath,
    token,
    async close() {
      unsubscribe();
      unsubscribeNotifier();
      for (const client of sseClients) {
        try {
          client.end();
        } catch {
          // ignore
        }
      }
      sseClients.clear();
      await Promise.all([
        new Promise<void>((resolve) => apiServer.close(() => resolve())),
        new Promise<void>((resolve) => uiServer.close(() => resolve())),
      ]);
    },
  };
}
