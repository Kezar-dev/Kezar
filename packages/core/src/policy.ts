import { REF_EXACT_REGEX } from './refs.js';
import type {
  PolicyRuleResult,
  PolicyStatus,
  RefundEligibilityAssessment,
  ReversibilityTier,
  KezarConfig,
  StagedOpRecord,
} from './types.js';

const KNOWN_TOOLS: Record<string, Set<string>> = {
  postgres: new Set(['pg_query', 'pg_describe_schema', 'pg_execute']),
  stripe: new Set([
    'stripe_get_customer',
    'stripe_list_customers',
    'stripe_get_charge',
    'stripe_list_charges',
    'stripe_get_subscription',
    'stripe_list_subscriptions',
    'stripe_list_invoices',
    'stripe_create_refund',
    'stripe_update_customer',
    'stripe_update_subscription',
    'stripe_cancel_subscription',
  ]),
  email: new Set(['email_send']),
  http: new Set(['http_call']),
  mcp_upstream: new Set(['mcp_upstream_call']),
};

const TIER_ORDER: Record<ReversibilityTier, number> = {
  R0: 0,
  R1: 1,
  R2: 2,
  R3: 3,
  R4: 4,
};

export function evaluateResolvedEmailPolicy(
  email: { to: string; subject: string; body_text: string; body_html?: string },
  config: KezarConfig,
  opId?: string,
): PolicyRuleResult[] {
  const emailCfg = config.connectors.email;
  const results: PolicyRuleResult[] = [];
  const domain = email.to.split('@')[1]?.trim().toLowerCase() ?? '';
  if (emailCfg.allowed_domains.length > 0 && !emailCfg.allowed_domains.includes(domain)) {
    results.push({
      rule_id: 'email.allowed_domains',
      connector: 'email',
      status: 'BLOCK',
      message: `Recipient domain "${domain}" is not in allowed_domains.`,
      op_id: opId,
    });
  }

  const corpus = `${email.subject}\n${email.body_text}\n${email.body_html ?? ''}`;
  for (const pattern of emailCfg.block_patterns) {
    const re = new RegExp(pattern, 'm');
    if (re.test(corpus)) {
      results.push({
        rule_id: 'email.block_patterns',
        connector: 'email',
        status: 'BLOCK',
        message: `Outbound email matched forbidden content pattern (${pattern}).`,
        op_id: opId,
      });
      break;
    }
  }
  return results;
}

