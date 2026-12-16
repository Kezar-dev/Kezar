import {
  parse,
  toSql,
  type DeleteStatement,
  type Expr,
  type From,
  type InsertStatement,
  type SelectFromStatement,
  type Statement,
  type UpdateStatement,
} from 'pgsql-ast-parser';
import { REF_PATTERN_SOURCE } from '@kezar/core';

export class SqlGuardError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'SqlGuardError';
    this.code = code;
  }
}

export interface NormalizedSqlRefs {
  sql: string;
  params: unknown[];
  refParamIndices: Map<number, string>;
  refsFound: string[];
}

function isIdentChar(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9_$]/.test(ch);
}

function skipLineComment(sql: string, i: number): number {
  let j = i + 2;
  while (j < sql.length && sql[j] !== '\n') j++;
  return j;
}

function skipNestedBlockComment(sql: string, i: number): number {
  let j = i + 2;
  let depth = 1;
  while (j < sql.length && depth > 0) {
    if (sql[j] === '/' && sql[j + 1] === '*') {
      depth++;
      j += 2;
    } else if (sql[j] === '*' && sql[j + 1] === '/') {
      depth--;
      j += 2;
    } else {
      j++;
    }
  }
  return j;
}

function skipSingleQuoted(sql: string, quoteIdx: number, allowBackslashEscape: boolean): number {
  let j = quoteIdx + 1;
  while (j < sql.length) {
    if (allowBackslashEscape && sql[j] === '\\') {
      j += 2;
      continue;
    }
    if (sql[j] === "'" && sql[j + 1] === "'") {
      j += 2;
      continue;
    }
    if (sql[j] === "'") {
      return j + 1;
    }
    j++;
  }
  return sql.length;
}

function skipDoubleQuoted(sql: string, i: number): number {
  let j = i + 1;
  while (j < sql.length) {
    if (sql[j] === '"' && sql[j + 1] === '"') j += 2;
    else if (sql[j] === '"') return j + 1;
    else j++;
  }
  return sql.length;
}

function matchDollarQuoteEnd(sql: string, i: number): number | null {
  const tagMatch = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i));
  if (!tagMatch) return null;
  const tag = tagMatch[0];
  const endIdx = sql.indexOf(tag, i + tag.length);
  if (endIdx === -1) return sql.length;
  return endIdx + tag.length;
}

function findMaxParamIndex(sql: string): number {
  let max = 0;
  let i = 0;
  const len = sql.length;
  while (i < len) {
    const ch = sql[i];
    if (ch === '-' && sql[i + 1] === '-') {
      i = skipLineComment(sql, i);
      continue;
    }
    if (ch === '/' && sql[i + 1] === '*') {
      i = skipNestedBlockComment(sql, i);
      continue;
    }
    if ((ch === 'E' || ch === 'e') && sql[i + 1] === "'" && !isIdentChar(sql[i - 1])) {
      i = skipSingleQuoted(sql, i + 1, true);
      continue;
    }
    if (ch === "'") {
      i = skipSingleQuoted(sql, i, false);
      continue;
    }
    if (ch === '"') {
      i = skipDoubleQuoted(sql, i);
      continue;
    }
    if (ch === '$') {
      const dqEnd = matchDollarQuoteEnd(sql, i);
      if (dqEnd !== null) {
        i = dqEnd;
        continue;
      }
      const numMatch = /^(\d+)\b/.exec(sql.slice(i + 1));
      if (numMatch) {
        max = Math.max(max, Number(numMatch[1]));
        i += 1 + numMatch[1].length;
        continue;
      }
    }
    i++;
  }
  return max;
}

