import React, { useState } from 'react';
import { ChevronDown, ChevronRight, GitBranch } from 'lucide-react';
import type { DagEdge, StagedOpRecord } from '@kezar/core';
import { renderWithRefBadges, tierBadgeClass } from './shared.js';

interface Lane {
  id: string;
  title: string;
  ops: StagedOpRecord[];
}

function computePostR3Seqs(ops: StagedOpRecord[], edges: DagEdge[]): Set<number> {
  const bySeq = new Map(ops.map((o) => [o.seq, o]));
  const adj = new Map<number, number[]>();
  for (const e of edges) {
    const list = adj.get(e.from_seq) ?? [];
    list.push(e.to_seq);
    adj.set(e.from_seq, list);
  }

  const queue: number[] = [];
  const visited = new Set<number>();
  for (const op of ops) {
    if (op.reversibility_tier === 'R3' || op.reversibility_tier === 'R4') {
      queue.push(op.seq);
      visited.add(op.seq);
    }
  }

  const dependents = new Set<number>();
  while (queue.length > 0) {
    const cur = queue.shift()!;
    for (const nextSeq of adj.get(cur) ?? []) {
      const nextOp = bySeq.get(nextSeq);
      if (nextOp && nextOp.reversibility_tier !== 'R3' && nextOp.reversibility_tier !== 'R4') {
        dependents.add(nextSeq);
      }
      if (!visited.has(nextSeq)) {
        visited.add(nextSeq);
        queue.push(nextSeq);
      }
    }
  }
  return dependents;
}

function groupIntoLanes(ops: StagedOpRecord[], edges: DagEdge[]): Lane[] {
  const postR3Seqs = computePostR3Seqs(ops, edges);

  const reads = ops.filter((o) => o.reversibility_tier === 'R0');
  const revExternal = ops.filter(
    (o) =>
      !postR3Seqs.has(o.seq) &&
      (o.connector === 'stripe' || o.connector === 'http') &&
      (o.reversibility_tier === 'R1' || o.reversibility_tier === 'R2'),
  );
  const pgWrites = ops.filter(
    (o) => !postR3Seqs.has(o.seq) && o.connector === 'postgres' && o.reversibility_tier !== 'R0',
  );
  const irrevExternal = ops.filter(
    (o) =>
      (o.connector === 'stripe' || o.connector === 'http') && o.reversibility_tier === 'R3',
  );
  const postR3Bound = ops.filter(
    (o) =>
      postR3Seqs.has(o.seq) &&
      o.reversibility_tier !== 'R0' &&
      o.reversibility_tier !== 'R3' &&
      o.reversibility_tier !== 'R4' &&
      o.connector !== 'email',
  );
  const outboundR4 = ops.filter(
    (o) => o.reversibility_tier === 'R4' || o.connector === 'email',
  );

  return [
    { id: 'r0', title: 'Phase 0 · Read-Only Queries & Pre-Image Snapshots (R0)', ops: reads },
    { id: 'rev', title: 'Phase 1 · Reversible External Prep (R1 / R2)', ops: revExternal },
    { id: 'pg', title: 'Phase 2 · Atomic Postgres Transaction (R1 / R2)', ops: pgWrites },
    {
      id: 'r3',
      title: 'Phase 3 · Irreversible Commit Boundary (R3 — Stripe Refunds / R3 Webhooks)',
      ops: irrevExternal,
    },
    {
      id: 'post_r3',
      title: 'Phase 3b · Post-R3 Bound Steps (Runs After R3; Compensated if R4 Fails)',
      ops: postR3Bound,
    },
    {
      id: 'r4',
      title: 'Phase 4 · Strictly Last Outbound Delivery (R4 — Email / Final Webhooks)',
      ops: outboundR4,
    },
  ].filter((l) => l.ops.length > 0);
}

export const ExecutionDagView: React.FC<{
  ops: StagedOpRecord[];
  edges: DagEdge[];
}> = ({ ops, edges }) => {
  const [expandedOps, setExpandedOps] = useState<Record<string, boolean>>({});
  if (ops.length === 0) return null;

  const lanes = groupIntoLanes(ops, edges);

  return (
    <div className="card">
      <div className="card-header">
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
          <GitBranch size={15} />
          Tiered Commit Order &amp; $ref Dependency DAG
        </span>
        <span className="tabular" style={{ color: 'var(--text-muted)', fontSize: 12 }}>
          {ops.length} step(s) · {edges.length} $ref edge(s)
        </span>
      </div>
      <div className="card-body">
        <div className="dag-lanes">
          {lanes.map((lane) => (
            <div key={lane.id} className="dag-lane">
              <div className="dag-lane-title">{lane.title}</div>
              {lane.ops.map((op) => {
                const deps = edges.filter((e) => e.to_seq === op.seq);
                const produced = Object.keys(op.symbolic_refs_produced_json);
                const isOpen = Boolean(expandedOps[op.id]);
                return (
                  <div key={op.id} className="trace-item">
                    <button
                      type="button"
                      className="trace-row"
                      aria-expanded={isOpen}
                      onClick={() => setExpandedOps((prev) => ({ ...prev, [op.id]: !isOpen }))}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                        {isOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                        <span style={{ fontFamily: 'var(--mono)', color: 'var(--text-dim)' }}>
                          #{op.seq}
                        </span>
                        <span className={`chip ${tierBadgeClass(op.reversibility_tier)}`}>
                          {op.reversibility_tier}
                        </span>
                        <strong style={{ fontFamily: 'var(--mono)' }}>
                          {op.connector}.{op.tool_name}
                        </strong>
                        {produced.map((refKey) => (
                          <span key={refKey} className="ref-badge">
                            produces {refKey}
                          </span>
                        ))}
                        {deps.map((d, i) => (
                          <span key={i} style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                            ← step #{d.from_seq} ({renderWithRefBadges(d.ref)})
                          </span>
                        ))}
                      </div>
                      <span className="chip">{op.commit_status}</span>
                    </button>

                    {isOpen && (
                      <div className="sql-drawer">
                        <div>
                          <strong>input_json:</strong> {JSON.stringify(op.input_json, null, 2)}
                        </div>
                        {op.virtual_output_json && (
                          <div style={{ marginTop: 8 }}>
                            <strong>virtual_output_json:</strong>{' '}
                            {JSON.stringify(op.virtual_output_json, null, 2)}
                          </div>
                        )}
                        {op.live_output_json && (
                          <div style={{ marginTop: 8, color: 'var(--green-text)' }}>
                            <strong>live_output_json:</strong>{' '}
                            {JSON.stringify(op.live_output_json, null, 2)}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
};