export function evaluateOpPolicy(
  op: StagedOpRecord,
  priorOps: StagedOpRecord[],
  config: KezarConfig,
): PolicyRuleResult[] {
  const knownForConnector = KNOWN_TOOLS[op.connector];
  if (!knownForConnector || !knownForConnector.has(op.tool_name)) {
    return [
      {
        rule_id: 'security.unknown_write_tool',
        connector: 'security',
        status: 'BLOCK',
        message: `Unknown tool "${op.tool_name}" on connector "${op.connector}" is blocked fail-closed.`,
        op_id: op.id,
      },
    ];
  }

  const connectorCfg = config.connectors[op.connector];
  if (!connectorCfg || !connectorCfg.enabled) {
    const label = op.connector.charAt(0).toUpperCase() + op.connector.slice(1);
    return [
      {
        rule_id: `${op.connector}.enabled`,
        connector: op.connector,
        status: 'BLOCK',
        message: `${label} connector is disabled by policy.`,
        op_id: op.id,
      },
    ];
  }

  if (op.reversibility_tier === 'R0') {
    return [
      {
        rule_id: `${op.connector}.read_only`,
        connector: op.connector,
        status: 'PASS',
        message: `Read-only tool ${op.tool_name} permitted.`,
        op_id: op.id,
      },
    ];
  }

  const results: PolicyRuleResult[] = [];

  if (op.connector === 'postgres') {
    const pgCfg = config.connectors.postgres;

    const diff = op.diff_json;
    if (diff && diff.kind === 'postgres') {
      if (diff.operation === 'delete' && pgCfg.forbid_delete) {
        results.push({
          rule_id: 'postgres.forbid_delete',
          connector: 'postgres',
          status: 'BLOCK',
          message: `DELETE on ${diff.table} is forbidden by postgres.forbid_delete policy.`,
          op_id: op.id,
        });
      }

      const priorRows = priorOps.reduce((acc, prior) => {
        if (prior.connector === 'postgres' && prior.diff_json?.kind === 'postgres') {
          return acc + prior.diff_json.rows.length;
        }
        return acc;
      }, 0);
      const rowCount = diff.rows.length;
      const cumulativeRows = priorRows + rowCount;
      if (cumulativeRows > pgCfg.max_rows_affected) {
        results.push({
          rule_id: 'postgres.max_rows_affected',
          connector: 'postgres',
          status: 'BLOCK',
          message: `Cumulative Postgres writes affect ${cumulativeRows} rows (hard cap ${pgCfg.max_rows_affected}).`,
          op_id: op.id,
        });
      } else if (cumulativeRows > pgCfg.auto_merge_max_rows) {
        results.push({
          rule_id: 'postgres.auto_merge_max_rows',
          connector: 'postgres',
          status: 'REQUIRE_APPROVAL',
          message: `Cumulative Postgres writes affect ${cumulativeRows} rows (auto-merge cap ${pgCfg.auto_merge_max_rows}).`,
          op_id: op.id,
        });
      } else {
        results.push({
          rule_id: 'postgres.blast_radius',
          connector: 'postgres',
          status: 'PASS',
          message: `PG blast radius (${cumulativeRows}/${pgCfg.max_rows_affected} rows).`,
          op_id: op.id,
        });
      }
    }
    return results;
  }

  if (op.connector === 'stripe') {
    const stripeCfg = config.connectors.stripe;
    if (!stripeCfg.enabled) {
      results.push({
        rule_id: 'stripe.enabled',
        connector: 'stripe',
        status: 'BLOCK',
        message: 'Stripe connector is disabled by policy.',
        op_id: op.id,
      });
      return results;
    }

    if (op.tool_name === 'stripe_create_refund') {
      const priorRefundCents = priorOps.reduce((acc, prior) => {
        if (
          prior.connector === 'stripe' &&
          prior.diff_json?.kind === 'stripe' &&
          prior.diff_json.action === 'refund'
        ) {
          return acc + Math.abs(prior.diff_json.amount_delta_cents);
        }
        return acc;
      }, 0);
      const currentCents =
        op.diff_json?.kind === 'stripe' ? Math.abs(op.diff_json.amount_delta_cents) : 0;
      const cumulativeCents = priorRefundCents + currentCents;

      if (cumulativeCents > stripeCfg.max_total_refund_cents) {
        results.push({
          rule_id: 'stripe.max_total_refund_cents',
          connector: 'stripe',
          status: 'BLOCK',
          message: `Cumulative Stripe refund ($${(cumulativeCents / 100).toFixed(2)}) exceeds hard cap ($${(stripeCfg.max_total_refund_cents / 100).toFixed(2)}).`,
          op_id: op.id,
        });
      } else if (cumulativeCents > stripeCfg.auto_merge_max_refund_cents) {
        results.push({
          rule_id: 'stripe.auto_merge_max_refund_cents',
          connector: 'stripe',
          status: 'REQUIRE_APPROVAL',
          message: `Stripe refund ($${(cumulativeCents / 100).toFixed(2)}) requires approval (auto-merge cap $${(stripeCfg.auto_merge_max_refund_cents / 100).toFixed(2)}).`,
          op_id: op.id,
        });
      } else {
        results.push({
          rule_id: 'stripe.refund_cap',
          connector: 'stripe',
          status: 'PASS',
          message: `Refund cap ($${(cumulativeCents / 100).toFixed(2)}/$${(stripeCfg.max_total_refund_cents / 100).toFixed(2)}).`,
          op_id: op.id,
        });
      }
      return results;
    }

    if (
      op.tool_name === 'stripe_cancel_subscription' &&
      op.reversibility_tier === 'R3' &&
      stripeCfg.forbid_immediate_cancel
    ) {
      results.push({
        rule_id: 'stripe.forbid_immediate_cancel',
        connector: 'stripe',
        status: 'BLOCK',
        message: 'Immediate Stripe subscription cancellation is forbidden by policy.',
        op_id: op.id,
      });
      return results;
    }

    results.push({
      rule_id: 'stripe.mutation_allowed',
      connector: 'stripe',
      status: 'PASS',
      message: `Stripe ${op.tool_name} within policy limits.`,
      op_id: op.id,
    });
    return results;
  }

  if (op.connector === 'email') {
    const emailCfg = config.connectors.email;
    const diff = op.diff_json;
    if (diff && diff.kind === 'email') {
      const toIsRef = REF_EXACT_REGEX.test(diff.to);
      if (toIsRef) {
        const corpus = `${diff.subject}\n${diff.body_text}\n${diff.body_html ?? ''}`;
        for (const pattern of emailCfg.block_patterns) {
          const re = new RegExp(pattern, 'm');
          if (re.test(corpus)) {
            results.push({
              rule_id: 'email.block_patterns',
              connector: 'email',
              status: 'BLOCK',
              message: `Outbound email matched forbidden content pattern (${pattern}).`,
              op_id: op.id,
            });
            break;
          }
        }
      } else {
        results.push(...evaluateResolvedEmailPolicy(diff, config, op.id));
      }

      if (!results.some((r) => r.status === 'BLOCK')) {
        if (emailCfg.require_approval) {
          results.push({
            rule_id: 'email.require_approval',
            connector: 'email',
            status: 'REQUIRE_APPROVAL',
            message: toIsRef
              ? 'Email send requires approval (R4 irreversible; recipient domain verified after $ref resolution).'
              : 'Email send requires approval (R4 irreversible).',
            op_id: op.id,
          });
        } else {
          results.push({
            rule_id: 'email.content_check',
            connector: 'email',
            status: 'PASS',
            message: 'Email content checks passed.',
            op_id: op.id,
          });
        }
      }
    }
    return results;
  }

  if (op.connector === 'http') {
    const httpCfg = config.connectors.http;
    const endpointName = String(op.input_json.endpoint ?? '');
    const endpoint = httpCfg.endpoints.find((ep) => ep.name === endpointName);
    if (!endpoint) {
      results.push({
        rule_id: 'http.unknown_endpoint',
        connector: 'http',
        status: 'BLOCK',
        message: `HTTP endpoint "${endpointName}" is not declared in kezar.yaml.`,
        op_id: op.id,
      });
      return results;
    }

    const priorHttpWrites = priorOps.filter(
      (p) => p.connector === 'http' && p.reversibility_tier !== 'R0',
    ).length;
    const totalCalls = priorHttpWrites + 1;
    if (totalCalls > httpCfg.max_calls_per_session) {
      results.push({
        rule_id: 'http.max_calls_per_session',
        connector: 'http',
        status: 'BLOCK',
        message: `HTTP calls (${totalCalls}) exceed session cap (${httpCfg.max_calls_per_session}).`,
        op_id: op.id,
      });
      return results;
    }

    if (endpoint.require_approval || op.reversibility_tier === 'R3' || op.reversibility_tier === 'R4') {
      results.push({
        rule_id: 'http.require_approval',
        connector: 'http',
        status: 'REQUIRE_APPROVAL',
        message: `HTTP ${endpoint.method} "${endpoint.name}" (${op.reversibility_tier}) requires human approval.`,
        op_id: op.id,
      });
    } else {
      results.push({
        rule_id: 'http.allowed',
        connector: 'http',
        status: 'PASS',
        message: `HTTP ${endpoint.method} "${endpoint.name}" (${totalCalls}/${httpCfg.max_calls_per_session} calls) allowed.`,
        op_id: op.id,
      });
    }
    return results;
  }

  if (op.connector === 'mcp_upstream') {
    const mcpCfg = config.connectors.mcp_upstream;
    const serverName = String(op.input_json.server ?? '');
    const toolName = String(op.input_json.tool ?? '');
    const srv = mcpCfg?.servers.find((s) => s.name === serverName);
    const tool = srv?.tools.find((t) => t.name === toolName);
    if (!mcpCfg || !srv || !tool) {
      results.push({
        rule_id: 'mcp_upstream.unknown_tool',
        connector: 'mcp_upstream',
        status: 'BLOCK',
        message: `Upstream MCP tool "${serverName}.${toolName}" is not declared in kezar.yaml.`,
        op_id: op.id,
      });
      return results;
    }

    const priorCalls = priorOps.filter(
      (p) => p.connector === 'mcp_upstream' && p.reversibility_tier !== 'R0',
    ).length;
    const totalCalls = priorCalls + 1;
    if (totalCalls > mcpCfg.max_calls_per_session) {
      results.push({
        rule_id: 'mcp_upstream.max_calls_per_session',
        connector: 'mcp_upstream',
        status: 'BLOCK',
        message: `Upstream MCP calls (${totalCalls}) exceed session cap (${mcpCfg.max_calls_per_session}).`,
        op_id: op.id,
      });
      return results;
    }

    if (tool.require_approval || op.reversibility_tier === 'R3' || op.reversibility_tier === 'R4') {
      results.push({
        rule_id: 'mcp_upstream.require_approval',
        connector: 'mcp_upstream',
        status: 'REQUIRE_APPROVAL',
        message: `Upstream MCP tool "${serverName}.${toolName}" (${op.reversibility_tier}) requires human approval.`,
        op_id: op.id,
      });
    } else {
      results.push({
        rule_id: 'mcp_upstream.allowed',
        connector: 'mcp_upstream',
        status: 'PASS',
        message: `Upstream MCP tool "${serverName}.${toolName}" (${totalCalls}/${mcpCfg.max_calls_per_session} calls) allowed.`,
        op_id: op.id,
      });
    }
    return results;
  }

  return results;
}

