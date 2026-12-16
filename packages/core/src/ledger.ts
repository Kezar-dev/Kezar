import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { ulid } from 'ulid';
import {
  KezarError,
  type ActorIdentity,
  type ApprovalRecord,
  type AuditEventRecord,
  AuditEventType,
  CommitStatus,
  ConflictDetail,
  ConnectorName,
  DeliveredEmailRecord,
  OccFingerprintRecord,
  OccSnapshotInput,
  OpDiff,
  PolicyRuleResult,
  PolicyStatus,
  ReversibilityTier,
  ReviewerRole,
  SessionRecord,
  SessionStatus,
  SessionSummary,
  StagedOpRecord,
} from './types.js';

export interface AppendStagedOpInput {
  session_id: string;
  seq: number;
  connector: ConnectorName;
  tool_name: string;
  reversibility_tier: ReversibilityTier;
  input_json: Record<string, unknown>;
  virtual_output_json: Record<string, unknown> | null;
  symbolic_refs_produced_json: Record<string, string>;
  symbolic_refs_consumed_json: string[];
  diff_json: OpDiff | null;
  policy_result_json: PolicyRuleResult[];
}

export interface AppendOccFingerprintInput extends OccSnapshotInput {
  session_id: string;
  connector: ConnectorName;
}

export interface SessionTransitionExtras {
  title?: string;
  summary?: string | null;
  policy_verdict?: PolicyStatus | null;
  merged_at?: string | null;
  conflicts?: ConflictDetail[];
  resolved_by?: ActorIdentity | null;
}

export interface ListSessionsOptions {
  status?: SessionStatus;
  q?: string;
  limit?: number;
  offset?: number;
}

