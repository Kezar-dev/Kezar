import { createHash } from 'node:crypto';
import {
  extractRefs,
  KezarError,
  substituteRefs,
  type ConflictDetail,
  type Connector,
  type ConnectorCommitBatchResult,
  type ConnectorInvokeContext,
  type ConnectorInvokeResult,
  type OccFingerprintRecord,
  type OccSnapshotInput,
  type PostgresOpDiff,
  type PostgresRowDiff,
  type ReversibilityTier,
  type StagedOpRecord,
  type ToolDescriptor,
} from '@kezar/core';
import type { PgClient, PgExecutor } from './pg-executor.js';
import {
  appendReturningClause,
  augmentSelectWithOcc,
  buildPreImageQuery,
  normalizeSqlRefs,
  parseAndValidateSql,
  SqlGuardError,
} from './sql-guard.js';

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalJson(v)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`;
}

function hashRow(row: Record<string, unknown>): string {
  return createHash('sha256').update(canonicalJson(row)).digest('hex');
}

function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

/**
 * Compacts $n parameter references in a SQL fragment (such as a pre-image WHERE query)
 * so unused SET parameters don't cause bind-count mismatches in Postgres.
 */
function compactSqlParams(
  sqlFragment: string,
  fullParams: unknown[],
): { sql: string; params: unknown[] } {
  const mapping = new Map<number, number>();
  const compactParams: unknown[] = [];

  let out = '';
  let i = 0;
  const len = sqlFragment.length;
  while (i < len) {
    const ch = sqlFragment[i];
    if (ch === "'") {
      const start = i;
      i++;
      while (i < len) {
        if (sqlFragment[i] === "'" && sqlFragment[i + 1] === "'") i += 2;
        else if (sqlFragment[i] === "'") {
          i++;
          break;
        } else i++;
      }
      out += sqlFragment.slice(start, i);
      continue;
    }
    if (ch === '"') {
      const start = i;
      i++;
      while (i < len) {
        if (sqlFragment[i] === '"' && sqlFragment[i + 1] === '"') i += 2;
        else if (sqlFragment[i] === '"') {
          i++;
          break;
        } else i++;
      }
      out += sqlFragment.slice(start, i);
      continue;
    }
    if (ch === '$') {
      const m = /^(\d+)\b/.exec(sqlFragment.slice(i + 1));
      if (m) {
        const oldIdx = Number(m[1]);
        let newIdx = mapping.get(oldIdx);
        if (newIdx === undefined) {
          compactParams.push(fullParams[oldIdx - 1]);
          newIdx = compactParams.length;
          mapping.set(oldIdx, newIdx);
        }
        out += `$${newIdx}`;
        i += 1 + m[1].length;
        continue;
      }
    }
    out += ch;
    i++;
  }
  return { sql: out, params: compactParams };
}

function resolveSqlParamsWithLookup(
  params: unknown[],
  refParamIndices: Map<number, string>,
  lookup: Record<string, unknown>,
  fallbackToSymbolic = true,
): unknown[] {
  return params.map((p, idx) => {
    const paramNumber = idx + 1;
    const refToken = refParamIndices.get(paramNumber);
    if (refToken) {
      if (refToken in lookup) return lookup[refToken];
      if (fallbackToSymbolic) return refToken;
      throw new KezarError('UNRESOLVED_REF', `Missing resolved value for ${refToken}`, 400);
    }
    if (typeof p === 'string' && p in lookup) {
      return lookup[p];
    }
    return substituteRefsSafe(p, lookup, fallbackToSymbolic);
  });
}

function substituteRefsSafe(
  val: unknown,
  lookup: Record<string, unknown>,
  fallbackToSymbolic: boolean,
): unknown {
  if (typeof val === 'string') {
    if (fallbackToSymbolic) {
      try {
        return substituteRefs(val, lookup);
      } catch {
        return val;
      }
    }
    return substituteRefs(val, lookup);
  }
  if (Array.isArray(val)) {
    return val.map((item) => substituteRefsSafe(item, lookup, fallbackToSymbolic));
  }
  if (val && typeof val === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      out[k] = substituteRefsSafe(v, lookup, fallbackToSymbolic);
    }
    return out;
  }
  return val;
}

interface TableMeta {
  schema: string;
  table: string;
  primaryKeys: string[];
}

export interface PostgresConnectorOptions {
  requireWhereClause?: boolean;
}

export class PostgresConnector implements Connector {
  readonly name = 'postgres' as const;
  private readonly executor: PgExecutor;
  private readonly requireWhereClause: boolean;
  private tableMeta = new Map<string, TableMeta>();
  private initialized = false;

  constructor(executor: PgExecutor, options: PostgresConnectorOptions = {}) {
    this.executor = executor;
    this.requireWhereClause = options.requireWhereClause ?? true;
  }

  async init(): Promise<void> {
    const tablesRes = await this.executor.query(`
      SELECT table_schema, table_name
      FROM information_schema.tables
      WHERE table_type = 'BASE TABLE'
        AND table_schema NOT IN ('pg_catalog', 'information_schema')
      ORDER BY table_schema, table_name
    `);

    const pkRes = await this.executor.query(`
      SELECT n.nspname AS schema_name,
             c.relname AS table_name,
             a.attname AS col_name,
             array_position(i.indkey, a.attnum) AS pos
      FROM pg_index i
      JOIN pg_class c ON c.oid = i.indrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = ANY(i.indkey)
      WHERE i.indisprimary
        AND n.nspname NOT IN ('pg_catalog', 'information_schema')
      ORDER BY n.nspname, c.relname, pos
    `);

    const map = new Map<string, TableMeta>();
    for (const row of tablesRes.rows) {
      const schema = String(row.table_schema);
      const table = String(row.table_name);
      map.set(`${schema}.${table}`, { schema, table, primaryKeys: [] });
    }
    for (const row of pkRes.rows) {
      const schema = String(row.schema_name);
      const table = String(row.table_name);
      const key = `${schema}.${table}`;
      const existing = map.get(key) ?? { schema, table, primaryKeys: [] };
      existing.primaryKeys.push(String(row.col_name));
      map.set(key, existing);
    }
    this.tableMeta = map;
    this.initialized = true;
  }

  async close(): Promise<void> {
    await this.executor.close();
  }

  listTools(): ToolDescriptor[] {
    return [
      {
        name: 'pg_describe_schema',
        connector: 'postgres',
        description: 'List Postgres tables, columns, and primary keys.',
        reversibility_tier: 'R0',
      },
      {
        name: 'pg_query',
        connector: 'postgres',
        description: 'Execute a read-only SELECT query with session RYOW staging visibility.',
        reversibility_tier: 'R0',
      },
      {
        name: 'pg_execute',
        connector: 'postgres',
        description: 'Stage a single-statement INSERT, UPDATE, or DELETE (with WHERE) without mutating live Postgres.',
        reversibility_tier: 'R1',
      },
    ];
  }

  private async ensureInit(): Promise<void> {
    if (!this.initialized) {
      await this.init();
    }
  }

  private getPrimaryKeys(schema: string, table: string): string[] {
    const meta = this.tableMeta.get(`${schema}.${table}`);
    return meta?.primaryKeys ?? [];
  }

  private async replayPriorPgOps(
    client: PgClient,
    priorOps: StagedOpRecord[],
    refPreviewLookup: Record<string, unknown>,
  ): Promise<{ ephemeralLookup: Record<string, unknown>; insertedKeys: Set<string> }> {
    const ephemeralLookup: Record<string, unknown> = { ...refPreviewLookup };
    const insertedKeys = new Set<string>();
    for (const op of priorOps) {
      if (op.connector !== 'postgres' || op.tool_name !== 'pg_execute') continue;
      const rawSql = String(op.input_json.sql ?? '');
      const rawParams = Array.isArray(op.input_json.params) ? op.input_json.params : [];
      const norm = normalizeSqlRefs(rawSql, rawParams);
      const bound = resolveSqlParamsWithLookup(norm.params, norm.refParamIndices, ephemeralLookup, true);
      const parsed = parseAndValidateSql(norm.sql, 'execute', {
        requireWhereClause: this.requireWhereClause,
      });
      const pkCols = this.getPrimaryKeys(parsed.schema, parsed.table);

      if (parsed.kind === 'insert' && pkCols.length > 0) {
        const targetRef = parsed.alias ?? parsed.table;
        const retSql = appendReturningClause(norm.sql, pkCols, targetRef, parsed.hasReturning);
        const res = await client.query(retSql, bound);
        for (let rowIdx = 0; rowIdx < res.rows.length; rowIdx++) {
          const pk = res.rows[rowIdx].__pk as Record<string, unknown>;
          insertedKeys.add(`${parsed.schema}.${parsed.table}:${canonicalJson(pk)}`);
          if (res.rows.length > 1) {
            for (const col of pkCols) {
              ephemeralLookup[`$ref:pg.${parsed.table}.step_${op.seq}.row_${rowIdx}_${col}`] = pk[col];
            }
          }
        }
        if (res.rows.length > 0) {
          const pk = res.rows[0].__pk as Record<string, unknown>;
          for (const col of pkCols) {
            ephemeralLookup[`$ref:pg.${parsed.table}.step_${op.seq}.${col}`] = pk[col];
          }
        }
      } else {
        await client.query(norm.sql, bound);
      }
    }
    return { ephemeralLookup, insertedKeys };
  }

  async invoke(
    ctx: ConnectorInvokeContext,
    toolName: string,
    input: Record<string, unknown>,
  ): Promise<ConnectorInvokeResult> {
    await this.ensureInit();

    if (toolName === 'pg_describe_schema') {
      const colRes = await this.executor.query(`
        SELECT table_schema, table_name, column_name, data_type, is_nullable
        FROM information_schema.columns
        WHERE table_schema NOT IN ('pg_catalog', 'information_schema')
        ORDER BY table_schema, table_name, ordinal_position
      `);
      const colsByTable = new Map<string, Array<{ column: string; type: string; nullable: boolean }>>();
      for (const r of colRes.rows) {
        const key = `${r.table_schema}.${r.table_name}`;
        const list = colsByTable.get(key) ?? [];
        list.push({
          column: String(r.column_name),
          type: String(r.data_type),
          nullable: r.is_nullable === 'YES',
        });
        colsByTable.set(key, list);
      }
      const tables = [...this.tableMeta.entries()].map(([key, meta]) => ({
        schema: meta.schema,
        table: meta.table,
        primary_keys: meta.primaryKeys,
        columns: colsByTable.get(key) ?? [],
      }));
      return {
        reversibilityTier: 'R0',
        virtualOutput: { tables },
        symbolicRefsProduced: {},
        diff: null,
        occSnapshots: [],
        isReadOnly: true,
      };
    }

    if (toolName === 'pg_query') {
      const rawSql = input.sql;
      if (typeof rawSql !== 'string' || !rawSql.trim()) {
        throw new KezarError('INVALID_INPUT', 'pg_query requires a non-empty sql string');
      }
      const rawParams = Array.isArray(input.params) ? input.params : [];
      const norm = normalizeSqlRefs(rawSql, rawParams);
      let parsed;
      try {
        parsed = parseAndValidateSql(norm.sql, 'query');
      } catch (err) {
        if (err instanceof SqlGuardError) {
          throw new KezarError(err.code, err.message, 400);
        }
        throw err;
      }

      const boundParams = resolveSqlParamsWithLookup(
        norm.params,
        norm.refParamIndices,
        ctx.refPreviewLookup,
        true,
      );
      const hasPriorPgWrites = ctx.priorOps.some(
        (o) => o.connector === 'postgres' && o.tool_name === 'pg_execute',
      );
      const pkCols =
        !parsed.hasAggregatesOrJoins && parsed.table
          ? this.getPrimaryKeys(parsed.schema, parsed.table)
          : [];
      const canSnapshotOcc = !parsed.hasAggregatesOrJoins && pkCols.length > 0;

      const execQuery = async (
        client: PgClient,
        queryParams: unknown[],
        insertedKeys: Set<string>,
      ) => {
        if (canSnapshotOcc) {
          const targetRef = parsed.alias ?? parsed.table;
          const augSql = augmentSelectWithOcc(norm.sql, pkCols, targetRef);
          const res = await client.query(augSql, queryParams);
          const occSnapshots: OccSnapshotInput[] = [];
          const cleanRows: Record<string, unknown>[] = [];
          const captureOcc = res.rows.length <= 100;

          for (const row of res.rows) {
            const pk = row.__sg_pk as Record<string, unknown>;
            const xmin = String(row.__sg_xmin);
            const fullRow = row.__sg_row as Record<string, unknown>;
            if (captureOcc && pk && fullRow) {
              const fullKey = `${parsed.schema}.${parsed.table}:${canonicalJson(pk)}`;
              if (!insertedKeys.has(fullKey)) {
                occSnapshots.push({
                  resource_type: 'pg_row',
                  resource_key: fullKey,
                  fingerprint_hash: `${xmin}:${hashRow(fullRow)}`,
                  snapshot_json: { __xmin: xmin, ...fullRow },
                });
              }
            }
            const clean: Record<string, unknown> = {};
            for (const [k, v] of Object.entries(row)) {
              if (k !== '__sg_pk' && k !== '__sg_xmin' && k !== '__sg_row') {
                clean[k] = v;
              }
            }
            cleanRows.push(clean);
          }
          return { cleanRows, occSnapshots };
        }

        const res = await client.query(norm.sql, queryParams);
        return { cleanRows: res.rows, occSnapshots: [] as OccSnapshotInput[] };
      };

      const result = hasPriorPgWrites
        ? await this.executor.withEphemeralTransaction(async (client) => {
            const { ephemeralLookup, insertedKeys } = await this.replayPriorPgOps(
              client,
              ctx.priorOps,
              ctx.refPreviewLookup,
            );
            const replayedParams = resolveSqlParamsWithLookup(
              norm.params,
              norm.refParamIndices,
              ephemeralLookup,
              true,
            );
            return execQuery(client, replayedParams, insertedKeys);
          })
        : await this.executor.withTransaction('read_only', (client) =>
            execQuery(client, boundParams, new Set()),
          );

      return {
        reversibilityTier: 'R0',
        virtualOutput: { rows: result.cleanRows, row_count: result.cleanRows.length },
        symbolicRefsProduced: {},
        symbolicRefsConsumed: [...new Set([...norm.refsFound, ...extractRefs(rawParams)])],
        diff: null,
        occSnapshots: result.occSnapshots,
        isReadOnly: true,
      };
    }

    if (toolName === 'pg_execute') {
      const rawSql = input.sql;
      if (typeof rawSql !== 'string' || !rawSql.trim()) {
        throw new KezarError('INVALID_INPUT', 'pg_execute requires a non-empty sql string');
      }
      const rawParams = Array.isArray(input.params) ? input.params : [];
      const norm = normalizeSqlRefs(rawSql, rawParams);
      let parsed;
      try {
        parsed = parseAndValidateSql(norm.sql, 'execute', {
          requireWhereClause: this.requireWhereClause,
        });
      } catch (err) {
        if (err instanceof SqlGuardError) {
          throw new KezarError(err.code, err.message, 400);
        }
        throw err;
      }

      const pkCols = this.getPrimaryKeys(parsed.schema, parsed.table);
      if (pkCols.length === 0) {
        throw new KezarError(
          'PG_NO_PRIMARY_KEY',
          `Table "${parsed.schema}.${parsed.table}" has no primary key; Kezar requires primary keys for safe diffing and OCC.`,
          400,
        );
      }

      const staged = await this.executor.withEphemeralTransaction(async (client) => {
        const { ephemeralLookup, insertedKeys } = await this.replayPriorPgOps(
          client,
          ctx.priorOps,
          ctx.refPreviewLookup,
        );
        const execParams = resolveSqlParamsWithLookup(
          norm.params,
          norm.refParamIndices,
          ephemeralLookup,
          true,
        );

        const preMap = new Map<string, { xmin: string; row: Record<string, unknown>; pk: Record<string, unknown> }>();
        const occSnapshots: OccSnapshotInput[] = [];

        if (parsed.kind === 'update' || parsed.kind === 'delete') {
          const preSqlRaw = buildPreImageQuery(parsed, pkCols);
          const preComp = compactSqlParams(preSqlRaw, execParams);
          const preRes = await client.query(preComp.sql, preComp.params);
          if (preRes.rows.length > 1000) {
            throw new KezarError(
              'BLAST_RADIUS_EXCEEDED',
              `Staged ${parsed.kind.toUpperCase()} matched > 1000 rows; aborted fail-closed.`,
              400,
            );
          }
          for (const r of preRes.rows) {
            const pk = r.__pk as Record<string, unknown>;
            const xmin = String(r.__xmin);
            const fullRow = r.__row as Record<string, unknown>;
            const pkKey = canonicalJson(pk);
            const fullKey = `${parsed.schema}.${parsed.table}:${pkKey}`;
            preMap.set(pkKey, { xmin, row: fullRow, pk });
            if (!insertedKeys.has(fullKey)) {
              occSnapshots.push({
                resource_type: 'pg_row',
                resource_key: fullKey,
                fingerprint_hash: `${xmin}:${hashRow(fullRow)}`,
                snapshot_json: { __xmin: xmin, ...fullRow },
              });
            }
          }
        }

        const targetRef = parsed.alias ?? parsed.table;
        const retSql = appendReturningClause(norm.sql, pkCols, targetRef, parsed.hasReturning);
        const execRes = await client.query(retSql, execParams);

        const rowDiffs: PostgresRowDiff[] = [];
        const previewRows: Record<string, unknown>[] = [];
        const symbolicRefsProduced: Record<string, string> = {};
        const previewPk: Record<string, unknown> = {};

        for (const r of execRes.rows) {
          const pk = r.__pk as Record<string, unknown>;
          const post = r.__post as Record<string, unknown>;
          const pkKey = canonicalJson(pk);
          const fullKey = `${parsed.schema}.${parsed.table}:${pkKey}`;
          const isStagedInsert = insertedKeys.has(fullKey);
          previewRows.push(post);

          if (parsed.kind === 'insert') {
            rowDiffs.push({
              pk,
              before: null,
              after: post,
              changed_columns: Object.keys(post),
            });
          } else if (parsed.kind === 'update') {
            const pre = preMap.get(pkKey)?.row ?? null;
            const changed: string[] = [];
            if (pre) {
              for (const k of new Set([...Object.keys(pre), ...Object.keys(post)])) {
                if (canonicalJson(pre[k]) !== canonicalJson(post[k])) {
                  changed.push(k);
                }
              }
            }
            rowDiffs.push({
              pk,
              before: pre,
              after: post,
              changed_columns: changed,
              ...(isStagedInsert ? { is_staged_insert_row: true } : {}),
            });
          } else if (parsed.kind === 'delete') {
            const pre = preMap.get(pkKey)?.row ?? post;
            rowDiffs.push({
              pk,
              before: pre,
              after: null,
              changed_columns: [],
              ...(isStagedInsert ? { is_staged_insert_row: true } : {}),
            });
          }
        }

        const rowRefs: Array<Record<string, string>> = [];
        if (parsed.kind === 'insert' && execRes.rows.length > 0) {
          const firstPk = execRes.rows[0].__pk as Record<string, unknown>;
          for (const col of pkCols) {
            const refKey = `$ref:pg.${parsed.table}.step_${ctx.seq}.${col}`;
            symbolicRefsProduced[refKey] = String(firstPk[col]);
            previewPk[col] = firstPk[col];
          }
          if (execRes.rows.length > 1) {
            for (let rowIdx = 0; rowIdx < execRes.rows.length; rowIdx++) {
              const rowPk = execRes.rows[rowIdx].__pk as Record<string, unknown>;
              const perRow: Record<string, string> = {};
              for (const col of pkCols) {
                const rowRefKey = `$ref:pg.${parsed.table}.step_${ctx.seq}.row_${rowIdx}_${col}`;
                symbolicRefsProduced[rowRefKey] = String(rowPk[col]);
                perRow[col] = rowRefKey;
              }
              rowRefs.push(perRow);
            }
          }
        }

        const tier: ReversibilityTier = parsed.kind === 'delete' ? 'R2' : 'R1';
        const diff: PostgresOpDiff = {
          kind: 'postgres',
          table: `${parsed.schema}.${parsed.table}`,
          operation: parsed.kind as 'insert' | 'update' | 'delete',
          rows: rowDiffs,
        };

        const virtualOutput: Record<string, unknown> = {
          staged: true,
          operation: parsed.kind,
          table: `${parsed.schema}.${parsed.table}`,
          rows_affected: rowDiffs.length,
          rows: previewRows,
        };
        if (Object.keys(symbolicRefsProduced).length > 0) {
          virtualOutput.preview_pk = previewPk;
          virtualOutput.refs = Object.fromEntries(
            pkCols.map((col) => [col, `$ref:pg.${parsed.table}.step_${ctx.seq}.${col}`]),
          );
          if (rowRefs.length > 1) {
            virtualOutput.row_refs = rowRefs;
          }
          virtualOutput.hint =
            'Pass the symbolic $ref token(s) from `refs` in downstream SQL/Stripe/Email calls so live commit binds the committed primary key.';
        }

        return { tier, virtualOutput, symbolicRefsProduced, diff, occSnapshots };
      });

      return {
        reversibilityTier: staged.tier,
        virtualOutput: staged.virtualOutput,
        symbolicRefsProduced: staged.symbolicRefsProduced,
        symbolicRefsConsumed: [...new Set([...norm.refsFound, ...extractRefs(rawParams)])],
        diff: staged.diff,
        occSnapshots: staged.occSnapshots,
        isReadOnly: false,
      };
    }

    throw new KezarError('UNKNOWN_TOOL_BLOCKED', `Unknown Postgres tool: ${toolName}`, 400);
  }

  async checkOcc(fingerprints: OccFingerprintRecord[]): Promise<ConflictDetail[]> {
    await this.ensureInit();
    const pgFps = fingerprints.filter((f) => f.connector === 'postgres' && f.resource_type === 'pg_row');
    if (pgFps.length === 0) return [];

    const conflicts: ConflictDetail[] = [];
    for (const fp of pgFps) {
      const colonIdx = fp.resource_key.indexOf(':');
      if (colonIdx === -1) continue;
      const fullTable = fp.resource_key.slice(0, colonIdx);
      const pk = JSON.parse(fp.resource_key.slice(colonIdx + 1)) as Record<string, unknown>;
      const [schema, table] = fullTable.includes('.') ? fullTable.split('.', 2) : ['public', fullTable];
      const pkCols = Object.keys(pk);
      const whereClause = pkCols.map((c, i) => `${quoteIdent(c)} = $${i + 1}`).join(' AND ');
      const values = pkCols.map((c) => pk[c]);

      const res = await this.executor.query(
        `SELECT xmin::text AS __xmin, to_jsonb(t) AS __row FROM ${quoteIdent(schema)}.${quoteIdent(table)} t WHERE ${whereClause}`,
        values,
      );

      if (res.rows.length === 0) {
        conflicts.push({
          connector: 'postgres',
          resource_type: 'pg_row',
          resource_key: fp.resource_key,
          expected: fp.snapshot_json,
          actual: null,
          reason: `Row ${fp.resource_key} was deleted out-of-band before merge.`,
        });
        continue;
      }

      const liveRow = res.rows[0].__row as Record<string, unknown>;
      const liveXmin = String(res.rows[0].__xmin);
      const liveHash = `${liveXmin}:${hashRow(liveRow)}`;
      if (liveHash !== fp.fingerprint_hash) {
        conflicts.push({
          connector: 'postgres',
          resource_type: 'pg_row',
          resource_key: fp.resource_key,
          expected: fp.snapshot_json,
          actual: { __xmin: liveXmin, ...liveRow },
          reason: `Live row ${fp.resource_key} changed since staging (xmin/data drift).`,
        });
      }
    }
    return conflicts;
  }

  async commitBatch(
    ops: StagedOpRecord[],
    resolvedInputsByOpId: Map<string, Record<string, unknown>>,
    _sessionId: string,
    liveRefs?: Record<string, unknown>,
  ): Promise<ConnectorCommitBatchResult> {
    await this.ensureInit();
    if (ops.length === 0) return { results: [] };

    return this.executor.withTransaction('read_write', async (client) => {
      const batchRefs: Record<string, unknown> = { ...(liveRefs ?? {}) };
      const seenPreImages = new Set<string>();
      const results: ConnectorCommitBatchResult['results'] = [];

      for (const op of ops) {
        const resolvedInput = resolvedInputsByOpId.get(op.id) ?? op.input_json;
        const rawSql = String(resolvedInput.sql ?? '');
        const rawParams = Array.isArray(resolvedInput.params) ? resolvedInput.params : [];
        const norm = normalizeSqlRefs(rawSql, rawParams);
        const parsed = parseAndValidateSql(norm.sql, 'execute', {
          requireWhereClause: this.requireWhereClause,
        });
        const pkCols = this.getPrimaryKeys(parsed.schema, parsed.table);

        // Lock & verify pre-images on first touch of each live PK in this batch
        if ((parsed.kind === 'update' || parsed.kind === 'delete') && op.diff_json?.kind === 'postgres') {
          for (const rowDiff of op.diff_json.rows) {
            if (rowDiff.is_staged_insert_row) continue;
            const pkKey = `${parsed.schema}.${parsed.table}:${canonicalJson(rowDiff.pk)}`;
            if (seenPreImages.has(pkKey)) continue;
            seenPreImages.add(pkKey);

            const cols = Object.keys(rowDiff.pk);
            const whereClause = cols.map((c, i) => `${quoteIdent(c)} = $${i + 1}`).join(' AND ');
            const lockRes = await client.query(
              `SELECT xmin::text AS __xmin, to_jsonb(t) AS __row FROM ${quoteIdent(parsed.schema)}.${quoteIdent(parsed.table)} t WHERE ${whereClause} FOR UPDATE NOWAIT`,
              cols.map((c) => rowDiff.pk[c]),
            );
            if (lockRes.rows.length === 0) {
              throw new KezarError('OCC_CONFLICT', `Row ${pkKey} disappeared before commit.`, 409);
            }
            if (rowDiff.before) {
              const liveRow = lockRes.rows[0].__row as Record<string, unknown>;
              if (hashRow(liveRow) !== hashRow(rowDiff.before)) {
                throw new KezarError(
                  'OCC_CONFLICT',
                  `Row ${pkKey} changed concurrently before commit lock.`,
                  409,
                );
              }
            }
          }
        }

        const boundParams = resolveSqlParamsWithLookup(
          norm.params,
          norm.refParamIndices,
          batchRefs,
          false,
        );
        const targetRef = parsed.alias ?? parsed.table;
        const retSql = appendReturningClause(norm.sql, pkCols, targetRef, parsed.hasReturning);
        const execRes = await client.query(retSql, boundParams);

        if (
          (parsed.kind === 'update' || parsed.kind === 'delete') &&
          op.diff_json?.kind === 'postgres' &&
          execRes.rows.length !== op.diff_json.rows.length
        ) {
          throw new KezarError(
            'OCC_CONFLICT',
            `Concurrent mutation changed affected row count for ${parsed.schema}.${parsed.table} (expected ${op.diff_json.rows.length}, got ${execRes.rows.length}).`,
            409,
          );
        }

        const committedRows = execRes.rows.map((r) => r.__post as Record<string, unknown>);
        const producedRefs: Record<string, unknown> = {};
        if (parsed.kind === 'insert' && execRes.rows.length > 0) {
          const firstPk = execRes.rows[0].__pk as Record<string, unknown>;
          for (const col of pkCols) {
            const refKey = `$ref:pg.${parsed.table}.step_${op.seq}.${col}`;
            producedRefs[refKey] = firstPk[col];
            batchRefs[refKey] = firstPk[col];
          }
          if (execRes.rows.length > 1) {
            for (let rowIdx = 0; rowIdx < execRes.rows.length; rowIdx++) {
              const rowPk = execRes.rows[rowIdx].__pk as Record<string, unknown>;
              for (const col of pkCols) {
                const rowRefKey = `$ref:pg.${parsed.table}.step_${op.seq}.row_${rowIdx}_${col}`;
                producedRefs[rowRefKey] = rowPk[col];
                batchRefs[rowRefKey] = rowPk[col];
              }
            }
          }
        }

        results.push({
          opId: op.id,
          liveOutput: {
            committed: true,
            rows_affected: committedRows.length,
            rows: committedRows,
            pks: execRes.rows.map((r) => r.__pk as Record<string, unknown>),
          },
          producedRefs,
        });
      }

      return { results };
    });
  }

  async compensate(op: StagedOpRecord, _sessionId: string): Promise<void> {
    await this.ensureInit();
    if (op.connector !== 'postgres' || op.diff_json?.kind !== 'postgres') return;
    const diff = op.diff_json;
    const [schema, table] = diff.table.includes('.') ? diff.table.split('.', 2) : ['public', diff.table];
    const qualified = `${quoteIdent(schema)}.${quoteIdent(table)}`;
    const liveRows = op.live_output_json?.rows as Array<Record<string, unknown>> | undefined;

    await this.executor.withTransaction('read_write', async (client) => {
      if (diff.operation === 'insert') {
        const livePks = (op.live_output_json?.pks as Array<Record<string, unknown>> | undefined) ??
          diff.rows.map((r) => r.pk);
        for (let idx = 0; idx < livePks.length; idx++) {
          const pk = livePks[idx];
          const cols = Object.keys(pk);
          const where = cols.map((c, i) => `${quoteIdent(c)} = $${i + 1}`).join(' AND ');
          const pkVals = cols.map((c) => pk[c]);
          const lockRes = await client.query(
            `SELECT to_jsonb(t) AS __row FROM ${qualified} t WHERE ${where} FOR UPDATE NOWAIT`,
            pkVals,
          );
          if (lockRes.rows.length > 0) {
            const expectedRow = liveRows?.[idx] ?? diff.rows[idx]?.after;
            if (expectedRow && hashRow(lockRes.rows[0].__row as Record<string, unknown>) !== hashRow(expectedRow)) {
              throw new KezarError(
                'COMPENSATION_CONFLICT',
                `Inserted row in ${diff.table} was modified externally before Saga rollback.`,
                409,
              );
            }
            await client.query(`DELETE FROM ${qualified} WHERE ${where}`, pkVals);
          }
        }
        return;
      }

      if (diff.operation === 'update') {
        const livePks = op.live_output_json?.pks as Array<Record<string, unknown>> | undefined;
        const liveRowByPk = new Map<string, Record<string, unknown>>();
        if (liveRows) {
          for (let i = 0; i < liveRows.length; i++) {
            const pkObj = livePks?.[i] ?? diff.rows[i]?.pk;
            if (pkObj) {
              liveRowByPk.set(canonicalJson(pkObj), liveRows[i]);
            }
          }
        }
        for (let idx = 0; idx < diff.rows.length; idx++) {
          const rowDiff = diff.rows[idx];
          if (!rowDiff.before) continue;
          const rawPkKey = canonicalJson(rowDiff.pk);
          const targetPk =
            rowDiff.is_staged_insert_row || !liveRowByPk.has(rawPkKey)
              ? (livePks?.[idx] ?? rowDiff.pk)
              : rowDiff.pk;
          const pkCols = Object.keys(targetPk);
          const pkWhere = pkCols.map((c, i) => `${quoteIdent(c)} = $${i + 1}`).join(' AND ');
          const pkVals = pkCols.map((c) => targetPk[c]);
          const lockRes = await client.query(
            `SELECT to_jsonb(t) AS __row FROM ${qualified} t WHERE ${pkWhere} FOR UPDATE NOWAIT`,
            pkVals,
          );
          if (lockRes.rows.length === 0) {
            throw new KezarError(
              'COMPENSATION_CONFLICT',
              `Updated row in ${diff.table} disappeared before Saga rollback.`,
              409,
            );
          }
          const expectedAfter = liveRowByPk.get(canonicalJson(targetPk)) ?? rowDiff.after;
          if (expectedAfter && hashRow(lockRes.rows[0].__row as Record<string, unknown>) !== hashRow(expectedAfter)) {
            throw new KezarError(
              'COMPENSATION_CONFLICT',
              `Updated row in ${diff.table} drifted externally before Saga rollback.`,
              409,
            );
          }

          const updateCols = Object.keys(rowDiff.before).filter((c) => !pkCols.includes(c));
          if (updateCols.length === 0) continue;
          const setSql = updateCols.map((c, i) => `${quoteIdent(c)} = $${i + 1}`).join(', ');
          const whereSql = pkCols
            .map((c, i) => `${quoteIdent(c)} = $${updateCols.length + i + 1}`)
            .join(' AND ');
          const vals = [
            ...updateCols.map((c) => rowDiff.before![c]),
            ...pkVals,
          ];
          await client.query(`UPDATE ${qualified} SET ${setSql} WHERE ${whereSql}`, vals);
        }
        return;
      }

      if (diff.operation === 'delete') {
        const livePks = op.live_output_json?.pks as Array<Record<string, unknown>> | undefined;
        for (let idx = 0; idx < diff.rows.length; idx++) {
          const rowDiff = diff.rows[idx];
          if (!rowDiff.before) continue;
          const livePk = livePks?.[idx];
          const restoredRow = livePk ? { ...rowDiff.before, ...livePk } : rowDiff.before;
          const cols = Object.keys(restoredRow);
          const colList = cols.map((c) => quoteIdent(c)).join(', ');
          const placeholders = cols.map((_, i) => `$${i + 1}`).join(', ');
          await client.query(
            `INSERT INTO ${qualified} (${colList}) VALUES (${placeholders})`,
            cols.map((c) => restoredRow[c]),
          );
        }
      }
    });
  }
}
