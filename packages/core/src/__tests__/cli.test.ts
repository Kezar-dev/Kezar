import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { formatStatusTable, runDoctor, runInit } from '../cli.js';
import type { SessionSummary } from '../types.js';

describe('Kezar CLI utilities', () => {
  it('runInit writes valid config and fails closed without --force if present', () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'sg-cli-'));
    try {
      const cfgPath = path.join(tmpDir, 'kezar.yaml');
      const res = runInit({ outPath: cfgPath });
      assert.equal(res.writtenPath, cfgPath);
      const contents = readFileSync(cfgPath, 'utf8');
      assert.ok(contents.includes('version: 1'));
      assert.ok(contents.includes('unknown_write_tool: block'));

      assert.throws(() => runInit({ outPath: cfgPath }), /already exists/i);
      assert.doesNotThrow(() => runInit({ outPath: cfgPath, force: true }));
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('runDoctor checks config, runtime, UI bundle, and offline daemon gracefully', async () => {
    const res = await runDoctor({
      configPath: path.resolve(process.cwd(), 'kezar.yaml'),
      fetchFn: (async () => {
        throw new Error('offline');
      }) as typeof fetch,
    });
    assert.ok(res.checks.some((c) => c.name === 'kezar.yaml' && c.ok));
    assert.ok(res.checks.some((c) => c.name === 'Node.js runtime' && c.ok));
    assert.ok(res.checks.some((c) => c.name === 'Daemon health' && c.detail.includes('Offline')));
  });

  it('formatStatusTable formats Action PR rows clearly', () => {
    const sample: SessionSummary = {
      id: 'sess_01M8MZZGR4YDJEXJRBHC1P5VFN',
      title: 'Refund duplicate invoice',
      summary: 'Test',
      status: 'READY_FOR_REVIEW',
      policy_verdict: 'REQUIRE_APPROVAL',
      created_at: '2026-11-29T00:00:00.000Z',
      updated_at: '2026-11-29T00:00:00.000Z',
      merged_at: null,
      op_count: 3,
      pg_rows_affected: 2,
      stripe_net_delta_cents: -14200,
      email_count: 1,
      http_count: 1,
      conflict_count: 0,
    };
    const table = formatStatusTable([sample], 'http://127.0.0.1:4311');
    assert.ok(table.includes('sess_01M8MZZGR4YDJEXJRBHC1P5VFN  READY_FOR_REVIEW'));
    assert.ok(table.includes('-$142.00'));
  });
});