export function normalizeSqlRefs(sql: string, initialParams: unknown[] = []): NormalizedSqlRefs {
  const params = [...initialParams];
  const maxExisting = findMaxParamIndex(sql);
  let nextParam = Math.max(maxExisting, params.length) + 1;
  const refParamIndices = new Map<number, string>();
  const refsFound: string[] = [];
  const exactRefRe = new RegExp(`^${REF_PATTERN_SOURCE}$`);
  const tokenRefRe = new RegExp(`^${REF_PATTERN_SOURCE}`);

  let out = '';
  let i = 0;
  const len = sql.length;

  while (i < len) {
    const ch = sql[i];

    if (ch === '-' && sql[i + 1] === '-') {
      const end = skipLineComment(sql, i);
      out += sql.slice(i, end);
      i = end;
      continue;
    }

    if (ch === '/' && sql[i + 1] === '*') {
      const end = skipNestedBlockComment(sql, i);
      out += sql.slice(i, end);
      i = end;
      continue;
    }

    if ((ch === 'E' || ch === 'e') && sql[i + 1] === "'" && !isIdentChar(sql[i - 1])) {
      const end = skipSingleQuoted(sql, i + 1, true);
      out += sql.slice(i, end);
      i = end;
      continue;
    }

    if (ch === "'") {
      const end = skipSingleQuoted(sql, i, false);
      const inner = sql.slice(i + 1, end - 1);
      if (end <= len && sql[end - 1] === "'" && exactRefRe.test(inner)) {
        const paramIdx = nextParam++;
        params[paramIdx - 1] = inner;
        refParamIndices.set(paramIdx, inner);
        refsFound.push(inner);
        out += `$${paramIdx}`;
      } else {
        out += sql.slice(i, end);
      }
      i = end;
      continue;
    }

    if (ch === '"') {
      const end = skipDoubleQuoted(sql, i);
      out += sql.slice(i, end);
      i = end;
      continue;
    }

    if (ch === '$') {
      const dqEnd = matchDollarQuoteEnd(sql, i);
      if (dqEnd !== null) {
        out += sql.slice(i, dqEnd);
        i = dqEnd;
        continue;
      }

      const refMatch = tokenRefRe.exec(sql.slice(i));
      if (refMatch) {
        const refToken = refMatch[0];
        const paramIdx = nextParam++;
        params[paramIdx - 1] = refToken;
        refParamIndices.set(paramIdx, refToken);
        refsFound.push(refToken);
        out += `$${paramIdx}`;
        i += refToken.length;
        continue;
      }
    }

    out += ch;
    i++;
  }

  return { sql: out, params, refParamIndices, refsFound };
}

export function stripTrailingCommentsAndSemicolons(sql: string): string {
  let i = 0;
  let lastCodeEnd = 0;
  const len = sql.length;

  while (i < len) {
    const ch = sql[i];
    if (/\s/.test(ch) || ch === ';') {
      i++;
      continue;
    }
    if (ch === '-' && sql[i + 1] === '-') {
      i = skipLineComment(sql, i);
      continue;
    }
    if (ch === '/' && sql[i + 1] === '*') {
      i = skipNestedBlockComment(sql, i);
      continue;
    }
    if ((ch === 'E' || ch === 'e') && sql[i + 1] === "'" && !isIdentChar(sql[i - 1])) {
      i = skipSingleQuoted(sql, i + 1, true);
      lastCodeEnd = i;
      continue;
    }
    if (ch === "'") {
      i = skipSingleQuoted(sql, i, false);
      lastCodeEnd = i;
      continue;
    }
    if (ch === '"') {
      i = skipDoubleQuoted(sql, i);
      lastCodeEnd = i;
      continue;
    }
    if (ch === '$') {
      const dqEnd = matchDollarQuoteEnd(sql, i);
      if (dqEnd !== null) {
        i = dqEnd;
        lastCodeEnd = i;
        continue;
      }
    }
    i++;
    lastCodeEnd = i;
  }

  return sql.slice(0, lastCodeEnd);
}

export interface ParsedSqlInfo {
  kind: 'select' | 'insert' | 'update' | 'delete';
  schema: string;
  table: string;
  alias?: string;
  hasWhere: boolean;
  hasAggregatesOrJoins: boolean;
  hasReturning: boolean;
  whereSql?: string;
  fromSql?: string;
  ast: Statement;
}

const AGGREGATE_NAMES = new Set([
  'count',
  'sum',
  'avg',
  'min',
  'max',
  'array_agg',
  'string_agg',
  'json_agg',
  'jsonb_agg',
  'bool_and',
  'bool_or',
]);

