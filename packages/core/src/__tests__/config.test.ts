import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ConfigError, loadConfig } from '../config.js';

describe('loadConfig', () => {
  it('loads the repository default kezar.yaml cleanly', () => {
    const cfg = loadConfig(path.resolve(process.cwd(), 'kezar.yaml'));
    assert.equal(cfg.version, 1);
    assert.equal(cfg.mode, 'review_required');
    assert.equal(cfg.connectors.postgres.enabled, true);
    assert.equal(cfg.connectors.postgres.forbid_delete, true);
    assert.equal(cfg.connectors.postgres.max_rows_affected, 50);
    assert.equal(cfg.connectors.stripe.max_total_refund_cents, 50000);
    assert.equal(cfg.connectors.email.mode, 'sink');
    assert.equal(cfg.security.bind_host, '127.0.0.1');
    assert.equal(cfg.security.daemon_port, 4310);
    assert.equal(cfg.security.ui_port, 4311);
  });

  it('fails closed when config file does not exist', () => {
    assert.throws(() => loadConfig('Z:/nonexistent/kezar.yaml'), ConfigError);
  });

  it('fails closed on invalid mode or unknown_write_tool', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'sg-cfg-'));
    try {
      const file = path.join(dir, 'bad.yaml');
      writeFileSync(
        file,
        `version: 1
mode: yolo_mode
connectors:
  postgres: { enabled: true, forbid_ddl: true, require_where_clause: true, forbid_delete: true, max_rows_affected: 50, auto_merge_max_rows: 5 }
  stripe: { enabled: true, max_total_refund_cents: 50000, auto_merge_max_refund_cents: 5000, forbid_immediate_cancel: false }
  email: { enabled: true, mode: sink, require_approval: true, allowed_domains: [], block_patterns: [] }
security:
  unknown_write_tool: block
  bind_host: 127.0.0.1
  daemon_port: 4310
  ui_port: 4311
`,
      );
      assert.throws(() => loadConfig(file), ConfigError);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails closed on non-loopback bind_host', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'sg-cfg-'));
    try {
      const file = path.join(dir, 'host.yaml');
      writeFileSync(
        file,
        `version: 1
mode: review_required
connectors:
  postgres: { enabled: true, forbid_ddl: true, require_where_clause: true, forbid_delete: true, max_rows_affected: 50, auto_merge_max_rows: 5 }
  stripe: { enabled: true, max_total_refund_cents: 50000, auto_merge_max_refund_cents: 5000, forbid_immediate_cancel: false }
  email: { enabled: true, mode: sink, require_approval: true, allowed_domains: [], block_patterns: [] }
security:
  unknown_write_tool: block
  bind_host: 0.0.0.0
  daemon_port: 4310
  ui_port: 4311
`,
      );
      assert.throws(() => loadConfig(file), ConfigError);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails closed on invalid regex in email.block_patterns', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'sg-cfg-'));
    try {
      const file = path.join(dir, 'regex.yaml');
      writeFileSync(
        file,
        `version: 1
mode: review_required
connectors:
  postgres: { enabled: true, forbid_ddl: true, require_where_clause: true, forbid_delete: true, max_rows_affected: 50, auto_merge_max_rows: 5 }
  stripe: { enabled: true, max_total_refund_cents: 50000, auto_merge_max_refund_cents: 5000, forbid_immediate_cancel: false }
  email: { enabled: true, mode: sink, require_approval: true, allowed_domains: [], block_patterns: ["[unclosed"] }
security:
  unknown_write_tool: block
  bind_host: 127.0.0.1
  daemon_port: 4310
  ui_port: 4311
`,
      );
      assert.throws(() => loadConfig(file), ConfigError);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
