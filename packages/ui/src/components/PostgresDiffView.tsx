import React, { useState } from 'react';
import { Check, ChevronDown, ChevronRight, Copy, Database } from 'lucide-react';
import type { PostgresRowDiff, StagedOpRecord } from '@kezar/core';
import { copyToClipboard, formatCellValue, renderWithRefBadges, tierBadgeClass } from './shared.js';

function collectColumns(row: PostgresRowDiff): string[] {
  if (row.changed_columns.length > 0) return row.changed_columns;
  const keys = new Set<string>();
  if (row.before) Object.keys(row.before).forEach((k) => keys.add(k));
  if (row.after) Object.keys(row.after).forEach((k) => keys.add(k));
  return [...keys];
}

export const PostgresDiffView: React.FC<{ ops: StagedOpRecord[] }> = ({ ops }) => {
  const [openSqlOps, setOpenSqlOps] = useState<Record<string, boolean>>({});
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const pgOps = ops.filter((o) => o.connector === 'postgres' && o.diff_json?.kind === 'postgres');
  if (pgOps.length === 0) return null;

  const totalRows = pgOps.reduce(
    (sum, op) => sum + (op.diff_json?.kind === 'postgres' ? op.diff_json.rows.length : 0),
    0,
  );

  return (
    <div className="card">
      <div className="card-header">
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
          <Database size={15} />
          1. Postgres Column Diff
        </span>
        <span className="tabular" style={{ color: 'var(--text-muted)', fontSize: 12 }}>
          {totalRows} row(s) across {pgOps.length} statement(s)
        </span>
      </div>
      <div className="card-body">
        {pgOps.map((op) => {
          if (op.diff_json?.kind !== 'postgres') return null;
          const diff = op.diff_json;
          const rawSql = String(op.input_json.sql ?? '');
          const sqlOpen = Boolean(openSqlOps[op.id]);
          const opVerb =
            diff.operation === 'insert'
              ? 'INSERT'
              : diff.operation === 'delete'
                ? 'DELETE'
                : 'UPDATE';

          return (
            <div key={op.id} className="pg-op-block">
              <div className="pg-op-header">
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <span
                    className={`chip ${
                      diff.operation === 'delete'
                        ? 'pill-blocked'
                        : diff.operation === 'insert'
                          ? 'pill-merged'
                          : 'pill-ready'
                    }`}
                  >
                    {opVerb}
                  </span>
                  <strong style={{ fontFamily: 'var(--mono)' }}>{diff.table}</strong>
                  <span className={`chip ${tierBadgeClass(op.reversibility_tier)}`}>
                    step #{op.seq} · {op.reversibility_tier}
                  </span>
                  {diff.depends_on_irreversible && (
                    <span className="chip pill-conflict">Runs after R3/R4 step</span>
                  )}
                </div>

                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => setOpenSqlOps((prev) => ({ ...prev, [op.id]: !sqlOpen }))}
                  >
                    {sqlOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                    SQL
                  </button>
                  <span className="chip">{op.commit_status}</span>
                </div>
              </div>

              {diff.rows.map((row, idx) => {
                const cols = collectColumns(row);
                const changedSet = new Set(row.changed_columns);
                return (
                  <div key={idx} className="pg-row-card">
                    <div
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        marginBottom: 8,
                        fontSize: 11,
                        fontFamily: 'var(--mono)',
                        color: 'var(--text-muted)',
                      }}
                    >
                      <span>PK: {renderWithRefBadges(JSON.stringify(row.pk))}</span>
                      {row.is_staged_insert_row && (
                        <span className="chip pill-ready">Staged INSERT row</span>
                      )}
                    </div>
                    <table className="data-table">
                      <thead>
                        <tr>
                          <th>Column</th>
                          <th>Before (Live)</th>
                          <th>After (Staged)</th>
                        </tr>
                      </thead>
                      <tbody>
                        {cols.map((col) => {
                          const isChanged = changedSet.has(col) || diff.operation !== 'update';
                          const beforeVal = row.before ? formatCellValue(row.before[col]) : '—';
                          const afterVal = row.after ? formatCellValue(row.after[col]) : 'DELETED';
                          return (
                            <tr key={col} className={isChanged ? 'cell-changed' : undefined}>
                              <td>
                                <strong>{col}</strong>
                              </td>
                              <td className="val-before">{beforeVal}</td>
                              <td className="val-after">{renderWithRefBadges(afterVal)}</td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                );
              })}

              {sqlOpen && (
                <div className="sql-drawer">
                  <div
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      marginBottom: 6,
                    }}
                  >
                    <span style={{ color: 'var(--text-dim)', fontSize: 10, textTransform: 'uppercase' }}>
                      Parameterized SQL
                    </span>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={async () => {
                        if (await copyToClipboard(rawSql)) {
                          setCopiedId(op.id);
                          setTimeout(() => setCopiedId(null), 1500);
                        }
                      }}
                    >
                      {copiedId === op.id ? <Check size={12} /> : <Copy size={12} />}
                      {copiedId === op.id ? 'Copied' : 'Copy SQL'}
                    </button>
                  </div>
                  <div>{renderWithRefBadges(rawSql)}</div>
                  {Array.isArray(op.input_json.params) && op.input_json.params.length > 0 && (
                    <div style={{ marginTop: 6, color: 'var(--text-muted)' }}>
                      params: {renderWithRefBadges(JSON.stringify(op.input_json.params))}
                    </div>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
};