function exprHasAggregateOrSubquery(expr: Expr | null | undefined): boolean {
  if (!expr) return false;
  if (expr.type === 'call') {
    if (AGGREGATE_NAMES.has(expr.function.name.toLowerCase())) return true;
    return expr.args.some((a) => exprHasAggregateOrSubquery(a));
  }
  if (expr.type === 'select' || expr.type === 'union' || expr.type === 'union all') {
    return true;
  }
  if (expr.type === 'binary') {
    return exprHasAggregateOrSubquery(expr.left) || exprHasAggregateOrSubquery(expr.right);
  }
  if (expr.type === 'unary') {
    return exprHasAggregateOrSubquery(expr.operand);
  }
  if (expr.type === 'cast') {
    return exprHasAggregateOrSubquery(expr.operand);
  }
  if (expr.type === 'case') {
    return (
      exprHasAggregateOrSubquery(expr.value) ||
      expr.whens.some(
        (w) => exprHasAggregateOrSubquery(w.when) || exprHasAggregateOrSubquery(w.value),
      ) ||
      exprHasAggregateOrSubquery(expr.else)
    );
  }
  if (expr.type === 'list') {
    return expr.expressions.some((e) => exprHasAggregateOrSubquery(e));
  }
  return false;
}

function assertNoNestedLockingClauses(node: unknown): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) assertNoNestedLockingClauses(item);
    return;
  }
  const rec = node as Record<string, unknown>;
  if (rec.type === 'select' && rec.for) {
    throw new SqlGuardError(
      'SQL_LOCKING_FORBIDDEN',
      'pg_query forbids SELECT ... FOR UPDATE / FOR SHARE (including inside subqueries).',
    );
  }
  for (const [k, v] of Object.entries(rec)) {
    if (k === '_location') continue;
    assertNoNestedLockingClauses(v);
  }
}

const MUTATING_AST_TYPES = new Set([
  'insert',
  'update',
  'delete',
  'create table',
  'drop table',
  'alter table',
  'truncate table',
]);

function assertNoNestedDml(node: unknown, contextLabel: string): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) assertNoNestedDml(item, contextLabel);
    return;
  }
  const rec = node as Record<string, unknown>;
  if (typeof rec.type === 'string' && MUTATING_AST_TYPES.has(rec.type)) {
    throw new SqlGuardError(
      'SQL_NESTED_DML_FORBIDDEN',
      `${contextLabel} forbids nested "${rec.type}" statements inside subqueries or CTEs.`,
    );
  }
  for (const [k, v] of Object.entries(rec)) {
    if (k === '_location') continue;
    assertNoNestedDml(v, contextLabel);
  }
}

function validateReadOnlySelectAst(stmt: Statement): Statement {
  assertNoNestedLockingClauses(stmt);
  assertNoNestedDml(stmt, 'pg_query');
  if (stmt.type === 'select') {
    return stmt;
  }
  if (stmt.type === 'union' || stmt.type === 'union all') {
    validateReadOnlySelectAst(stmt.left as Statement);
    validateReadOnlySelectAst(stmt.right as Statement);
    return stmt;
  }
  if (stmt.type === 'with') {
    for (const b of stmt.bind) {
      validateReadOnlySelectAst(b.statement as Statement);
    }
    validateReadOnlySelectAst(stmt.in as Statement);
    return stmt;
  }
  throw new SqlGuardError(
    'SQL_FORBIDDEN_IN_QUERY',
    `pg_query only allows SELECT/UNION/WITH statements; got "${stmt.type}".`,
  );
}

function extractExprSql(rawSql: string, expr: Expr): string {
  const loc = expr._location;
  if (loc && typeof loc.start === 'number' && typeof loc.end === 'number' && loc.end > loc.start) {
    return rawSql.slice(loc.start, loc.end);
  }
  return toSql.expr(expr);
}

export interface SqlGuardOptions {
  requireWhereClause?: boolean;
}

