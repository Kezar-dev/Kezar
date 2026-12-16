import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  Ledger,
  loadConfig,
  KezarEngine,
  startDaemon,
  type Connector,
  type ConnectorName,
} from '@kezar/core';
import {
  EmailConnector,
  MockStripeBackend,
  PgliteExecutor,
  PostgresConnector,
  StripeConnector,
} from '../../../connectors/src/index.js';
import { DaemonClient } from '../client.js';
import { createKezarMcpServer } from '../server.js';

describe('Kezar MCP Server (mcp-proxy)', () => {
  it('auto-opens per-connection sessions, isolates concurrent clients, enforces dirty-session guard, and submits Action PRs', async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'sg-mcp-'));
    const tokenPath = path.join(tmpDir, 'daemon.token');
    const exec = new PgliteExecutor();
    await exec.exec(`
      CREATE TABLE subscriptions (id TEXT PRIMARY KEY, status TEXT NOT NULL);
      INSERT INTO subscriptions (id, status) VALUES ('sub_42', 'past_due');
    `);

    const ledger = new Ledger(':memory:');
    const config = loadConfig(path.resolve(process.cwd(), 'kezar.yaml'));
    config.security.daemon_port = 0;
    config.security.ui_port = 0;

    const pg = new PostgresConnector(exec);
    await pg.init();
    const stripeBackend = new MockStripeBackend();
    stripeBackend.seedCharge({
      id: 'ch_1',
      customer: 'cus_1',
      amount: 14200,
      amount_refunded: 0,
      refunded: false,
      currency: 'usd',
      status: 'succeeded',
    });
    const stripe = new StripeConnector(stripeBackend);
    const email = new EmailConnector(ledger, { mode: 'sink' });

    const engine = new KezarEngine(
      ledger,
      config,
      new Map<ConnectorName, Connector>([
        ['postgres', pg],
        ['stripe', stripe],
        ['email', email],
      ]),
    );
    const daemon = await startDaemon(engine, config, { tokenPath });

    try {
      const clientA = new DaemonClient({ apiUrl: daemon.apiUrl, tokenPath });
      const clientB = new DaemonClient({ apiUrl: daemon.apiUrl, tokenPath });
      const srvA = createKezarMcpServer(clientA);
      const srvB = createKezarMcpServer(clientB);

      const [cT1, sT1] = InMemoryTransport.createLinkedPair();
      const [cT2, sT2] = InMemoryTransport.createLinkedPair();

      const mcpA = new Client({ name: 'test-client-a', version: '0.1.0' });
      const mcpB = new Client({ name: 'test-client-b', version: '0.1.0' });

      await Promise.all([
        srvA.connect(sT1),
        srvB.connect(sT2),
        mcpA.connect(cT1),
        mcpB.connect(cT2),
      ]);

      // Auto-opens separate sessions on first connector tool call
      const resA = await mcpA.callTool({
        name: 'pg_execute',
        arguments: { sql: "UPDATE subscriptions SET status = 'active' WHERE id = 'sub_42'" },
      });
      const resB = await mcpB.callTool({
        name: 'stripe_create_refund',
        arguments: { charge: 'ch_1', amount: 2500 },
      });
      assert.equal(resA.isError ?? false, false);
      assert.equal(resB.isError ?? false, false);

      const statusA = JSON.parse(((await mcpA.callTool({ name: 'kezar_status', arguments: {} })).content as Array<{ text: string }>)[0].text);
      const statusB = JSON.parse(((await mcpB.callTool({ name: 'kezar_status', arguments: {} })).content as Array<{ text: string }>)[0].text);
      assert.notEqual(statusA.session_id, statusB.session_id);
      assert.equal(statusA.op_count, 1);
      assert.equal(statusA.pg_rows_affected, 1);
      assert.ok(String(statusA.review_url).includes('/prs/'));
      assert.equal(statusB.op_count, 1);
      assert.equal(statusB.stripe_net_delta_cents, -2500);

      // Discard active session on B cleanly
      const discardB = JSON.parse(
        ((await mcpB.callTool({ name: 'kezar_discard_session', arguments: {} })).content as Array<{ text: string }>)[0].text,
      );
      assert.equal(discardB.discarded, true);
      assert.equal(discardB.status, 'REJECTED');

      // kezar_begin_session fails closed when staged ops exist on active session
      const dirtyBegin = await mcpA.callTool({
        name: 'kezar_begin_session',
        arguments: { title: 'Should fail' },
      });
      assert.equal(dirtyBegin.isError, true);

      // Submit PR on A
      const subA = JSON.parse(
        ((await mcpA.callTool({
          name: 'kezar_submit_pr',
          arguments: { title: 'Fix sub', summary: 'Reactivated sub_42' },
        })).content as Array<{ text: string }>)[0].text,
      );
      assert.equal(subA.session.status, 'READY_FOR_REVIEW');
      assert.ok(subA.review_url.includes('/prs/'));

      // Parallel first tool calls on fresh connection share ONE session; R0 read does not block kezar_begin_session(title)
      const [cT3, sT3] = InMemoryTransport.createLinkedPair();
      const srvC = createKezarMcpServer(new DaemonClient({ apiUrl: daemon.apiUrl, tokenPath }));
      const mcpC = new Client({ name: 'test-client-c', version: '0.1.0' });
      await Promise.all([srvC.connect(sT3), mcpC.connect(cT3)]);

      await Promise.all([
        mcpC.callTool({ name: 'pg_describe_schema', arguments: {} }),
        mcpC.callTool({ name: 'stripe_list_customers', arguments: {} }),
      ]);
      const beginAfterR0 = await mcpC.callTool({
        name: 'kezar_begin_session',
        arguments: { title: 'Renamed after R0' },
      });
      assert.equal(beginAfterR0.isError ?? false, false);
      const statusC = JSON.parse(
        ((await mcpC.callTool({ name: 'kezar_status', arguments: {} })).content as Array<{ text: string }>)[0].text,
      );
      assert.equal(statusC.op_count, 2);
      assert.equal(daemon.apiUrl ? ledger.getSession(statusC.session_id)?.title : '', 'Renamed after R0');

      // Unknown tool fails closed
      const unk = await mcpA.callTool({
        name: 'bash_exec',
        arguments: { cmd: 'rm -rf /' },
      });
      assert.equal(unk.isError, true);

      await Promise.all([mcpA.close(), mcpB.close(), mcpC.close()]);
    } finally {
      await daemon.close();
      ledger.close();
      await exec.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('fails fast with clear message when daemon is unreachable', async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'sg-mcp-down-'));
    try {
      const client = new DaemonClient({
        apiUrl: 'http://127.0.0.1:59999',
        tokenPath: path.join(tmpDir, 'missing.token'),
      });
      await assert.rejects(
        () => client.createSession('Test'),
        /kezar up/i,
      );
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
