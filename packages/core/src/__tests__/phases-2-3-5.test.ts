import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';
import { Ledger } from '../ledger.js';
import { PostgresLedger } from '../postgres-ledger.js';
import { loadConfig } from '../config.js';
import { KezarEngine } from '../engine.js';
import { startDaemon } from '../server.js';
import { verifySlackSignature } from '../slack.js';
import { formatSlackPayload } from '../notifier.js';
import { importOpenApiSpec } from '../openapi.js';
import type { Connector, ConnectorName } from '../types.js';
import {
  EmailConnector,
  McpUpstreamConnector,
  MockStripeBackend,
  PgliteExecutor,
  StripeConnector,
} from '../../../connectors/src/index.js';

function signSlack(rawBody: string, ts: number, secret: string): string {
  return `v0=${createHmac('sha256', secret).update(`v0:${ts}:${rawBody}`, 'utf8').digest('hex')}`;
}

describe('Phase 3: Slack Interactive Approvals', () => {
  it('verifies HMAC-SHA256 signatures, enforces replay window, maps Slack users to RBAC roles, and merges in-place', async () => {
    const secret = 'slack_signing_secret_xyz_123';
    const nowSec = Math.floor(Date.now() / 1000);
    const sampleBody = 'payload=%7B%7D';
    const validSig = signSlack(sampleBody, nowSec, secret);
    assert.equal(verifySlackSignature(sampleBody, String(nowSec), validSig, secret, nowSec), true);
    assert.equal(verifySlackSignature(sampleBody, String(nowSec - 400), validSig, secret, nowSec), false);
    assert.equal(verifySlackSignature(sampleBody, String(nowSec), 'v0=bad', secret, nowSec), false);

    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'sg-slack-'));
    const tokenPath = path.join(tmpDir, 'daemon.token');
    const ledger = new Ledger(':memory:');
    const config = loadConfig(path.resolve(process.cwd(), 'kezar.yaml'));
    config.security.daemon_port = 0;
    config.security.ui_port = 0;
    config.notifications.slack_signing_secret = secret;
    config.notifications.interactive_actions = true;
    config.team = {
      enabled: true,
      allow_non_loopback: false,
      agents: [{ id: 'bot_1', label: 'Ops Bot', token: 'sg_bot_1' }],
      reviewers: [
        {
          id: 'u_adm',
          email: 'ada@acme.io',
          name: 'Ada Admin',
          role: 'admin',
          token: 'sg_ada_1',
          slack_user_id: 'U_ADA_99',
        },
      ],
      approvals: { min_approvals: 1, require_admin_for_r3_r4: true },
    };

    const stripeBackend = new MockStripeBackend();
    stripeBackend.seedCharge({
      id: 'ch_slk_1',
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

    try {
      const s = engine.createSession('Slack approval test');
      await engine.invoke(s.id, 'stripe', 'stripe_create_refund', { charge: 'ch_slk_1', amount: 3000 });
      await engine.submit(s.id, 'Refund $30 via Slack', 'Interactive approval test');

      // Check interactive Block Kit payload includes confirm dialog for R3
      const blockPayload = formatSlackPayload(
        { type: 'session.submitted', session_id: s.id, timestamp: new Date().toISOString() },
        engine.getSessionDetail(s.id),
        `${daemon.uiUrl}/prs/${s.id}`,
        true,
      );
      const actionsBlock = (blockPayload.blocks as Array<{ type: string; elements?: Array<Record<string, unknown>> }>).find(
        (b) => b.type === 'actions',
      );
      assert.ok(actionsBlock, 'Expected interactive actions block');
      assert.ok(actionsBlock.elements?.[0]?.confirm, 'Expected R3 confirmation dialog');

      // Invalid signature -> 403
      const badResp = await fetch(`${daemon.apiUrl}/v1/integrations/slack/interact`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'X-Slack-Request-Timestamp': String(nowSec),
          'X-Slack-Signature': 'v0=invalid',
        },
        body: 'payload=%7B%7D',
      });
      assert.equal(badResp.status, 403);

      // Valid signed Slack merge click by mapped admin U_ADA_99 -> merges PR!
      const interactPayload = JSON.stringify({
        type: 'block_actions',
        user: { id: 'U_ADA_99', username: 'ada', name: 'Ada' },
        actions: [{ action_id: 'kezar_merge', value: s.id }],
      });
      const formBody = new URLSearchParams({ payload: interactPayload }).toString();
      const ts = Math.floor(Date.now() / 1000);
      const okResp = await fetch(`${daemon.apiUrl}/v1/integrations/slack/interact`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'X-Slack-Request-Timestamp': String(ts),
          'X-Slack-Signature': signSlack(formBody, ts, secret),
        },
        body: formBody,
      });
      assert.equal(okResp.status, 200);
      const reply = (await okResp.json()) as { replace_original: boolean; text: string };
      assert.equal(reply.replace_original, true);
      assert.ok(reply.text.includes('MERGED'));

      const detail = engine.getSessionDetail(s.id);
      assert.equal(detail.session.status, 'MERGED');
      assert.equal(detail.session.resolved_by?.id, 'u_adm');
      assert.equal((await stripeBackend.getCharge('ch_slk_1')).amount_refunded, 3000);
    } finally {
      await daemon.close();
      ledger.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Phase 2: Denormalized Ledger Counters, Search, & PostgresLedger Adapter', () => {
  it('supports zero-N+1 search/pagination on SQLite and full CRUD/OCC/approvals on PostgresLedger (PGlite)', async () => {
    // 1. SQLite denormalized counters + q search
    const sqlite = new Ledger(':memory:');
    try {
      const s1 = sqlite.createSession('Refund Alice invoice');
      sqlite.appendStagedOp({
        session_id: s1.id,
        seq: 1,
        connector: 'stripe',
        tool_name: 'stripe_create_refund',
        reversibility_tier: 'R3',
        input_json: { charge: 'ch_1', amount: 5000 },
        virtual_output_json: null,
        symbolic_refs_produced_json: {},
        symbolic_refs_consumed_json: [],
        diff_json: {
          kind: 'stripe',
          action: 'refund',
          resource_id: 'ch_1',
          amount_delta_cents: -5000,
          before: null,
          after: {},
        },
        policy_result_json: [],
      });
      sqlite.createSession('Upgrade Bob plan');

      const filtered = sqlite.listSessions({ q: 'alice' });
      assert.equal(filtered.length, 1);
      assert.equal(filtered[0].op_count, 1);
      assert.equal(filtered[0].stripe_net_delta_cents, -5000);
    } finally {
      sqlite.close();
    }

    // 2. Shared PostgresLedger running on PGlite
    const pgExec = new PgliteExecutor();
    const pgLedger = new PostgresLedger(pgExec);
    try {
      await pgLedger.init();
      const s = await pgLedger.createSession('Team PG Ledger PR', {
        type: 'agent',
        id: 'agent_1',
        label: 'Ops Agent',
      });
      assert.equal(s.created_by?.id, 'agent_1');

      await pgLedger.appendStagedOp({
        session_id: s.id,
        seq: 1,
        connector: 'email',
        tool_name: 'email_send',
        reversibility_tier: 'R4',
        input_json: { to: 'a@b.io', subject: 'Hi', body_text: 'Body' },
        virtual_output_json: null,
        symbolic_refs_produced_json: {},
        symbolic_refs_consumed_json: [],
        diff_json: { kind: 'email', to: 'a@b.io', subject: 'Hi', body_text: 'Body' },
        policy_result_json: [],
      });

      await pgLedger.recordOccFingerprint({
        session_id: s.id,
        connector: 'postgres',
        resource_type: 'pg_row',
        resource_key: 'public.users:{"id":"u1"}',
        fingerprint_hash: 'h1',
        snapshot_json: { id: 'u1' },
      });
      // Duplicate insert preserves first pre-image
      await pgLedger.recordOccFingerprint({
        session_id: s.id,
        connector: 'postgres',
        resource_type: 'pg_row',
        resource_key: 'public.users:{"id":"u1"}',
        fingerprint_hash: 'h2',
        snapshot_json: { id: 'u1', changed: true },
      });
      const fps = await pgLedger.getOccFingerprints(s.id);
      assert.equal(fps.length, 1);
      assert.equal(fps[0].fingerprint_hash, 'h1');

      const ok1 = await pgLedger.transitionSessionStatus(s.id, ['OPEN'], 'READY_FOR_REVIEW');
      const ok2 = await pgLedger.transitionSessionStatus(s.id, ['OPEN'], 'READY_FOR_REVIEW');
      assert.equal(ok1, true);
      assert.equal(ok2, false);

      await pgLedger.recordApproval(s.id, {
        type: 'human',
        id: 'u_rev',
        label: 'Rex',
        role: 'reviewer',
      });
      assert.equal((await pgLedger.getApprovals(s.id)).length, 1);

      const list = await pgLedger.listSessions({ status: 'READY_FOR_REVIEW', q: 'Team PG', limit: 10 });
      assert.equal(list.length, 1);
      assert.equal(list[0].email_count, 1);
      assert.equal(list[0].op_count, 1);
    } finally {
      await pgLedger.close();
    }
  });
});