export function parseAndValidateSql(
  sql: string,
  mode: 'query' | 'execute',
  options: SqlGuardOptions = {},
): ParsedSqlInfo {
  let stmts: Statement[];
  try {
    stmts = parse(sql, { locationTracking: true });
  } catch (err) {
    throw new SqlGuardError('SQL_PARSE_ERROR', `Invalid SQL: ${(err as Error).message}`);
  }

  if (stmts.length !== 1) {
    throw new SqlGuardError(
      'SQL_MULTI_STATEMENT',
      `Exactly one SQL statement is allowed per call; received ${stmts.length}.`,
    );
  }

  const stmt = stmts[0];

  if (mode === 'query') {
    if (stmt.type === 'with') {
      for (const b of stmt.bind) {
        validateReadOnlySelectAst(b.statement as Statement);
      }
      validateReadOnlySelectAst(stmt.in as Statement);
      return {
        kind: 'select',
        schema: 'public',
        table: '',
        hasWhere: false,
        hasAggregatesOrJoins: true,
        hasReturning: false,
        ast: stmt,
      };
    }
    const validated = validateReadOnlySelectAst(stmt);
    if (validated.type === 'union' || validated.type === 'union all') {
      return {
        kind: 'select',
        schema: 'public',
        table: '',
        hasWhere: false,
        hasAggregatesOrJoins: true,
        hasReturning: false,
        ast: validated,
      };
    }
    const sel = validated as SelectFromStatement;
    const froms: From[] = sel.from ?? [];
    const singleTable = froms.length === 1 && froms[0].type === 'table' ? froms[0] : null;
    const hasAggCols = (sel.columns ?? []).some((c) => exprHasAggregateOrSubquery(c.expr));
    const hasSubqWhere = exprHasAggregateOrSubquery(sel.where);
    const hasAggregatesOrJoins =
      !singleTable ||
      Boolean(sel.groupBy?.length) ||
      Boolean(sel.having) ||
      Boolean(sel.distinct) ||
      hasAggCols ||
      hasSubqWhere;

    return {
      kind: 'select',
      schema: singleTable?.name.schema ?? 'public',
      table: singleTable?.name.name ?? '',
      alias: singleTable?.name.alias,
      hasWhere: Boolean(sel.where),
      hasAggregatesOrJoins,
      hasReturning: false,
      whereSql: sel.where ? extractExprSql(sql, sel.where) : undefined,
      ast: sel,
    };
  }

  // mode === 'execute'
  if (stmt.type === 'insert') {
    const ins = stmt as InsertStatement;
    for (const [k, v] of Object.entries(ins)) {
      if (k !== '_location') assertNoNestedDml(v, 'pg_execute');
    }
    return {
      kind: 'insert',
      schema: ins.into.schema ?? 'public',
      table: ins.into.name,
      alias: ins.into.alias,
      hasWhere: false,
      hasAggregatesOrJoins: false,
      hasReturning: Boolean(ins.returning?.length),
      ast: ins,
    };
  }

  const requireWhere = options.requireWhereClause ?? true;

  if (stmt.type === 'update') {
    const upd = stmt as UpdateStatement;
    if (requireWhere && !upd.where) {
      throw new SqlGuardError(
        'SQL_MISSING_WHERE',
        'UPDATE requires an explicit WHERE clause (fail-closed).',
      );
    }
    for (const [k, v] of Object.entries(upd)) {
      if (k !== '_location') assertNoNestedDml(v, 'pg_execute');
    }
    return {
      kind: 'update',
      schema: upd.table.schema ?? 'public',
      table: upd.table.name,
      alias: upd.table.alias,
      hasWhere: Boolean(upd.where),
      hasAggregatesOrJoins: Boolean(upd.from),
      hasReturning: Boolean(upd.returning?.length),
      whereSql: upd.where ? extractExprSql(sql, upd.where) : undefined,
      fromSql: upd.from ? toSql.from(upd.from) : undefined,
      ast: upd,
    };
  }

  if (stmt.type === 'delete') {
    const del = stmt as DeleteStatement;
    if (requireWhere && !del.where) {
      throw new SqlGuardError(
        'SQL_MISSING_WHERE',
        'DELETE requires an explicit WHERE clause (fail-closed).',
      );
    }
    if (del.where) {
      assertNoNestedDml(del.where, 'pg_execute');
    }
    return {
      kind: 'delete',
      schema: del.from.schema ?? 'public',
      table: del.from.name,
      alias: del.from.alias,
      hasWhere: Boolean(del.where),
      hasAggregatesOrJoins: false,
      hasReturning: Boolean(del.returning?.length),
      whereSql: del.where ? extractExprSql(sql, del.where) : undefined,
      ast: del,
    };
  }

  throw new SqlGuardError(
    'SQL_FORBIDDEN_STATEMENT',
    `Statement type "${stmt.type}" is blocked by Kezar fail-closed SQL guard.`,
  );
}

function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

