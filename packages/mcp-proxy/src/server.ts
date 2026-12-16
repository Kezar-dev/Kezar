import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { ConnectorName } from '@kezar/core';
import type { DaemonClient } from './client.js';

// Keep local regex copy so mcp-proxy stays 100% pure-type wrt @kezar/core (zero transitive node:sqlite import)
const REF_EXACT_REGEX = /^\$ref:([a-z0-9_]+)\.([a-z0-9_]+)\.step_(\d+)\.([a-z0-9_]+)$/;

function textOk(data: unknown) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
  };
}

function textErr(message: string) {
  return {
    isError: true,
    content: [{ type: 'text' as const, text: message }],
  };
}

export function createKezarMcpServer(client: DaemonClient): McpServer {
  const server = new McpServer({
    name: 'kezar-mcp',
    version: '0.1.0',
  });

  let connectionSessionId: string | null = null;
  let creatingSessionPromise: Promise<string> | null = null;
  let pendingTitle: string | undefined;
  let lastReviewUrl: string | null = null;

  async function ensureOpenSession(): Promise<string> {
    if (connectionSessionId) {
      return connectionSessionId;
    }
    if (!creatingSessionPromise) {
      creatingSessionPromise = client
        .createSession(pendingTitle)
        .then((created) => {
          connectionSessionId = created.session_id;
          lastReviewUrl = created.review_url;
          pendingTitle = undefined;
          return created.session_id;
        })
        .finally(() => {
          creatingSessionPromise = null;
        });
    }
    return creatingSessionPromise;
  }

  async function callConnector(
    connector: ConnectorName,
    toolName: string,
    input: Record<string, unknown>,
  ) {
    try {
      const sid = await ensureOpenSession();
      const res = await client.invoke(sid, connector, toolName, input);
      return textOk(res);
    } catch (err) {
      return textErr((err as Error).message);
    }
  }

  // --- Kezar Session Meta-Tools ---
  server.tool(
    'kezar_begin_session',
    'Start or name a Kezar Action PR session. Fails closed if the current session already has staged operations.',
    { title: z.string().optional() },
    async ({ title }) => {
      try {
        if (creatingSessionPromise) {
          await creatingSessionPromise;
        }
        if (connectionSessionId) {
          const detail = await client.getSessionDetail(connectionSessionId);
          const hasStagedWrites = detail.ops.some((o) => o.reversibility_tier !== 'R0');
          if (detail.session.status === 'OPEN' && hasStagedWrites) {
            return textErr(
              `Session ${connectionSessionId} already has staged write operation(s). Call kezar_submit_pr first.`,
            );
          }
          if (detail.session.status === 'OPEN' && !hasStagedWrites) {
            let finalTitle = detail.session.title;
            if (title) {
              const renamed = await client.renameSession(connectionSessionId, title);
              finalTitle = renamed.session.title;
            }
            return textOk({
              session_id: detail.session.id,
              status: detail.session.status,
              title: finalTitle,
            });
          }
        }
        pendingTitle = title;
        const created = await client.createSession(title);
        connectionSessionId = created.session_id;
        lastReviewUrl = created.review_url;
        pendingTitle = undefined;
        return textOk(created);
      } catch (err) {
        return textErr((err as Error).message);
      }
    },
  );

  server.tool(
    'kezar_status',
    'Inspect the active Kezar Action PR session status, impact metrics, policy verdict, and review URL.',
    {},
    async () => {
      try {
        if (!connectionSessionId) {
          return textOk({
            session_id: null,
            title: null,
            status: 'NONE',
            op_count: 0,
            write_count: 0,
            pg_rows_affected: 0,
            stripe_net_delta_cents: 0,
            email_count: 0,
            http_count: 0,
            policy_verdict: null,
            review_url: null,
          });
        }
        const detail = await client.getSessionDetail(connectionSessionId);
        let pgRowsAffected = 0;
        let stripeNetDeltaCents = 0;
        let emailCount = 0;
        let httpCount = 0;
        let writeCount = 0;
        for (const op of detail.ops) {
          if (op.reversibility_tier !== 'R0') writeCount += 1;
          if (!op.diff_json) continue;
          if (op.diff_json.kind === 'postgres') pgRowsAffected += op.diff_json.rows.length;
          else if (op.diff_json.kind === 'stripe') stripeNetDeltaCents += op.diff_json.amount_delta_cents;
          else if (op.diff_json.kind === 'email') emailCount += 1;
          else if (op.diff_json.kind === 'http') httpCount += 1;
        }
        let reviewUrl = lastReviewUrl;
        if (!reviewUrl) {
          try {
            const h = await client.health();
            reviewUrl = `${h.ui_url}/prs/${detail.session.id}`;
          } catch {
            reviewUrl = null;
          }
        }
        return textOk({
          session_id: detail.session.id,
          title: detail.session.title,
          status: detail.session.status,
          op_count: detail.ops.length,
          write_count: writeCount,
          pg_rows_affected: pgRowsAffected,
          stripe_net_delta_cents: stripeNetDeltaCents,
          email_count: emailCount,
          http_count: httpCount,
          policy_verdict: detail.session.policy_verdict,
          review_url: reviewUrl,
        });
      } catch (err) {
        return textErr((err as Error).message);
      }
    },
  );

  server.tool(
    'kezar_discard_session',
    'Discard the active OPEN Kezar staging session without committing any writes.',
    {},
    async () => {
      try {
        if (!connectionSessionId) {
          return textOk({ discarded: false, reason: 'No active session.' });
        }
        const sid = connectionSessionId;
        const rejected = await client.reject(sid);
        connectionSessionId = null;
        lastReviewUrl = null;
        return textOk({ discarded: true, session_id: sid, status: rejected.session.status });
      } catch (err) {
        return textErr((err as Error).message);
      }
    },
  );

  server.tool(
    'kezar_submit_pr',
    'Freeze staged mutations into an Action PR, evaluate deterministic policies, and return the human review URL.',
    {
      title: z.string().min(1),
      summary: z.string().min(1),
    },
    async ({ title, summary }) => {
      try {
        if (!connectionSessionId) {
          return textErr('No active session with staged operations to submit.');
        }
        const sid = connectionSessionId;
        const result = await client.submit(sid, title, summary);
        connectionSessionId = null;
        lastReviewUrl = null;
        return textOk(result);
      } catch (err) {
        return textErr((err as Error).message);
      }
    },
  );

  // --- Postgres Connector Tools ---
  server.tool(
    'pg_describe_schema',
    'List Postgres tables, columns, and primary keys.',
    {},
    async () => callConnector('postgres', 'pg_describe_schema', {}),
  );

  server.tool(
    'pg_query',
    'Execute a read-only SELECT query with session RYOW visibility over staged writes.',
    {
      sql: z.string().min(1),
      params: z.array(z.unknown()).optional(),
    },
    async ({ sql, params }) =>
      callConnector('postgres', 'pg_query', { sql, ...(params ? { params } : {}) }),
  );

  server.tool(
    'pg_execute',
    'Stage a single-statement Postgres INSERT, UPDATE, or DELETE (with WHERE) without mutating live Postgres.',
    {
      sql: z.string().min(1),
      params: z.array(z.unknown()).optional(),
    },
    async ({ sql, params }) =>
      callConnector('postgres', 'pg_execute', { sql, ...(params ? { params } : {}) }),
  );

  // --- Stripe Connector Tools ---
  server.tool(
    'stripe_get_customer',
    'Get a Stripe customer by ID (R0 with session RYOW overlay).',
    { customer_id: z.string().min(1) },
    async (args) => callConnector('stripe', 'stripe_get_customer', args),
  );

  server.tool(
    'stripe_list_customers',
    'List Stripe customers (R0).',
    { email: z.string().optional(), limit: z.number().int().positive().optional() },
    async (args) => callConnector('stripe', 'stripe_list_customers', args),
  );

  server.tool(
    'stripe_get_charge',
    'Get a Stripe charge by ID (R0 with session RYOW overlay).',
    { charge_id: z.string().min(1) },
    async (args) => callConnector('stripe', 'stripe_get_charge', args),
  );

  server.tool(
    'stripe_list_charges',
    'List Stripe charges (R0).',
    { customer: z.string().optional(), limit: z.number().int().positive().optional() },
    async (args) => callConnector('stripe', 'stripe_list_charges', args),
  );

  server.tool(
    'stripe_get_subscription',
    'Get a Stripe subscription by ID (R0 with session RYOW overlay).',
    { subscription_id: z.string().min(1) },
    async (args) => callConnector('stripe', 'stripe_get_subscription', args),
  );

  server.tool(
    'stripe_list_subscriptions',
    'List Stripe subscriptions (R0).',
    {
      customer: z.string().optional(),
      status: z.string().optional(),
      limit: z.number().int().positive().optional(),
    },
    async (args) => callConnector('stripe', 'stripe_list_subscriptions', args),
  );

  server.tool(
    'stripe_list_invoices',
    'List Stripe invoices (R0).',
    {
      customer: z.string().optional(),
      subscription: z.string().optional(),
      limit: z.number().int().positive().optional(),
    },
    async (args) => callConnector('stripe', 'stripe_list_invoices', args),
  );

  server.tool(
    'stripe_create_refund',
    'Stage a Stripe refund (R3). Returns a symbolic $ref token for downstream steps.',
    {
      charge: z.string().optional(),
      payment_intent: z.string().optional(),
      amount: z.number().int().positive().optional(),
      reason: z.string().optional(),
      metadata: z.record(z.string()).optional(),
    },
    async (args) => callConnector('stripe', 'stripe_create_refund', args),
  );

  server.tool(
    'stripe_update_customer',
    'Stage a Stripe customer update (R1 reversible).',
    {
      customer_id: z.string().min(1),
      fields: z.object({
        email: z.string().optional(),
        name: z.string().optional(),
        description: z.string().optional(),
        metadata: z.record(z.string()).optional(),
      }),
    },
    async (args) => callConnector('stripe', 'stripe_update_customer', args),
  );

  server.tool(
    'stripe_update_subscription',
    'Stage a Stripe subscription update (R2 reversible).',
    {
      subscription_id: z.string().min(1),
      fields: z.object({
        cancel_at_period_end: z.boolean().optional(),
        metadata: z.record(z.string()).optional(),
        proration_behavior: z.string().optional(),
        items: z
          .array(
            z.object({
              id: z.string().optional(),
              price: z.string().optional(),
              quantity: z.number().int().positive().optional(),
            }),
          )
          .optional(),
      }),
    },
    async (args) => callConnector('stripe', 'stripe_update_subscription', args),
  );

  server.tool(
    'stripe_cancel_subscription',
    'Stage a Stripe subscription cancellation (R2 if cancel_at_period_end=true, R3 if immediate).',
    {
      subscription_id: z.string().min(1),
      cancel_at_period_end: z.boolean().optional(),
    },
    async (args) => callConnector('stripe', 'stripe_cancel_subscription', args),
  );

  // --- Email Connector Tool ---
  server.tool(
    'email_send',
    'Stage an outbound email (R4 strictly held until Action PR merge). Supports $ref interpolation.',
    {
      to: z
        .string()
        .min(1)
        .refine(
          (v) => v.includes('@') || REF_EXACT_REGEX.test(v),
          'Must be an email address or exact $ref token',
        ),
      subject: z.string().min(1),
      body_text: z.string().min(1),
      body_html: z.string().optional(),
      reply_to: z.string().optional(),
    },
    async (args) => callConnector('email', 'email_send', args),
  );

  // --- Declarative HTTP Connector Tool ---
  server.tool(
    'http_call',
    'Execute or stage a declarative HTTP/Webhook endpoint configured in kezar.yaml.',
    {
      endpoint: z.string().min(1),
      path_params: z.record(z.union([z.string(), z.number()])).optional(),
      query: z.record(z.union([z.string(), z.number(), z.boolean()])).optional(),
      body: z.record(z.unknown()).optional(),
    },
    async (args) => callConnector('http', 'http_call', args),
  );

  // --- Generic Upstream MCP Wrapper Tool ---
  server.tool(
    'mcp_upstream_call',
    'Invoke (R0) or stage (R1-R4) a tool on an upstream MCP server declared in kezar.yaml.',
    {
      server: z.string().min(1),
      tool: z.string().min(1),
      arguments: z.record(z.unknown()).optional(),
    },
    async (args) => callConnector('mcp_upstream', 'mcp_upstream_call', args),
  );

  return server;
}
