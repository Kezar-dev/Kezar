import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Ledger, KezarError, type HttpConnectorConfig } from '@kezar/core';
import { assertSafeHttpUrl, HttpConnector } from '../http.js';

describe('HttpConnector', () => {
  it('blocks SSRF metadata & private URLs fail-closed', () => {
    assert.throws(() => assertSafeHttpUrl('http://169.254.169.254/latest/meta-data', true), /metadata/i);
    assert.throws(() => assertSafeHttpUrl('http://[::ffff:169.254.169.254]/latest/meta-data', true), /metadata/i);
    assert.throws(() => assertSafeHttpUrl('http://[fe90::1]/', true), /metadata|link-local/i);
    assert.throws(() => assertSafeHttpUrl('http://[fc00::1]/', true), /metadata|ULA/i);
    assert.throws(() => assertSafeHttpUrl('http://100.64.0.1/', true), /private/i);
    assert.throws(() => assertSafeHttpUrl('http://metadata.google.internal/computeMetadata', true), /metadata/i);
    assert.throws(() => assertSafeHttpUrl('http://10.0.0.1/internal', true), /private/i);
    assert.throws(() => assertSafeHttpUrl('http://127.0.0.1:8080/hook', false), /Loopback/i);
    assert.doesNotThrow(() => assertSafeHttpUrl('http://127.0.0.1:8080/hook', true));
  });

  it('stages HTTP writes with read_before_url OCC pre-image, commits with Idempotency-Key + $ref, and compensates R2', async () => {
    let ticketState = { id: 'tkt_42', status: 'open', refund_id: null as string | null };
    const seenHeaders: Array<http.IncomingHttpHeaders> = [];

    const mockApi = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      seenHeaders.push(req.headers);

      if (req.method === 'GET' && url.pathname === '/tickets/tkt_42') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(ticketState));
        return;
      }

      if (req.method === 'PATCH' && url.pathname === '/tickets/tkt_42') {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.from(c));
        const patch = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
        ticketState = {
          ...ticketState,
          ...(typeof patch.status === 'string' ? { status: patch.status } : {}),
          ...(patch.refund_id !== undefined ? { refund_id: patch.refund_id as string | null } : {}),
        };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ...ticketState, updated_ref: 'sync_ok_99' }));
        return;
      }

      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => mockApi.listen(0, '127.0.0.1', resolve));
    const port = (mockApi.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}`;
    process.env.TEST_KEZAR_HTTP_TOKEN = 'secret_webhook_token_12345';

    const cfg: HttpConnectorConfig = {
      enabled: true,
      allow_loopback: true,
      max_calls_per_session: 5,
      endpoints: [
        {
          name: 'update_ticket',
          description: 'Patch support ticket',
          method: 'PATCH',
          url: `${baseUrl}/tickets/{{id}}`,
          read_before_url: `${baseUrl}/tickets/{{id}}`,
          occ_fields: ['status'],
          produce_ref_field: 'updated_ref',
          reversibility_tier: 'R2',
          headers: { Authorization: 'Bearer ${TEST_KEZAR_HTTP_TOKEN}' },
          compensate_url: `${baseUrl}/tickets/{{id}}`,
          compensate_method: 'PATCH',
          require_approval: false,
        },
      ],
    };

    const ledger = new Ledger(':memory:');
    const connector = new HttpConnector(cfg);
    try {
      assert.ok(connector.getResolvedSecrets().includes('secret_webhook_token_12345'));

      await assert.rejects(
        () =>
          connector.invoke(
            { sessionId: 'sess_1', seq: 1, priorOps: [], refPreviewLookup: {} },
            'http_call',
            { endpoint: 'undeclared_ep' },
          ),
        (err: unknown) => err instanceof KezarError && err.code === 'HTTP_UNKNOWN_ENDPOINT',
      );

      const s = ledger.createSession('HTTP test');
      const staged = await connector.invoke(
        { sessionId: s.id, seq: 1, priorOps: [], refPreviewLookup: {} },
        'http_call',
        {
          endpoint: 'update_ticket',
          path_params: { id: 'tkt_42' },
          body: { status: 'resolved', refund_id: 're_abc' },
        },
      );

      assert.equal(ticketState.status, 'open');
      assert.equal(staged.diff?.kind, 'http');
      assert.equal(staged.diff.headers_redacted.Authorization, '[REDACTED]');
      assert.equal(staged.occSnapshots.length, 1);
      assert.equal(staged.symbolicRefsProduced['$ref:http.update_ticket.step_1.updated_ref'], '$ref:http.update_ticket.step_1.updated_ref');

      for (const fp of staged.occSnapshots) {
        ledger.recordOccFingerprint({ session_id: s.id, connector: 'http', ...fp });
      }
      const fps = ledger.getOccFingerprints(s.id);
      assert.deepEqual(await connector.checkOcc(fps), []);

      // Simulate external drift
      ticketState.status = 'escalated';
      const conflicts = await connector.checkOcc(fps);
      assert.equal(conflicts.length, 1);
      assert.equal(conflicts[0].actual?.status, 'escalated');
      ticketState.status = 'open';
      assert.deepEqual(await connector.checkOcc(fps), []);

      const op = ledger.appendStagedOp({
        session_id: s.id,
        seq: 1,
        connector: 'http',
        tool_name: 'http_call',
        reversibility_tier: 'R2',
        input_json: {
          endpoint: 'update_ticket',
          path_params: { id: 'tkt_42' },
          body: { status: 'resolved', refund_id: 're_abc' },
        },
        virtual_output_json: staged.virtualOutput,
        symbolic_refs_produced_json: staged.symbolicRefsProduced,
        symbolic_refs_consumed_json: [],
        diff_json: staged.diff,
        policy_result_json: [],
      });

      const committed = await connector.commitBatch([op], new Map([[op.id, op.input_json]]), s.id);
      assert.equal(ticketState.status, 'resolved');
      assert.equal(committed.results[0].producedRefs['$ref:http.update_ticket.step_1.updated_ref'], 'sync_ok_99');
      assert.ok(seenHeaders.some((h) => h['idempotency-key'] === `kezar_${s.id}_${op.id}`));

      await connector.compensate(op, s.id);
      assert.equal(ticketState.status, 'open');
    } finally {
      delete process.env.TEST_KEZAR_HTTP_TOKEN;
      ledger.close();
      await new Promise<void>((resolve) => mockApi.close(() => resolve()));
    }
  });

  it('rejects R0 GET calls with uncommitted symbolic $refs instead of sending literal tokens', async () => {
    const conn = new HttpConnector({
      enabled: true,
      allow_loopback: true,
      max_calls_per_session: 5,
      endpoints: [
        {
          name: 'get_ticket',
          description: 'Read ticket',
          method: 'GET',
          url: 'http://127.0.0.1:9/tickets/{{id}}',
          reversibility_tier: 'R0',
          headers: {},
          occ_fields: ['status'],
          require_approval: false,
        },
      ],
    });

    await assert.rejects(
      () =>
        conn.invoke(
          {
            sessionId: 'sess_1',
            seq: 2,
            priorOps: [],
            refPreviewLookup: {
              '$ref:stripe.refund.step_1.id': '$ref:stripe.refund.step_1.id',
            },
          },
          'http_call',
          {
            endpoint: 'get_ticket',
            path_params: { id: '$ref:stripe.refund.step_1.id' },
          },
        ),
      /uncommitted symbolic reference/i,
    );
  });
});