export function evaluateSessionPolicy(
  ops: StagedOpRecord[],
  config: KezarConfig,
  eligibility?: RefundEligibilityAssessment,
): {
  verdict: PolicyStatus;
  results: PolicyRuleResult[];
  autoMergeEligible: boolean;
  meritAutoMerged?: boolean;
} {
  const ordered = [...ops].sort((a, b) => a.seq - b.seq);
  const allResults: PolicyRuleResult[] = [];
  let maxTierRank = 0;
  let hasWrites = false;

  for (let i = 0; i < ordered.length; i++) {
    const op = ordered[i];
    if (op.reversibility_tier !== 'R0') {
      hasWrites = true;
    }
    maxTierRank = Math.max(maxTierRank, TIER_ORDER[op.reversibility_tier]);
    const opResults = evaluateOpPolicy(op, ordered.slice(0, i), config);
    allResults.push(...opResults);
  }

  // Merit-Gated Graduated Autonomy:
  // Strictly opt-in under `mode: auto_merge_safe`. Allows verified low-risk refunds
  // (<= auto_merge_max_refund_cents) + 1 confirmation email to auto-merge ONLY when
  // deterministic Eligibility & Merit checks ALL pass (0 failed checks, 0 BLOCK rules).
  const hasVerifiedMerit =
    Boolean(eligibility) &&
    eligibility!.decision === 'APPROVE' &&
    eligibility!.checks.length > 0 &&
    eligibility!.checks.every((c) => c.passed);

  const allowMeritStripe = Boolean(
    config.connectors.stripe.refund_policy?.allow_auto_merge_verified_refunds,
  );
  const allowMeritEmail = Boolean(config.connectors.email.auto_merge_with_verified_merit);

  const hasForbiddenAutoMergeOp = ordered.some(
    (op) =>
      op.reversibility_tier !== 'R0' &&
      (op.tool_name === 'stripe_cancel_subscription' ||
        (op.connector === 'http' &&
          (op.reversibility_tier === 'R3' || op.reversibility_tier === 'R4')) ||
        (op.connector === 'mcp_upstream' &&
          (op.reversibility_tier === 'R3' || op.reversibility_tier === 'R4'))),
  );

  const emailWriteCount = ordered.filter(
    (o) => o.connector === 'email' && o.reversibility_tier !== 'R0',
  ).length;
  const hasStripeRefund = ordered.some((o) => o.tool_name === 'stripe_create_refund');

  const canWaiveEmailApproval =
    config.mode === 'auto_merge_safe' &&
    hasVerifiedMerit &&
    allowMeritEmail &&
    emailWriteCount <= 1 &&
    !hasForbiddenAutoMergeOp &&
    (!hasStripeRefund || allowMeritStripe);

  const effectiveResults = allResults.map((r) => {
    if (
      canWaiveEmailApproval &&
      r.rule_id === 'email.require_approval' &&
      r.status === 'REQUIRE_APPROVAL'
    ) {
      return {
        ...r,
        status: 'PASS' as PolicyStatus,
        message: 'Email auto-approved by verified-merit Graduated Autonomy policy.',
      };
    }
    return r;
  });

  const hasBlock = effectiveResults.some((r) => r.status === 'BLOCK');
  const hasRequireApproval = effectiveResults.some((r) => r.status === 'REQUIRE_APPROVAL');

  let verdict: PolicyStatus = 'PASS';
  if (hasBlock) {
    verdict = 'BLOCK';
  } else if (hasRequireApproval || (config.mode === 'review_required' && hasWrites)) {
    verdict = 'REQUIRE_APPROVAL';
  }

  const meritR3R4Allowed =
    hasVerifiedMerit &&
    !hasForbiddenAutoMergeOp &&
    emailWriteCount <= 1 &&
    (!hasStripeRefund || allowMeritStripe) &&
    (emailWriteCount === 0 || !config.connectors.email.require_approval || allowMeritEmail);

  const standardAutoMerge =
    config.mode === 'auto_merge_safe' && verdict === 'PASS' && maxTierRank <= TIER_ORDER.R2;
  const meritAutoMerged =
    !standardAutoMerge &&
    config.mode === 'auto_merge_safe' &&
    verdict === 'PASS' &&
    hasWrites &&
    meritR3R4Allowed;

  const autoMergeEligible = standardAutoMerge || meritAutoMerged;

  return { verdict, results: effectiveResults, autoMergeEligible, meritAutoMerged };
}
