import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  augmentSelectWithOcc,
  buildPreImageQuery,
  appendReturningClause,
  normalizeSqlRefs,
  parseAndValidateSql,
  SqlGuardError,
} from '../sql-guard.js';

describe('sql-guard', () => {
  it('ignores $ref tokens inside SQL comments and preserves existing $1/$2 params when rewriting $ref tokens', () => {
    const sql = `
      -- Ignore $ref:stripe.refund.step_99.id in line comment
      /* Also ignore $ref:pg.fake.step_88.id in block comment */
      UPDATE refund_ledger
      SET note = $1,
          stripe_refund_id = '$ref:stripe.refund.step_2.id'
      WHERE customer_id = $2
        AND parent_id = $ref:pg.orders.step_1.id
    `;
    const norm = normalizeSqlRefs(sql, ['manual note', 'cust_1']);
    assert.deepEqual(norm.refsFound, [
      '$ref:stripe.refund.step_2.id',
      '$ref:pg.orders.step_1.id',
    ]);
    assert.equal(norm.params.length, 4);
    assert.equal(norm.params[0], 'manual note');
    assert.equal(norm.params[1], 'cust_1');
    assert.equal(norm.params[2], '$ref:stripe.refund.step_2.id');
    assert.equal(norm.params[3], '$ref:pg.orders.step_1.id');
    assert.ok(norm.sql.includes('stripe_refund_id = $3'));
    assert.ok(norm.sql.includes('parent_id = $4'));
    assert.ok(norm.sql.includes('$ref:stripe.refund.step_99.id'));
    assert.ok(norm.sql.includes('$ref:pg.fake.step_88.id'));
  });

  it('handles nested block comments, dollar quotes with $n, and E-string backslash escapes cleanly', () => {
    const sql = `
      /* outer /* inner */ $ref:pg.fake.step_9.id */
      UPDATE ledger
      SET label = $$cost $10$$,
          esc = E'foo\\' $ref:pg.fake.step_8.id',
          real_ref = $ref:stripe.refund.step_1.id
      WHERE id = $1
    `;
    const norm = normalizeSqlRefs(sql, ['row_1']);
    assert.deepEqual(norm.refsFound, ['$ref:stripe.refund.step_1.id']);
    assert.equal(norm.params.length, 2);
    assert.ok(norm.sql.includes('real_ref = $2'));
    assert.ok(norm.sql.includes('$ref:pg.fake.step_9.id'));
    assert.ok(norm.sql.includes('$ref:pg.fake.step_8.id'));
  });

  it('rejects multi-statement SQL, DDL, transaction control, FOR UPDATE (even nested), and UPDATE/DELETE without WHERE', () => {
    assert.throws(() => parseAndValidateSql('SELECT 1; DROP TABLE users;', 'query'), SqlGuardError);
    assert.throws(() => parseAndValidateSql('CREATE TABLE foo (id int)', 'execute'), SqlGuardError);
    assert.throws(() => parseAndValidateSql('DROP TABLE customers', 'execute'), SqlGuardError);
    assert.throws(() => parseAndValidateSql('TRUNCATE customers', 'execute'), SqlGuardError);
    assert.throws(() => parseAndValidateSql('BEGIN', 'execute'), SqlGuardError);
    assert.throws(() => parseAndValidateSql('SELECT * FROM customers FOR UPDATE', 'query'), SqlGuardError);
    assert.throws(
      () => parseAndValidateSql('SELECT * FROM (SELECT * FROM customers FOR UPDATE) sub', 'query'),
      SqlGuardError,
    );
    assert.throws(() => parseAndValidateSql("UPDATE customers SET name = 'x'", 'execute'), SqlGuardError);
    assert.throws(() => parseAndValidateSql('DELETE FROM customers', 'execute'), SqlGuardError);
    assert.throws(() => parseAndValidateSql("INSERT INTO customers (id) VALUES ('c1')", 'query'), SqlGuardError);
  });

  it('parses valid SELECT, INSERT, UPDATE, and DELETE statements and classifies joins/aggregates', () => {
    const simpleSel = parseAndValidateSql('SELECT id, email FROM customers WHERE id = $1', 'query');
    assert.equal(simpleSel.kind, 'select');
    assert.equal(simpleSel.table, 'customers');
    assert.equal(simpleSel.hasAggregatesOrJoins, false);

    const aggSel = parseAndValidateSql('SELECT count(*) FROM customers', 'query');
    assert.equal(aggSel.kind, 'select');
    assert.equal(aggSel.hasAggregatesOrJoins, true);

    const upd = parseAndValidateSql(
      "UPDATE public.subscriptions SET status = 'active' WHERE id = $1",
      'execute',
    );
    assert.equal(upd.kind, 'update');
    assert.equal(upd.schema, 'public');
    assert.equal(upd.table, 'subscriptions');
    assert.equal(upd.hasWhere, true);
  });

  it('builds pre-image SELECT (including ANY array casts), strips trailing comments in RETURNING, and locates top-level FROM for OCC SELECT', () => {
    const rawUpd = 'UPDATE subscriptions AS s SET status = $1 WHERE s.id = ANY($2::text[]) -- trailing note';
    const upd = parseAndValidateSql(rawUpd, 'execute');
    const preSql = buildPreImageQuery(upd, ['id']);
    assert.ok(preSql.includes('xmin::text AS __xmin'));
    assert.ok(preSql.includes('to_jsonb("s") AS __row'));
    assert.ok(preSql.includes('ANY($2::text[])'));
    assert.ok(preSql.includes('LIMIT 1001'));

    const retSql = appendReturningClause(
      'UPDATE subscriptions AS s SET status = $1 WHERE s.id = $2; -- comment',
      ['id'],
      's',
    );
    assert.ok(retSql.toUpperCase().includes('RETURNING'));
    assert.ok(retSql.includes('to_jsonb("s") AS __post'));
    assert.ok(!retSql.includes('-- comment'));

    const aug = augmentSelectWithOcc(
      "-- read from customers\nSELECT 'from', EXTRACT(YEAR FROM created_at), id FROM customers WHERE id = $1",
      ['id'],
      'customers',
    );
    assert.ok(aug.includes('__sg_row  FROM customers') || aug.includes('__sg_row FROM customers'));
  });

  it('allows read-only UNION / UNION ALL queries and blocks UNION with FOR UPDATE', () => {
    const unionParsed = parseAndValidateSql(
      "SELECT id FROM customers WHERE id = 'c1' UNION ALL SELECT id FROM subscriptions WHERE id = 's1'",
      'query',
    );
    assert.equal(unionParsed.kind, 'select');
    assert.equal(unionParsed.hasAggregatesOrJoins, true);

    assert.throws(
      () =>
        parseAndValidateSql(
          'SELECT id FROM customers UNION SELECT id FROM subscriptions FOR UPDATE',
          'query',
        ),
      /FOR UPDATE/i,
    );

    // Reject DML hidden inside subquery CTEs in both query and execute mode
    assert.throws(
      () =>
        parseAndValidateSql(
          'SELECT (WITH d AS (DELETE FROM customers RETURNING id) SELECT count(*) FROM d)',
          'query',
        ),
      /forbids nested "delete"/i,
    );
    assert.throws(
      () =>
        parseAndValidateSql(
          "INSERT INTO customers (id, email, name) WITH d AS (DELETE FROM subscriptions WHERE id = 'sub_1' RETURNING id) SELECT id, 'a@b.com', 'x' FROM d",
          'execute',
        ),
      /forbids nested "delete"/i,
    );
  });

  it('honors requireWhereClause: false when explicitly configured', () => {
    const parsed = parseAndValidateSql("UPDATE subscriptions SET status = 'active'", 'execute', {
      requireWhereClause: false,
    });
    assert.equal(parsed.kind, 'update');
    assert.equal(parsed.hasWhere, false);
    const preSql = buildPreImageQuery(parsed, ['id']);
    assert.ok(!preSql.includes('WHERE'));
    assert.ok(preSql.includes('LIMIT 1001'));
  });
});