export function buildPkJsonExpr(pkCols: string[], qualifier?: string): string {
  const prefix = qualifier ? `${quoteIdent(qualifier)}.` : '';
  const pairs = pkCols
    .map((col) => `'${col.replace(/'/g, "''")}', ${prefix}${quoteIdent(col)}`)
    .join(', ');
  return `jsonb_build_object(${pairs})`;
}

export function buildPreImageQuery(parsed: ParsedSqlInfo, pkCols: string[]): string {
  if (parsed.kind !== 'update' && parsed.kind !== 'delete') {
    throw new SqlGuardError('SQL_PREIMAGE_UNSUPPORTED', `Pre-image only applies to UPDATE/DELETE.`);
  }
  const targetRef = parsed.alias ? parsed.alias : parsed.table;
  const qualifiedTable = `${quoteIdent(parsed.schema)}.${quoteIdent(parsed.table)}`;
  const aliasPart = parsed.alias ? ` AS ${quoteIdent(parsed.alias)}` : '';
  const fromExtra = parsed.fromSql ? `, ${parsed.fromSql}` : '';
  const pkExpr = buildPkJsonExpr(pkCols, targetRef);
  const wherePart = parsed.whereSql ? ` WHERE ${parsed.whereSql}` : '';
  return `SELECT ${pkExpr} AS __pk, ${quoteIdent(targetRef)}.xmin::text AS __xmin, to_jsonb(${quoteIdent(targetRef)}) AS __row FROM ${qualifiedTable}${aliasPart}${fromExtra}${wherePart} LIMIT 1001`;
}

export function appendReturningClause(
  sql: string,
  pkCols: string[],
  targetAliasOrTable: string,
  alreadyHasReturning = false,
): string {
  const clean = stripTrailingCommentsAndSemicolons(sql);
  const pkExpr = buildPkJsonExpr(pkCols, targetAliasOrTable);
  const metaExpr = `${pkExpr} AS __pk, to_jsonb(${quoteIdent(targetAliasOrTable)}) AS __post`;
  if (alreadyHasReturning) {
    return `${clean}, ${metaExpr}`;
  }
  return `${clean}\nRETURNING ${metaExpr}`;
}

function findTopLevelFromIndex(sql: string): number {
  let i = 0;
  let parenDepth = 0;
  const len = sql.length;

  while (i < len) {
    const ch = sql[i];
    if (ch === '-' && sql[i + 1] === '-') {
      i = skipLineComment(sql, i);
      continue;
    }
    if (ch === '/' && sql[i + 1] === '*') {
      i = skipNestedBlockComment(sql, i);
      continue;
    }
    if ((ch === 'E' || ch === 'e') && sql[i + 1] === "'" && !isIdentChar(sql[i - 1])) {
      i = skipSingleQuoted(sql, i + 1, true);
      continue;
    }
    if (ch === "'") {
      i = skipSingleQuoted(sql, i, false);
      continue;
    }
    if (ch === '"') {
      i = skipDoubleQuoted(sql, i);
      continue;
    }
    if (ch === '$') {
      const dqEnd = matchDollarQuoteEnd(sql, i);
      if (dqEnd !== null) {
        i = dqEnd;
        continue;
      }
    }
    if (ch === '(') {
      parenDepth++;
      i++;
      continue;
    }
    if (ch === ')') {
      parenDepth = Math.max(0, parenDepth - 1);
      i++;
      continue;
    }
    if (
      parenDepth === 0 &&
      (i === 0 || !isIdentChar(sql[i - 1])) &&
      sql.slice(i, i + 4).toUpperCase() === 'FROM' &&
      (i + 4 >= len || !isIdentChar(sql[i + 4]))
    ) {
      return i;
    }
    i++;
  }
  return -1;
}

export function augmentSelectWithOcc(
  sql: string,
  pkCols: string[],
  targetAliasOrTable: string,
): string {
  const clean = stripTrailingCommentsAndSemicolons(sql);
  const fromIdx = findTopLevelFromIndex(clean);
  if (fromIdx === -1) {
    return clean;
  }
  const pkExpr = buildPkJsonExpr(pkCols, targetAliasOrTable);
  const extra = `, ${pkExpr} AS __sg_pk, ${quoteIdent(targetAliasOrTable)}.xmin::text AS __sg_xmin, to_jsonb(${quoteIdent(targetAliasOrTable)}) AS __sg_row `;
  return clean.slice(0, fromIdx) + extra + clean.slice(fromIdx);
}