describe('Phase 5: OpenAPI Importer & Generic Upstream MCP Wrapper', () => {
  it('imports OpenAPI 3.x spec into valid kezar.yaml HTTP endpoints with paired read_before_url', () => {
    const specYaml = `
openapi: 3.0.3
info:
  title: Support CRM
  version: 1.0.0
servers:
  - url: https://crm.example.com/v1
components:
  securitySchemes:
    bearerAuth:
      type: http
      scheme: bearer
paths:
  /tickets/{ticketId}:
    get:
      operationId: getTicket
      summary: Fetch ticket
    patch:
      operationId: updateTicket
      summary: Update ticket status
  /tickets:
    post:
      operationId: createTicket
      summary: Create new ticket
`;
    const imported = importOpenApiSpec(specYaml, { authEnvVar: 'CRM_TOKEN' });
    assert.equal(imported.endpoints.length, 3);
    const patchEp = imported.endpoints.find((e) => e.name === 'update_ticket');
    assert.ok(patchEp);
    assert.equal(patchEp.method, 'PATCH');
    assert.equal(patchEp.url, 'https://crm.example.com/v1/tickets/{{ticketId}}');
    assert.equal(patchEp.read_before_url, 'https://crm.example.com/v1/tickets/{{ticketId}}');
    assert.equal(patchEp.reversibility_tier, 'R2');
    assert.equal(patchEp.headers.Authorization, 'Bearer ${CRM_TOKEN}');

    // Generated YAML snippet merges cleanly into a valid kezar.yaml!
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'sg-oapi-'));
    try {
      const baseCfg = YAML.parse(
        loadConfig(path.resolve(process.cwd(), 'kezar.yaml'))
          ? JSON.stringify(loadConfig(path.resolve(process.cwd(), 'kezar.yaml')))
          : '{}',
      ) as Record<string, unknown>;
      const snippet = YAML.parse(imported.yamlSnippet) as { connectors: { http: unknown } };
      (baseCfg.connectors as Record<string, unknown>).http = snippet.connectors.http;
      const outPath = path.join(tmpDir, 'kezar.yaml');
      writeFileSync(outPath, YAML.stringify(baseCfg), 'utf8');
      const loaded = loadConfig(outPath);
      assert.equal(loaded.connectors.http.enabled, true);
      assert.equal(loaded.connectors.http.endpoints.length, 3);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('wraps upstream MCP servers: passes R0 through, stages R2/R3 until merge with $ref substitution, blocks undeclared tools', async () => {
    const upstreamCalls: Array<{ server: string; tool: string; args: Record<string, unknown> }> = [];
    const ledger = new Ledger(':memory:');
    const config = loadConfig(path.resolve(process.cwd(), 'kezar.yaml'));
    config.connectors.mcp_upstream = {
      enabled: true,
      max_calls_per_session: 5,
      servers: [
        {
          name: 'linear',
          command: 'node',
          args: [],
          tools: [
            { name: 'list_issues', reversibility_tier: 'R0', require_approval: false },
            { name: 'update_issue', reversibility_tier: 'R2', require_approval: true },
          ],
        },
      ],
    };

    const stripeBackend = new MockStripeBackend();
    stripeBackend.seedCharge({
      id: 'ch_mcp_1',
      customer: 'cus_1',
      amount: 5000,
      amount_refunded: 0,
      refunded: false,
      currency: 'usd',
      status: 'succeeded',
    });

    const mcpConn = new McpUpstreamConnector(config.connectors.mcp_upstream, async (srv, tool, args) => {
      upstreamCalls.push({ server: srv.name, tool, args });
      return { ok: true, tool, received: args };
    });

    const engine = new KezarEngine(
      ledger,
      config,
      new Map<ConnectorName, Connector>([
        ['stripe', new StripeConnector(stripeBackend)],
        ['mcp_upstream', mcpConn],
      ]),
    );

    try {
      const s = engine.createSession('Upstream MCP wrapper test');

      // R0 tool executes immediately
      const readRes = await engine.invoke(s.id, 'mcp_upstream', 'mcp_upstream_call', {
        server: 'linear',
        tool: 'list_issues',
        arguments: { team: 'OPS' },
      });
      assert.equal(readRes.virtual_output.ok, true);
      assert.equal(upstreamCalls.length, 1);

      // Undeclared tool blocked fail-closed
      await assert.rejects(
        () =>
          engine.invoke(s.id, 'mcp_upstream', 'mcp_upstream_call', {
            server: 'linear',
            tool: 'delete_workspace',
            arguments: {},
          }),
        /not declared/i,
      );

      // Stage R3 Stripe refund + R2 upstream MCP update consuming $ref -> upstream NOT called yet!
      await engine.invoke(s.id, 'stripe', 'stripe_create_refund', { charge: 'ch_mcp_1', amount: 2500 });
      await engine.invoke(s.id, 'mcp_upstream', 'mcp_upstream_call', {
        server: 'linear',
        tool: 'update_issue',
        arguments: { id: 'ENG-42', comment: 'Refunded $ref:stripe.refund.step_2.id' },
      });
      assert.equal(upstreamCalls.length, 1, 'Mutating upstream MCP tool must NOT execute before merge');

      await engine.submit(s.id, 'Refund + Linear update', 'Tests upstream MCP staging');
      const merged = await engine.merge(s.id);
      assert.equal(merged.session.status, 'MERGED');
      assert.equal(upstreamCalls.length, 2);
      assert.equal(upstreamCalls[1].tool, 'update_issue');
      assert.ok(String(upstreamCalls[1].args.comment).startsWith('Refunded re_'));
    } finally {
      ledger.close();
    }
  });
});
