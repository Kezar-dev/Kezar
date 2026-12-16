import type { DagEdge, StagedOpRecord } from './types.js';

export const REF_PATTERN_SOURCE =
  '\\$ref:([a-z0-9_]+)\\.([a-z0-9_]+)\\.step_(\\d+)\\.([a-z0-9_]+)';

export const REF_EXACT_REGEX = new RegExp(`^${REF_PATTERN_SOURCE}$`);

export class UnresolvedRefError extends Error {
  readonly ref: string;
  constructor(ref: string) {
    super(`Unresolved symbolic reference: ${ref}`);
    this.name = 'UnresolvedRefError';
    this.ref = ref;
  }
}

export function extractRefs(value: unknown): string[] {
  const found = new Set<string>();
  const scan = (v: unknown): void => {
    if (typeof v === 'string') {
      const re = new RegExp(REF_PATTERN_SOURCE, 'g');
      let match: RegExpExecArray | null;
      while ((match = re.exec(v)) !== null) {
        found.add(match[0]);
      }
      return;
    }
    if (Array.isArray(v)) {
      for (const item of v) scan(item);
      return;
    }
    if (v && typeof v === 'object') {
      for (const val of Object.values(v as Record<string, unknown>)) {
        scan(val);
      }
    }
  };
  scan(value);
  return [...found];
}

export function substituteRefs<T>(value: T, lookup: Record<string, unknown>): T {
  const replace = (v: unknown): unknown => {
    if (typeof v === 'string') {
      if (REF_EXACT_REGEX.test(v)) {
        if (!(v in lookup)) {
          throw new UnresolvedRefError(v);
        }
        return lookup[v];
      }
      const re = new RegExp(REF_PATTERN_SOURCE, 'g');
      return v.replace(re, (full) => {
        if (!(full in lookup)) {
          throw new UnresolvedRefError(full);
        }
        return String(lookup[full]);
      });
    }
    if (Array.isArray(v)) {
      return v.map((item) => replace(item));
    }
    if (v && typeof v === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
        out[k] = replace(val);
      }
      return out;
    }
    return v;
  };
  return replace(value) as T;
}

export function parseRefStepSeq(ref: string): number | null {
  const match = REF_EXACT_REGEX.exec(ref);
  if (!match) return null;
  return Number(match[3]);
}

export function validateConsumedRefs(ops: StagedOpRecord[]): string[] {
  const ordered = [...ops].sort((a, b) => a.seq - b.seq);
  const produced = new Set<string>();
  const unresolved: string[] = [];

  for (const op of ordered) {
    for (const ref of op.symbolic_refs_consumed_json) {
      if (!produced.has(ref) && !unresolved.includes(ref)) {
        unresolved.push(ref);
      }
    }
    for (const key of Object.keys(op.symbolic_refs_produced_json)) {
      produced.add(key);
    }
  }
  return unresolved;
}

function tierRank(op: StagedOpRecord): number {
  if (op.reversibility_tier === 'R0') return 0;
  if (op.connector !== 'postgres' && op.reversibility_tier === 'R1') {
    return 1;
  }
  if (op.connector !== 'postgres' && op.reversibility_tier === 'R2') {
    return 2;
  }
  if (op.connector === 'postgres') return 3;
  if (op.reversibility_tier === 'R3') {
    return 4;
  }
  return 5; // R4 (Email / HTTP / MCP upstream)
}

export interface ExecutionDag {
  edges: DagEdge[];
  hasCycle: boolean;
  tieredOrder(): StagedOpRecord[];
}

export function buildExecutionDag(ops: StagedOpRecord[]): ExecutionDag {
  const bySeq = new Map<number, StagedOpRecord>();
  const adj = new Map<number, Set<number>>();
  const inDegree = new Map<number, number>();
  const edges: DagEdge[] = [];

  for (const op of ops) {
    bySeq.set(op.seq, op);
    adj.set(op.seq, new Set());
    inDegree.set(op.seq, 0);
  }

  for (const op of ops) {
    const consumed = op.symbolic_refs_consumed_json;
    for (const ref of consumed) {
      const fromSeq = parseRefStepSeq(ref);
      if (fromSeq === null || !bySeq.has(fromSeq)) continue;
      if (!adj.get(fromSeq)!.has(op.seq)) {
        adj.get(fromSeq)!.add(op.seq);
        inDegree.set(op.seq, (inDegree.get(op.seq) ?? 0) + 1);
      }
      edges.push({ from_seq: fromSeq, to_seq: op.seq, ref });
    }
  }

  // Compute topological order once to test acyclicity and produce tiered order
  const deg = new Map(inDegree);
  const ready: StagedOpRecord[] = [];
  for (const op of ops) {
    if ((deg.get(op.seq) ?? 0) === 0) {
      ready.push(op);
    }
  }

  const ordered: StagedOpRecord[] = [];
  while (ready.length > 0) {
    ready.sort((a, b) => {
      const rankDiff = tierRank(a) - tierRank(b);
      return rankDiff !== 0 ? rankDiff : a.seq - b.seq;
    });
    const current = ready.shift()!;
    ordered.push(current);

    for (const nextSeq of adj.get(current.seq) ?? []) {
      const nextDeg = (deg.get(nextSeq) ?? 0) - 1;
      deg.set(nextSeq, nextDeg);
      if (nextDeg === 0) {
        ready.push(bySeq.get(nextSeq)!);
      }
    }
  }

  const hasCycle = ordered.length !== ops.length;

  return {
    edges,
    hasCycle,
    tieredOrder(): StagedOpRecord[] {
      if (hasCycle) {
        throw new Error('Execution DAG contains a dependency cycle');
      }
      return ordered;
    },
  };
}
