import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Ledger } from '../ledger.js';
import { loadConfig } from '../config.js';
import { KezarEngine } from '../engine.js';
import { startDaemon } from '../server.js';
import type { Connector, ConnectorName } from '../types.js';
import { EmailConnector, MockStripeBackend, StripeConnector } from '../../../connectors/src/index.js';

describe('Kezar HTTP/SSE Daemon', () => {
  it('enforces X-Kezar-Token and Origin on mutating POST routes and scrubs secrets', async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'sg-srv-'));
    const tokenPath = path.join(tmpDir, 'daemon.token');
    const ledger = new Ledger(':memory:');
    const config = loadConfig(path.resolve(process.cwd(), 'kezar.yaml'));
    config.security.daemon_port = 0;
    config.security.ui_port = 0;

    const stripeBackend = new MockStripeBackend();
    stripeBackend.seedCustomer({ id: 'cus_1', email: 'alice@acme.io', name: 'Alice', metadata: {} });
    const stripe = new StripeConnector(stripeBackend);
    const email = new EmailConnector(ledger, { mode: 'sink' });
    const connectors = new Map<ConnectorName, Connector>([
      ['stripe', stripe],
      ['email', email],
    ]);

    const secretVal = 'sk_test_super_secret_token_999';
    const engine = new KezarEngine(ledger, config, connectors, [secretVal]);
    const daemon = await startDaemon(engine, config, { tokenPath });

    try {
      const token = readFileSync(tokenPath, 'utf8').trim();
      assert.ok(token.length >= 32);

      // Create + submit a session with valid token
      const createResp = await fetch(`${daemon.apiUrl}/v1/sessions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Kezar-Token': token,
        },
        body: JSON.stringify({ title: 'Server auth test' }),
      });
      assert.equal(createResp.status, 201);
      const created = (await createResp.json()) as { session_id: string };

      await fetch(`${daemon.apiUrl}/v1/sessions/${created.session_id}/submit`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Kezar-Token': token,
        },
        body: JSON.stringify({ title: 'Auth check', summary: 'Ready' }),
      });

      // Missing token -> 403
      const noTok = await fetch(`${daemon.apiUrl}/v1/sessions/${created.session_id}/merge`, {
        method: 'POST',
      });
      assert.equal(noTok.status, 403);

      // Disallowed Origin -> 403 even with valid token
      const evilOrigin = await fetch(`${daemon.apiUrl}/v1/sessions/${created.session_id}/merge`, {
        method: 'POST',
        headers: {
          'X-Kezar-Token': token,
          Origin: 'https://evil.example.com',
        },
      });
      assert.equal(evilOrigin.status, 403);

      // Valid token + UI origin -> 200
      const okMerge = await fetch(`${daemon.apiUrl}/v1/sessions/${created.session_id}/merge`, {
        method: 'POST',
        headers: {
          'X-Kezar-Token': token,
          Origin: daemon.uiUrl,
        },
      });
      assert.equal(okMerge.status, 200);
      const merged = (await okMerge.json()) as { session: { status: string } };
      assert.equal(merged.session.status, 'MERGED');

      // Secret scrubbing check on error responses
      const scrubResp = await fetch(`${daemon.apiUrl}/v1/sessions/${created.session_id}/invoke`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Kezar-Token': token,
        },
        body: JSON.stringify({
          connector: 'stripe',
          tool_name: 'stripe_get_customer',
          input: { customer_id: secretVal },
        }),
      });
      const errText = await scrubResp.text();
      assert.ok(!errText.includes(secretVal), 'Error payload must scrub configured secrets');

      // UI server Host header DNS-rebinding guard + security headers (use node:http since fetch ignores custom Host)
      const uiUrlObj = new URL(daemon.uiUrl);
      const badHostStatus = await new Promise<number>((resolve, reject) => {
        const req = http.request(
          {
            hostname: uiUrlObj.hostname,
            port: Number(uiUrlObj.port),
            path: '/',
            method: 'GET',
            headers: { Host: `evil.com:${uiUrlObj.port}` },
          },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        );
        req.on('error', reject);
        req.end();
      });
      assert.equal(badHostStatus, 403);

      const okUi = await fetch(daemon.uiUrl);
      assert.equal(okUi.status, 200);
      assert.equal(okUi.headers.get('x-frame-options'), 'DENY');
      assert.ok((okUi.headers.get('content-security-policy') ?? '').includes("frame-ancestors 'none'"));
    } finally {
      await daemon.close();
      ledger.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('formats IPv6 ::1 bind_host URLs with brackets cleanly', async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'sg-srv6-'));
    const tokenPath = path.join(tmpDir, 'daemon.token');
    const ledger = new Ledger(':memory:');
    const config = loadConfig(path.resolve(process.cwd(), 'kezar.yaml'));
    config.security.bind_host = '::1';
    config.security.daemon_port = 0;
    config.security.ui_port = 0;

    const engine = new KezarEngine(ledger, config, new Map());
    let daemon;
    try {
      daemon = await startDaemon(engine, config, { tokenPath });
      assert.ok(daemon.apiUrl.startsWith('http://[::1]:'));
      assert.ok(daemon.uiUrl.startsWith('http://[::1]:'));
      const health = await fetch(`${daemon.apiUrl}/v1/health`);
      assert.equal(health.status, 200);
    } finally {
      await daemon?.close();
      ledger.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('awaits POST /reject, enforces 1MB payload cap, handles malformed URIs, and serves new endpoints', async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'sg-srv-new-'));
    const tokenPath = path.join(tmpDir, 'daemon.token');
    const ledger = new Ledger(':memory:');
    const config = loadConfig(path.resolve(process.cwd(), 'kezar.yaml'));
    config.security.daemon_port = 0;
    config.security.ui_port = 0;

    const email = new EmailConnector(ledger, { mode: 'sink' });
    const engine = new KezarEngine(
      ledger,
      config,
      new Map<ConnectorName, Connector>([['email', email]]),
    );
    const daemon = await startDaemon(engine, config, { tokenPath });

    try {
      const token = readFileSync(tokenPath, 'utf8').trim();

      // Unauthenticated GET /v1/sessions, /v1/config/summary, /v1/events -> 403
      const unauthSessions = await fetch(`${daemon.apiUrl}/v1/sessions`);
      assert.equal(unauthSessions.status, 403);
      const unauthCfg = await fetch(`${daemon.apiUrl}/v1/config/summary`);
      assert.equal(unauthCfg.status, 403);
      const unauthEvents = await fetch(`${daemon.apiUrl}/v1/events`);
      assert.equal(unauthEvents.status, 403);

      // Authenticated GET /v1/config/summary -> 200
      const cfgRes = await fetch(`${daemon.apiUrl}/v1/config/summary`, {
        headers: { 'X-Kezar-Token': token },
      });
      assert.equal(cfgRes.status, 200);
      const cfgBody = (await cfgRes.json()) as { mode: string; connectors: { http: { enabled: boolean } } };
      assert.equal(cfgBody.mode, 'review_required');
      assert.equal(cfgBody.connectors.http.enabled, false);

      // Authenticated SSE /v1/events?token=... -> 200
      const sseController = new AbortController();
      const sseRes = await fetch(`${daemon.apiUrl}/v1/events?token=${encodeURIComponent(token)}`, {
        signal: sseController.signal,
      });
      assert.equal(sseRes.status, 200);
      sseController.abort();

      // Malformed URI -> 400 (not 500)
      const badUri = await fetch(`${daemon.apiUrl}/v1/sessions/%E0%A4%A`, {
        headers: { 'X-Kezar-Token': token },
      });
      assert.equal(badUri.status, 400);

      // Payload > 1 MB -> 413
      const huge = 'x'.repeat(1_100_000);
      const tooBig = await fetch(`${daemon.apiUrl}/v1/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Kezar-Token': token },
        body: JSON.stringify({ title: huge }),
      });
      assert.equal(tooBig.status, 413);

      // Create + invoke email + submit + edit + check-occ + reject
      const createRes = await fetch(`${daemon.apiUrl}/v1/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Kezar-Token': token },
        body: JSON.stringify({ title: 'Reject regression test' }),
      });
      const { session_id } = (await createRes.json()) as { session_id: string };

      const invRes = await fetch(`${daemon.apiUrl}/v1/sessions/${session_id}/invoke`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Kezar-Token': token },
        body: JSON.stringify({
          connector: 'email',
          tool_name: 'email_send',
          input: { to: 'alice@acme.io', subject: 'Hello', body_text: 'Original text' },
        }),
      });
      const { op } = (await invRes.json()) as { op: { id: string } };

      await fetch(`${daemon.apiUrl}/v1/sessions/${session_id}/submit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Kezar-Token': token },
        body: JSON.stringify({ title: 'Reject regression test', summary: 'Ready' }),
      });

      const editRes = await fetch(`${daemon.apiUrl}/v1/sessions/${session_id}/ops/${op.id}/edit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Kezar-Token': token },
        body: JSON.stringify({ body_text: 'Edited text' }),
      });
      assert.equal(editRes.status, 200);
      const editedDetail = (await editRes.json()) as { ops: Array<{ input_json: { body_text: string } }> };
      assert.equal(editedDetail.ops[0].input_json.body_text, 'Edited text');

      const occRes = await fetch(`${daemon.apiUrl}/v1/sessions/${session_id}/check-occ`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Kezar-Token': token },
      });
      assert.equal(occRes.status, 200);
      const occBody = (await occRes.json()) as { conflicts: unknown[] };
      assert.equal(occBody.conflicts.length, 0);

      // Verify POST /reject returns full SessionDetail (awaited!)
      const rejRes = await fetch(`${daemon.apiUrl}/v1/sessions/${session_id}/reject`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Kezar-Token': token },
      });
      assert.equal(rejRes.status, 200);
      const rejected = (await rejRes.json()) as { session: { status: string } };
      assert.equal(rejected.session.status, 'REJECTED');

      // apiServer enforces Host header DNS-rebinding guard on GET routes too
      const apiUrlObj = new URL(daemon.apiUrl);
      const badApiHostStatus = await new Promise<number>((resolve, reject) => {
        const req = http.request(
          {
            hostname: apiUrlObj.hostname,
            port: Number(apiUrlObj.port),
            path: '/v1/sessions',
            method: 'GET',
            headers: { Host: `evil.com:${apiUrlObj.port}` },
          },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        );
        req.on('error', reject);
        req.end();
      });
      assert.equal(badApiHostStatus, 403);
    } finally {
      await daemon.close();
      ledger.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('recovers orphaned COMMITTING sessions as PARTIAL_FAILURE on daemon startup', async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'sg-srv-crash-'));
    const tokenPath = path.join(tmpDir, 'daemon.token');
    const ledger = new Ledger(':memory:');
    const config = loadConfig(path.resolve(process.cwd(), 'kezar.yaml'));
    config.security.daemon_port = 0;
    config.security.ui_port = 0;

    // Simulate a session left in COMMITTING when the previous daemon crashed
    const sess = ledger.createSession('Interrupted merge');
    ledger.updateSessionStatus(sess.id, 'COMMITTING');

    const engine = new KezarEngine(ledger, config, new Map());
    const daemon = await startDaemon(engine, config, { tokenPath });
    try {
      const detail = engine.getSessionDetail(sess.id);
      assert.equal(detail.session.status, 'PARTIAL_FAILURE');
      const crashEvt = detail.audit_events.find(
        (e) => e.event_type === 'PR_PARTIAL_FAILURE' && typeof e.payload_json.recovered_at === 'string',
      );
      assert.ok(crashEvt, 'Expected crash-recovery PR_PARTIAL_FAILURE audit event');
    } finally {
      await daemon.close();
      ledger.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('exports tamper-evident compliance audit bundles (JSON & CSV) with SHA-256 digest and blocks agent tokens', async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'sg-srv-audit-'));
    const tokenPath = path.join(tmpDir, 'daemon.token');
    const ledger = new Ledger(':memory:');
    const config = loadConfig(path.resolve(process.cwd(), 'kezar.yaml'));
    config.security.daemon_port = 0;
    config.security.ui_port = 0;
    config.team = {
      enabled: true,
      allow_non_loopback: false,
      agents: [{ id: 'bot_1', label: 'Support Bot', token: 'agent_tok_secret_123' }],
      reviewers: [
        {
          id: 'rev_1',
          email: 'ceo@acme.io',
          name: 'CEO',
          role: 'admin',
          token: 'admin_tok_secret_456',
        },
      ],
      approvals: { min_approvals: 1, require_admin_for_r3_r4: true },
    };

    const connectors = new Map<ConnectorName, Connector>([
      ['email', new EmailConnector(ledger, { mode: 'sink' })],
    ]);
    const engine = new KezarEngine(ledger, config, connectors, ['sk_live_supersecret999']);
    const daemon = await startDaemon(engine, config, { tokenPath });

    try {
      const s = engine.createSession('Audit Export Test', {
        type: 'agent',
        id: 'bot_1',
        label: 'Support Bot',
      });
      await engine.invoke(s.id, 'email', 'email_send', {
        to: 'alice@acme.io',
        subject: 'Receipt',
        body_text: 'Ref key sk_live_supersecret999',
      });
      await engine.submit(s.id, 'Audit Export Test', 'Blocked secret test');

      // Agent token must be rejected from compliance export (403)
      const agentRes = await fetch(`${daemon.apiUrl}/v1/audit/export`, {
        headers: { 'X-Kezar-Token': 'agent_tok_secret_123' },
      });
      assert.equal(agentRes.status, 403);

      // Admin token gets JSON bundle with SHA-256 digest & scrubbed secrets
      const jsonRes = await fetch(`${daemon.apiUrl}/v1/audit/export?format=json`, {
        headers: { 'X-Kezar-Token': 'admin_tok_secret_456' },
      });
      assert.equal(jsonRes.status, 200);
      const bundleHeader = jsonRes.headers.get('x-kezar-bundle-sha256') ?? '';
      assert.ok(bundleHeader.startsWith('sha256:'));
      const rawJson = await jsonRes.text();
      assert.equal(rawJson.includes('sk_live_supersecret999'), false, 'Secrets must be scrubbed');
      const bundle = JSON.parse(rawJson) as {
        schema_version: string;
        bundle_sha256: string;
        summary: { total_sessions: number; blocked_count: number };
        sessions: Array<{ plan_hash: string }>;
      };
      assert.equal(bundle.schema_version, 'kezar.audit.v1');
      assert.equal(bundle.bundle_sha256, bundleHeader);
      assert.equal(bundle.summary.total_sessions, 1);
      assert.equal(bundle.summary.blocked_count, 1);
      assert.ok(bundle.sessions[0].plan_hash.startsWith('sha256:'));

      // CSV export has header + row + bundle checksum
      const csvRes = await fetch(`${daemon.apiUrl}/v1/audit/export?format=csv`, {
        headers: { 'X-Kezar-Token': 'admin_tok_secret_456' },
      });
      assert.equal(csvRes.status, 200);
      const csvText = await csvRes.text();
      assert.ok(csvText.startsWith('session_id,created_at,'));
      assert.ok(csvText.includes('Audit Export Test'));

      // GET /v1/stats returns GovernanceStats
      const statsRes = await fetch(`${daemon.apiUrl}/v1/stats`, {
        headers: { 'X-Kezar-Token': 'admin_tok_secret_456' },
      });
      assert.equal(statsRes.status, 200);
      const stats = (await statsRes.json()) as { total_sessions: number; blocked_count: number };
      assert.equal(stats.total_sessions, 1);
      assert.equal(stats.blocked_count, 1);
    } finally {
      await daemon.close();
      ledger.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
