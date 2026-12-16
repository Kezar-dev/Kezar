import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Ledger } from '../ledger.js';
import { loadConfig } from '../config.js';
import { KezarEngine } from '../engine.js';
import { startDaemon } from '../server.js';
import type { Connector, ConnectorName, SessionDetail } from '../types.js';
import {
  EmailConnector,
  HttpConnector,
  MockStripeBackend,
  PgliteExecutor,
  PostgresConnector,
  StripeConnector,
} from '../../../connectors/src/index.js';

describe('Team RBAC, Broader Inline Editing, and Conflict Rebase', () => {
  it('enforces scoped agent/viewer/reviewer/admin tokens, four-eyes approvals, and actor attribution', async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'sg-team-'));
    const tokenPath = path.join(tmpDir, 'daemon.token');
    const ledger = new Ledger(':memory:');
    const config = loadConfig(path.resolve(process.cwd(), 'kezar.yaml'));
    config.security.daemon_port = 0;
    config.security.ui_port = 0;
    config.team = {
      enabled: true,
      allow_non_loopback: false,
      agents: [{ id: 'agent_support', label: 'Support Bot', token: 'sg_agent_test_token_111' }],
      reviewers: [
        { id: 'u_view', email: 'view@acme.io', name: 'Vera Viewer', role: 'viewer', token: 'sg_viewer_token_222' },
        { id: 'u_rev', email: 'rev@acme.io', name: 'Rex Reviewer', role: 'reviewer', token: 'sg_reviewer_token_333' },
        { id: 'u_adm', email: 'adm@acme.io', name: 'Ada Admin', role: 'admin', token: 'sg_admin_token_444' },
      ],
      approvals: {
        min_approvals: 2,
        require_admin_for_r3_r4: true,
      },
    };

    const stripeBackend = new MockStripeBackend();
    stripeBackend.seedCharge({
      id: 'ch_team_1',
      customer: 'cus_1',
      amount: 10000,
      amount_refunded: 0,
      refunded: false,
      currency: 'usd',
      status: 'succeeded',
    });

    const connectors = new Map<ConnectorName, Connector>([
      ['stripe', new StripeConnector(stripeBackend)],
      ['email', new EmailConnector(ledger, { mode: 'sink' })],
    ]);
    const engine = new KezarEngine(ledger, config, connectors);
    const daemon = await startDaemon(engine, config, { tokenPath });

    const req = (method: 'GET' | 'POST', route: string, tok: string, body?: unknown) =>
      fetch(`${daemon.apiUrl}${route}`, {
        method,
        headers: {
          'X-Kezar-Token': tok,
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });

    try {
      // GET /v1/me identifies agent
      const meAgent = (await (await req('GET', '/v1/me', 'sg_agent_test_token_111')).json()) as {
        actor: { type: string; id: string };
      };
      assert.equal(meAgent.actor.type, 'agent');
      assert.equal(meAgent.actor.id, 'agent_support');

      // Agent creates session, stages R3 refund, submits PR
      const created = (await (
        await req('POST', '/v1/sessions', 'sg_agent_test_token_111', { title: 'Team refund' })
      ).json()) as { session_id: string };
      const sid = created.session_id;

      await req('POST', `/v1/sessions/${sid}/invoke`, 'sg_agent_test_token_111', {
        connector: 'stripe',
        tool_name: 'stripe_create_refund',
        input: { charge: 'ch_team_1', amount: 4000 },
      });
      await req('POST', `/v1/sessions/${sid}/submit`, 'sg_agent_test_token_111', {
        title: 'Refund $40',
        summary: 'Duplicate charge',
      });

      // Agent CANNOT merge, approve, or reject submitted PR -> 403
      assert.equal((await req('POST', `/v1/sessions/${sid}/merge`, 'sg_agent_test_token_111', {})).status, 403);
      assert.equal((await req('POST', `/v1/sessions/${sid}/approve`, 'sg_agent_test_token_111', {})).status, 403);
      assert.equal((await req('POST', `/v1/sessions/${sid}/reject`, 'sg_agent_test_token_111', {})).status, 403);

      // Viewer can read GET /v1/sessions/:id but CANNOT approve or merge -> 403
      assert.equal((await req('GET', `/v1/sessions/${sid}`, 'sg_viewer_token_222')).status, 200);
      assert.equal((await req('POST', `/v1/sessions/${sid}/approve`, 'sg_viewer_token_222', {})).status, 403);
      assert.equal((await req('POST', `/v1/sessions/${sid}/merge`, 'sg_viewer_token_222', {})).status, 403);

      // Reviewer CANNOT merge R3 PR when require_admin_for_r3_r4=true -> 403
      assert.equal((await req('POST', `/v1/sessions/${sid}/merge`, 'sg_reviewer_token_333', {})).status, 403);

      // Admin alone CANNOT merge when min_approvals=2 -> 409 APPROVALS_REQUIRED
      assert.equal((await req('POST', `/v1/sessions/${sid}/merge`, 'sg_admin_token_444', {})).status, 409);

      // Reviewer records approval -> now 1 approval
      const aprRes = await req('POST', `/v1/sessions/${sid}/approve`, 'sg_reviewer_token_333', {});
      assert.equal(aprRes.status, 200);
      const afterApr = (await aprRes.json()) as SessionDetail;
      assert.equal(afterApr.approvals.length, 1);
      assert.equal(afterApr.required_approvals, 2);
      assert.equal(afterApr.required_role, 'admin');

      // Now Admin merges (counts as 2nd distinct human approver) -> 200 MERGED!
      const mergeRes = await req('POST', `/v1/sessions/${sid}/merge`, 'sg_admin_token_444', {});
      assert.equal(mergeRes.status, 200);
      const merged = (await mergeRes.json()) as SessionDetail;
      assert.equal(merged.session.status, 'MERGED');
      assert.equal(merged.session.created_by?.id, 'agent_support');
      assert.equal(merged.session.resolved_by?.id, 'u_adm');
      assert.ok(merged.audit_events.some((e) => e.event_type === 'PR_APPROVED' && e.actor?.id === 'u_rev'));
      assert.ok(merged.audit_events.some((e) => e.event_type === 'PR_MERGED' && e.actor?.id === 'u_adm'));
    } finally {
      await daemon.close();
      ledger.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('supports inline editing of Stripe refunds & HTTP bodies, conflict rebasing, pagination, and multiline email block patterns', async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'sg-rebase-'));
    const tokenPath = path.join(tmpDir, 'daemon.token');
    let lastHttpBody: Record<string, unknown> | null = null;
    const mockApi = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      if (req.method === 'PATCH') {
        lastHttpBody = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 'tkt_1', status: lastHttpBody?.status ?? 'open' }));
    });
    await new Promise<void>((r) => mockApi.listen(0, '127.0.0.1', r));
    const apiBase = `http://127.0.0.1:${(mockApi.address() as { port: number }).port}`;

    const exec = new PgliteExecutor();
    await exec.exec(`
      CREATE TABLE subscriptions (id TEXT PRIMARY KEY, status TEXT NOT NULL, note TEXT);
      INSERT INTO subscriptions (id, status, note) VALUES ('sub_1', 'past_due', 'initial');
    `);
    const pg = new PostgresConnector(exec);
    await pg.init();

    const stripeBackend = new MockStripeBackend();
    stripeBackend.seedCharge({
      id: 'ch_edit_1',
      customer: 'cus_1',
      amount: 100000,
      amount_refunded: 0,
      refunded: false,
      currency: 'usd',
      status: 'succeeded',
    });

    const ledger = new Ledger(':memory:');
    const config = loadConfig(path.resolve(process.cwd(), 'kezar.yaml'));
    config.security.daemon_port = 0;
    config.security.ui_port = 0;
    config.connectors.email.block_patterns.push('^CONFIDENTIAL_HEADER');
    config.connectors.http = {
      enabled: true,
      allow_loopback: true,
      max_calls_per_session: 5,
      endpoints: [
        {
          name: 'patch_ticket',
          description: 'Patch ticket',
          method: 'PATCH',
          url: `${apiBase}/tickets/{{id}}`,
          read_before_url: `${apiBase}/tickets/{{id}}`,
          occ_fields: ['status'],
          reversibility_tier: 'R2',
          headers: {},
          require_approval: false,
        },
      ],
    };

    const connectors = new Map<ConnectorName, Connector>([
      ['postgres', pg],
      ['stripe', new StripeConnector(stripeBackend)],
      ['email', new EmailConnector(ledger, { mode: 'sink' })],
      ['http', new HttpConnector(config.connectors.http)],
    ]);
    const engine = new KezarEngine(ledger, config, connectors);
    const daemon = await startDaemon(engine, config, { tokenPath });

    try {
      // 1. Over-cap $600 refund -> BLOCKED_BY_POLICY -> inline edit to $400 + edit HTTP body -> unblocks & merges!
      const s1 = engine.createSession('Editable Stripe + HTTP PR');
      const rOp = await engine.invoke(s1.id, 'stripe', 'stripe_create_refund', {
        charge: 'ch_edit_1',
        amount: 60000,
      });
      const hOp = await engine.invoke(s1.id, 'http', 'http_call', {
        endpoint: 'patch_ticket',
        path_params: { id: 'tkt_1' },
        body: { status: 'closed_wrong' },
      });
      const sub1 = await engine.submit(s1.id, 'Over-cap refund', 'Needs trim');
      assert.equal(sub1.session.status, 'BLOCKED_BY_POLICY');

      const editedStripe = await engine.editOp(s1.id, rOp.op.id, { amount: 40000, reason: 'duplicate' });
      assert.equal(editedStripe.session.status, 'READY_FOR_REVIEW');
      await engine.editOp(s1.id, hOp.op.id, { body: { status: 'resolved_fixed' } });

      const merged1 = await engine.merge(s1.id);
      assert.equal(merged1.session.status, 'MERGED');
      assert.equal((await stripeBackend.getCharge('ch_edit_1')).amount_refunded, 40000);
      assert.deepEqual(lastHttpBody, { status: 'resolved_fixed' });

      // 2. OCC Conflict -> Rebase -> Merge succeeds!
      const s2 = engine.createSession('Rebase conflict PR');
      await engine.invoke(s2.id, 'postgres', 'pg_execute', {
        sql: "UPDATE subscriptions SET status = 'active' WHERE id = 'sub_1'",
      });
      await engine.submit(s2.id, 'Activate sub_1', 'Will drift before merge');

      // Out-of-band drift on another column
      await exec.query("UPDATE subscriptions SET note = 'updated_by_ops' WHERE id = 'sub_1'");
      const conflicted = await engine.merge(s2.id);
      assert.equal(conflicted.session.status, 'CONFLICT');

      const rebased = await engine.rebase(s2.id);
      assert.equal(rebased.session.status, 'READY_FOR_REVIEW');
      assert.equal(rebased.conflicts.length, 0);
      assert.ok(rebased.audit_events.some((e) => e.event_type === 'PR_REBASED'));

      const merged2 = await engine.merge(s2.id);
      assert.equal(merged2.session.status, 'MERGED');
      const finalSub = (await exec.query("SELECT status, note FROM subscriptions WHERE id = 'sub_1'")).rows[0];
      assert.deepEqual(finalSub, { status: 'active', note: 'updated_by_ops' });

      // 3. Multiline ^ block pattern matches on line 2 of email body_text
      const s3 = engine.createSession('Multiline block pattern');
      await engine.invoke(s3.id, 'email', 'email_send', {
        to: 'alice@acme.io',
        subject: 'Normal subject',
        body_text: 'Line 1\nCONFIDENTIAL_HEADER: secret',
      });
      const sub3 = await engine.submit(s3.id, 'Multiline test', 'Should block');
      assert.equal(sub3.session.status, 'BLOCKED_BY_POLICY');

      // 4. Pagination via GET /v1/sessions?limit=2&offset=1
      const pageRes = await fetch(`${daemon.apiUrl}/v1/sessions?limit=2&offset=1`, {
        headers: { 'X-Kezar-Token': daemon.token },
      });
      assert.equal(pageRes.status, 200);
      const pageData = (await pageRes.json()) as { sessions: unknown[] };
      assert.equal(pageData.sessions.length, 2);
    } finally {
      await daemon.close();
      ledger.close();
      await exec.close();
      await new Promise<void>((r) => mockApi.close(() => r()));
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