export class Ledger {
  private readonly db: DatabaseSync;

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') {
      mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA foreign_keys = ON;');
    if (dbPath !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL;');
    }
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        summary TEXT,
        status TEXT NOT NULL,
        policy_verdict TEXT,
        conflicts_json TEXT,
        created_by_json TEXT,
        resolved_by_json TEXT,
        op_count INTEGER NOT NULL DEFAULT 0,
        pg_rows_affected INTEGER NOT NULL DEFAULT 0,
        stripe_net_delta_cents INTEGER NOT NULL DEFAULT 0,
        email_count INTEGER NOT NULL DEFAULT 0,
        http_count INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        merged_at TEXT
      );

      CREATE TABLE IF NOT EXISTS approvals (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        actor_id TEXT NOT NULL,
        actor_label TEXT NOT NULL,
        actor_role TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE(session_id, actor_id)
      );

      CREATE TABLE IF NOT EXISTS staged_ops (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        seq INTEGER NOT NULL,
        connector TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        reversibility_tier TEXT NOT NULL,
        input_json TEXT NOT NULL,
        virtual_output_json TEXT,
        symbolic_refs_produced_json TEXT NOT NULL,
        symbolic_refs_consumed_json TEXT NOT NULL,
        diff_json TEXT,
        policy_result_json TEXT NOT NULL,
        commit_status TEXT NOT NULL,
        live_output_json TEXT,
        compensated_at TEXT,
        created_at TEXT NOT NULL,
        UNIQUE(session_id, seq)
      );

      CREATE TABLE IF NOT EXISTS occ_fingerprints (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        connector TEXT NOT NULL,
        resource_type TEXT NOT NULL,
        resource_key TEXT NOT NULL,
        fingerprint_hash TEXT NOT NULL,
        snapshot_json TEXT NOT NULL,
        captured_at TEXT NOT NULL,
        UNIQUE(session_id, connector, resource_type, resource_key)
      );

      CREATE TABLE IF NOT EXISTS audit_events (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        event_type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        actor_json TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS delivered_emails (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        op_id TEXT NOT NULL,
        to_addr TEXT NOT NULL,
        subject TEXT NOT NULL,
        body_text TEXT NOT NULL,
        body_html TEXT,
        delivered_at TEXT NOT NULL
      );
    `);
    this.ensureColumn('sessions', 'created_by_json', 'TEXT');
    this.ensureColumn('sessions', 'resolved_by_json', 'TEXT');
    this.ensureColumn('sessions', 'op_count', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('sessions', 'pg_rows_affected', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('sessions', 'stripe_net_delta_cents', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('sessions', 'email_count', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('sessions', 'http_count', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('audit_events', 'actor_json', 'TEXT');
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_sessions_status_updated ON sessions(status, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_staged_ops_session_seq ON staged_ops(session_id, seq);
      CREATE INDEX IF NOT EXISTS idx_audit_events_session ON audit_events(session_id, created_at);
    `);
  }

  private recomputeSessionCounters(sessionId: string): void {
    const ops = this.getStagedOps(sessionId);
    let pgRows = 0;
    let stripeDelta = 0;
    let emailCount = 0;
    let httpCount = 0;
    for (const op of ops) {
      if (!op.diff_json) continue;
      if (op.diff_json.kind === 'postgres') pgRows += op.diff_json.rows.length;
      else if (op.diff_json.kind === 'stripe') stripeDelta += op.diff_json.amount_delta_cents;
      else if (op.diff_json.kind === 'email') emailCount += 1;
      else if (op.diff_json.kind === 'http') httpCount += 1;
    }
    this.db
      .prepare(
        `UPDATE sessions
         SET op_count = ?, pg_rows_affected = ?, stripe_net_delta_cents = ?, email_count = ?, http_count = ?
         WHERE id = ?`,
      )
      .run(ops.length, pgRows, stripeDelta, emailCount, httpCount, sessionId);
  }

  private ensureColumn(table: string, col: string, colType: string): void {
    const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === col)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${colType}`);
    }
  }

  createSession(title = 'Untitled Action PR', createdBy?: ActorIdentity | null): SessionRecord {
    const now = new Date().toISOString();
    const id = `sess_${ulid()}`;
    this.db
      .prepare(
        `INSERT INTO sessions (id, title, summary, status, policy_verdict, conflicts_json, created_by_json, resolved_by_json, created_at, updated_at, merged_at)
         VALUES (?, ?, NULL, 'OPEN', NULL, NULL, ?, NULL, ?, ?, NULL)`,
      )
      .run(id, title, createdBy ? JSON.stringify(createdBy) : null, now, now);
    return this.getSession(id)!;
  }

  getSession(id: string): SessionRecord | null {
    const row = this.db
      .prepare(
        `SELECT id, title, summary, status, policy_verdict, created_by_json, resolved_by_json, created_at, updated_at, merged_at
         FROM sessions WHERE id = ?`,
      )
      .get(id) as Record<string, unknown> | undefined;
    if (!row) return null;
    return this.mapSession(row);
  }

  listSessionsByStatus(status: SessionStatus): SessionRecord[] {
    const rows = this.db
      .prepare(
        `SELECT id, title, summary, status, policy_verdict, created_by_json, resolved_by_json, created_at, updated_at, merged_at
         FROM sessions WHERE status = ? ORDER BY updated_at ASC, id ASC`,
      )
      .all(status) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapSession(r));
  }

  getSessionConflicts(id: string): ConflictDetail[] {
    const row = this.db
      .prepare(`SELECT conflicts_json FROM sessions WHERE id = ?`)
      .get(id) as { conflicts_json: string | null } | undefined;
    if (!row?.conflicts_json) return [];
    return JSON.parse(row.conflicts_json) as ConflictDetail[];
  }

  listSessions(opts: ListSessionsOptions = {}): SessionSummary[] {
    const where: string[] = [];
    const params: Array<string | number> = [];
    if (opts.status) {
      where.push('status = ?');
      params.push(opts.status);
    }
    if (opts.q && opts.q.trim()) {
      const like = `%${opts.q.trim().toLowerCase()}%`;
      where.push('(LOWER(title) LIKE ? OR LOWER(COALESCE(summary, \'\')) LIKE ? OR LOWER(id) LIKE ?)');
      params.push(like, like, like);
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    let limitSql = '';
    if (typeof opts.limit === 'number' && opts.limit > 0) {
      limitSql = ' LIMIT ?';
      params.push(opts.limit);
      if (typeof opts.offset === 'number' && opts.offset > 0) {
        limitSql += ' OFFSET ?';
        params.push(opts.offset);
      }
    }
    const rows = this.db
      .prepare(
        `SELECT id, title, summary, status, policy_verdict, conflicts_json, created_by_json, resolved_by_json,
                op_count, pg_rows_affected, stripe_net_delta_cents, email_count, http_count,
                created_at, updated_at, merged_at
         FROM sessions ${whereSql} ORDER BY updated_at DESC, id DESC${limitSql}`,
      )
      .all(...params) as Array<Record<string, unknown>>;

    return rows.map((row) => {
      const session = this.mapSession(row);
      const conflicts = row.conflicts_json
        ? (JSON.parse(row.conflicts_json as string) as ConflictDetail[])
        : [];
      return {
        ...session,
        op_count: Number(row.op_count ?? 0),
        pg_rows_affected: Number(row.pg_rows_affected ?? 0),
        stripe_net_delta_cents: Number(row.stripe_net_delta_cents ?? 0),
        email_count: Number(row.email_count ?? 0),
        http_count: Number(row.http_count ?? 0),
        conflict_count: conflicts.length,
      };
    });
  }

  updateSessionStatus(
    id: string,
    status: SessionStatus,
    extra: SessionTransitionExtras = {},
  ): void {
    const now = new Date().toISOString();
    const sets: string[] = ['status = ?', 'updated_at = ?'];
    const params: Array<string | null> = [status, now];

    if (extra.title !== undefined) {
      sets.push('title = ?');
      params.push(extra.title);
    }
    if (extra.summary !== undefined) {
      sets.push('summary = ?');
      params.push(extra.summary);
    }
    if (extra.policy_verdict !== undefined) {
      sets.push('policy_verdict = ?');
      params.push(extra.policy_verdict);
    }
    if (extra.merged_at !== undefined) {
      sets.push('merged_at = ?');
      params.push(extra.merged_at);
    }
    if (extra.conflicts !== undefined) {
      sets.push('conflicts_json = ?');
      params.push(JSON.stringify(extra.conflicts));
    }
    if (extra.resolved_by !== undefined) {
      sets.push('resolved_by_json = ?');
      params.push(extra.resolved_by ? JSON.stringify(extra.resolved_by) : null);
    }
    params.push(id);
    this.db.prepare(`UPDATE sessions SET ${sets.join(', ')} WHERE id = ?`).run(...params);
  }

  transitionSessionStatus(
    id: string,
    allowedFrom: SessionStatus[],
    to: SessionStatus,
    extra: SessionTransitionExtras = {},
  ): boolean {
    if (allowedFrom.length === 0) return false;
    const now = new Date().toISOString();
    const sets: string[] = ['status = ?', 'updated_at = ?'];
    const params: Array<string | null> = [to, now];

    if (extra.title !== undefined) {
      sets.push('title = ?');
      params.push(extra.title);
    }
    if (extra.summary !== undefined) {
      sets.push('summary = ?');
      params.push(extra.summary);
    }
    if (extra.policy_verdict !== undefined) {
      sets.push('policy_verdict = ?');
      params.push(extra.policy_verdict);
    }
    if (extra.merged_at !== undefined) {
      sets.push('merged_at = ?');
      params.push(extra.merged_at);
    }
    if (extra.conflicts !== undefined) {
      sets.push('conflicts_json = ?');
      params.push(JSON.stringify(extra.conflicts));
    }
    if (extra.resolved_by !== undefined) {
      sets.push('resolved_by_json = ?');
      params.push(extra.resolved_by ? JSON.stringify(extra.resolved_by) : null);
    }

    const placeholders = allowedFrom.map(() => '?').join(', ');
    params.push(id, ...allowedFrom);

    const res = this.db
      .prepare(`UPDATE sessions SET ${sets.join(', ')} WHERE id = ? AND status IN (${placeholders})`)
      .run(...params);
    return Number(res.changes) === 1;
  }

  appendStagedOp(input: AppendStagedOpInput): StagedOpRecord {
    const now = new Date().toISOString();
    const id = `op_${ulid()}`;

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const sessRow = this.db
        .prepare(`SELECT status FROM sessions WHERE id = ?`)
        .get(input.session_id) as { status: string } | undefined;
      if (!sessRow) {
        throw new KezarError('SESSION_NOT_FOUND', `Session ${input.session_id} not found`, 404);
      }
      if (sessRow.status !== 'OPEN') {
        throw new KezarError(
          'SESSION_NOT_OPEN',
          `Session ${input.session_id} is ${sessRow.status}; cannot append staged operations.`,
          409,
        );
      }

      this.db
        .prepare(
          `INSERT INTO staged_ops (
            id, session_id, seq, connector, tool_name, reversibility_tier,
            input_json, virtual_output_json, symbolic_refs_produced_json,
            symbolic_refs_consumed_json, diff_json, policy_result_json,
            commit_status, live_output_json, compensated_at, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', NULL, NULL, ?)`,
        )
        .run(
          id,
          input.session_id,
          input.seq,
          input.connector,
          input.tool_name,
          input.reversibility_tier,
          JSON.stringify(input.input_json),
          input.virtual_output_json ? JSON.stringify(input.virtual_output_json) : null,
          JSON.stringify(input.symbolic_refs_produced_json),
          JSON.stringify(input.symbolic_refs_consumed_json),
          input.diff_json ? JSON.stringify(input.diff_json) : null,
          JSON.stringify(input.policy_result_json),
          now,
        );

      this.db
        .prepare(`UPDATE sessions SET updated_at = ? WHERE id = ?`)
        .run(now, input.session_id);
      this.recomputeSessionCounters(input.session_id);

      this.db.exec('COMMIT');
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore rollback error
      }
      throw err;
    }

    return this.getStagedOp(id)!;
  }

  getStagedOp(opId: string): StagedOpRecord | null {
    const row = this.db
      .prepare(`SELECT * FROM staged_ops WHERE id = ?`)
      .get(opId) as Record<string, unknown> | undefined;
    return row ? this.mapStagedOp(row) : null;
  }

  getStagedOps(sessionId: string): StagedOpRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM staged_ops WHERE session_id = ? ORDER BY seq ASC`)
      .all(sessionId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapStagedOp(r));
  }

  updateStagedOpPolicy(opId: string, results: PolicyRuleResult[]): void {
    this.db
      .prepare(`UPDATE staged_ops SET policy_result_json = ? WHERE id = ?`)
      .run(JSON.stringify(results), opId);
  }

  updateStagedOpContent(
    opId: string,
    updates: {
      input_json?: Record<string, unknown>;
      virtual_output_json?: Record<string, unknown> | null;
      symbolic_refs_produced_json?: Record<string, string>;
      diff_json?: OpDiff | null;
      symbolic_refs_consumed_json?: string[];
      policy_result_json?: PolicyRuleResult[];
    },
  ): void {
    const now = new Date().toISOString();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db
        .prepare(`SELECT session_id FROM staged_ops WHERE id = ?`)
        .get(opId) as { session_id: string } | undefined;
      if (!row) {
        throw new KezarError('OP_NOT_FOUND', `Staged operation ${opId} not found`, 404);
      }
      const sets: string[] = [];
      const params: Array<string | null> = [];
      if (updates.input_json !== undefined) {
        sets.push('input_json = ?');
        params.push(JSON.stringify(updates.input_json));
      }
      if (updates.virtual_output_json !== undefined) {
        sets.push('virtual_output_json = ?');
        params.push(updates.virtual_output_json ? JSON.stringify(updates.virtual_output_json) : null);
      }
      if (updates.symbolic_refs_produced_json !== undefined) {
        sets.push('symbolic_refs_produced_json = ?');
        params.push(JSON.stringify(updates.symbolic_refs_produced_json));
      }
      if (updates.diff_json !== undefined) {
        sets.push('diff_json = ?');
        params.push(updates.diff_json ? JSON.stringify(updates.diff_json) : null);
      }
      if (updates.symbolic_refs_consumed_json !== undefined) {
        sets.push('symbolic_refs_consumed_json = ?');
        params.push(JSON.stringify(updates.symbolic_refs_consumed_json));
      }
      if (updates.policy_result_json !== undefined) {
        sets.push('policy_result_json = ?');
        params.push(JSON.stringify(updates.policy_result_json));
      }
      if (sets.length > 0) {
        params.push(opId);
        this.db.prepare(`UPDATE staged_ops SET ${sets.join(', ')} WHERE id = ?`).run(...params);
      }
      this.db.prepare(`UPDATE sessions SET updated_at = ? WHERE id = ?`).run(now, row.session_id);
      this.recomputeSessionCounters(row.session_id);
      this.db.exec('COMMIT');
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore rollback error
      }
      throw err;
    }
  }

  updateStagedOpCommit(
    opId: string,
    commitStatus: CommitStatus,
    liveOutput?: Record<string, unknown> | null,
    compensatedAt?: string | null,
  ): void {
    const sets: string[] = ['commit_status = ?'];
    const params: Array<string | null> = [commitStatus];
    if (liveOutput !== undefined) {
      sets.push('live_output_json = ?');
      params.push(liveOutput ? JSON.stringify(liveOutput) : null);
    }
    if (compensatedAt !== undefined) {
      sets.push('compensated_at = ?');
      params.push(compensatedAt);
    }
    params.push(opId);
    this.db.prepare(`UPDATE staged_ops SET ${sets.join(', ')} WHERE id = ?`).run(...params);
  }

  /**
   * Records an OCC fingerprint only if (session_id, connector, resource_type, resource_key)
   * has not been recorded yet, preserving the original live DB/API pre-image across repeat mutations.
   */
  recordOccFingerprint(input: AppendOccFingerprintInput): void {
    const now = new Date().toISOString();
    const id = `occ_${ulid()}`;
    this.db
      .prepare(
        `INSERT OR IGNORE INTO occ_fingerprints (
          id, session_id, connector, resource_type, resource_key,
          fingerprint_hash, snapshot_json, captured_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.session_id,
        input.connector,
        input.resource_type,
        input.resource_key,
        input.fingerprint_hash,
        JSON.stringify(input.snapshot_json),
        now,
      );
  }

  getOccFingerprints(sessionId: string): OccFingerprintRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM occ_fingerprints WHERE session_id = ? ORDER BY captured_at ASC, id ASC`)
      .all(sessionId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: r.id as string,
      session_id: r.session_id as string,
      connector: r.connector as ConnectorName,
      resource_type: r.resource_type as OccFingerprintRecord['resource_type'],
      resource_key: r.resource_key as string,
      fingerprint_hash: r.fingerprint_hash as string,
      snapshot_json: JSON.parse(r.snapshot_json as string) as Record<string, unknown>,
      captured_at: r.captured_at as string,
    }));
  }

  replaceOccFingerprints(sessionId: string, fingerprints: AppendOccFingerprintInput[]): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare(`DELETE FROM occ_fingerprints WHERE session_id = ?`).run(sessionId);
      const stmt = this.db.prepare(
        `INSERT OR IGNORE INTO occ_fingerprints (
          id, session_id, connector, resource_type, resource_key,
          fingerprint_hash, snapshot_json, captured_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const now = new Date().toISOString();
      for (const fp of fingerprints) {
        stmt.run(
          `occ_${ulid()}`,
          sessionId,
          fp.connector,
          fp.resource_type,
          fp.resource_key,
          fp.fingerprint_hash,
          JSON.stringify(fp.snapshot_json),
          now,
        );
      }
      this.db.exec('COMMIT');
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      throw err;
    }
  }

  recordApproval(sessionId: string, actor: ActorIdentity): ApprovalRecord {
    const now = new Date().toISOString();
    const id = `apr_${ulid()}`;
    const role: ReviewerRole = actor.role ?? 'reviewer';
    this.db
      .prepare(
        `INSERT OR IGNORE INTO approvals (id, session_id, actor_id, actor_label, actor_role, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(id, sessionId, actor.id, actor.label, role, now);
    const row = this.db
      .prepare(`SELECT * FROM approvals WHERE session_id = ? AND actor_id = ?`)
      .get(sessionId, actor.id) as Record<string, unknown>;
    return {
      id: row.id as string,
      session_id: row.session_id as string,
      actor_id: row.actor_id as string,
      actor_label: row.actor_label as string,
      actor_role: row.actor_role as ReviewerRole,
      created_at: row.created_at as string,
    };
  }

  getApprovals(sessionId: string): ApprovalRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM approvals WHERE session_id = ? ORDER BY created_at ASC, id ASC`)
      .all(sessionId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: r.id as string,
      session_id: r.session_id as string,
      actor_id: r.actor_id as string,
      actor_label: r.actor_label as string,
      actor_role: r.actor_role as ReviewerRole,
      created_at: r.created_at as string,
    }));
  }

  clearApprovals(sessionId: string): void {
    this.db.prepare(`DELETE FROM approvals WHERE session_id = ?`).run(sessionId);
  }

  appendAuditEvent(
    sessionId: string,
    eventType: AuditEventType,
    payload: Record<string, unknown>,
    actor?: ActorIdentity | null,
  ): AuditEventRecord {
    const now = new Date().toISOString();
    const id = `evt_${ulid()}`;
    this.db
      .prepare(
        `INSERT INTO audit_events (id, session_id, event_type, payload_json, actor_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(id, sessionId, eventType, JSON.stringify(payload), actor ? JSON.stringify(actor) : null, now);
    return {
      id,
      session_id: sessionId,
      event_type: eventType,
      payload_json: payload,
      actor: actor ?? null,
      created_at: now,
    };
  }

  getAuditEvents(sessionId: string): AuditEventRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM audit_events WHERE session_id = ? ORDER BY created_at ASC, id ASC`)
      .all(sessionId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: r.id as string,
      session_id: r.session_id as string,
      event_type: r.event_type as AuditEventType,
      payload_json: JSON.parse(r.payload_json as string) as Record<string, unknown>,
      actor: r.actor_json ? (JSON.parse(r.actor_json as string) as ActorIdentity) : null,
      created_at: r.created_at as string,
    }));
  }

  insertDeliveredEmail(input: {
    session_id: string;
    op_id: string;
    to_addr: string;
    subject: string;
    body_text: string;
    body_html?: string;
  }): DeliveredEmailRecord {
    const now = new Date().toISOString();
    const id = `eml_${ulid()}`;
    this.db
      .prepare(
        `INSERT INTO delivered_emails (id, session_id, op_id, to_addr, subject, body_text, body_html, delivered_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.session_id,
        input.op_id,
        input.to_addr,
        input.subject,
        input.body_text,
        input.body_html ?? null,
        now,
      );
    return {
      id,
      session_id: input.session_id,
      op_id: input.op_id,
      to_addr: input.to_addr,
      subject: input.subject,
      body_text: input.body_text,
      body_html: input.body_html ?? null,
      delivered_at: now,
    };
  }

  getDeliveredEmails(sessionId: string): DeliveredEmailRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM delivered_emails WHERE session_id = ? ORDER BY delivered_at ASC, id ASC`)
      .all(sessionId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: r.id as string,
      session_id: r.session_id as string,
      op_id: r.op_id as string,
      to_addr: r.to_addr as string,
      subject: r.subject as string,
      body_text: r.body_text as string,
      body_html: (r.body_html as string | null) ?? null,
      delivered_at: r.delivered_at as string,
    }));
  }

  close(): void {
    this.db.close();
  }

  private mapSession(row: Record<string, unknown>): SessionRecord {
    return {
      id: row.id as string,
      title: row.title as string,
      summary: (row.summary as string | null) ?? null,
      status: row.status as SessionStatus,
      policy_verdict: (row.policy_verdict as PolicyStatus | null) ?? null,
      created_by: row.created_by_json
        ? (JSON.parse(row.created_by_json as string) as ActorIdentity)
        : null,
      resolved_by: row.resolved_by_json
        ? (JSON.parse(row.resolved_by_json as string) as ActorIdentity)
        : null,
      created_at: row.created_at as string,
      updated_at: row.updated_at as string,
      merged_at: (row.merged_at as string | null) ?? null,
    };
  }

  private mapStagedOp(row: Record<string, unknown>): StagedOpRecord {
    return {
      id: row.id as string,
      session_id: row.session_id as string,
      seq: Number(row.seq),
      connector: row.connector as ConnectorName,
      tool_name: row.tool_name as string,
      reversibility_tier: row.reversibility_tier as ReversibilityTier,
      input_json: JSON.parse(row.input_json as string) as Record<string, unknown>,
      virtual_output_json: row.virtual_output_json
        ? (JSON.parse(row.virtual_output_json as string) as Record<string, unknown>)
        : null,
      symbolic_refs_produced_json: JSON.parse(
        row.symbolic_refs_produced_json as string,
      ) as Record<string, string>,
      symbolic_refs_consumed_json: JSON.parse(
        row.symbolic_refs_consumed_json as string,
      ) as string[],
      diff_json: row.diff_json ? (JSON.parse(row.diff_json as string) as OpDiff) : null,
      policy_result_json: JSON.parse(row.policy_result_json as string) as PolicyRuleResult[],
      commit_status: row.commit_status as CommitStatus,
      live_output_json: row.live_output_json
        ? (JSON.parse(row.live_output_json as string) as Record<string, unknown>)
        : null,
      compensated_at: (row.compensated_at as string | null) ?? null,
      created_at: row.created_at as string,
    };
  }
}
