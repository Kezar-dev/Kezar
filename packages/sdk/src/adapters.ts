import type { KezarSession } from './client.js';

export interface KezarToolDefinition {
  name: string;
  description: string;
  parameters: {
    type: 'object';
    properties: Record<string, unknown>;
    required?: string[];
  };
}

export const KEZAR_TOOL_DEFINITIONS: KezarToolDefinition[] = [
  {
    name: 'kezar_submit_pr',
    description: 'Freeze staged mutations into an Action PR for review or auto-merge.',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Short PR title' },
        summary: { type: 'string', description: 'One-sentence business summary' },
      },
      required: ['title', 'summary'],
    },
  },
  {
    name: 'pg_describe_schema',
    description: 'List Postgres tables, columns, and primary keys.',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'pg_query',
    description: 'Execute a read-only SQL query with session RYOW visibility.',
    parameters: {
      type: 'object',
      properties: {
        sql: { type: 'string' },
        params: { type: 'array', items: {} },
      },
      required: ['sql'],
    },
  },
  {
    name: 'pg_execute',
    description: 'Stage a Postgres INSERT, UPDATE, or DELETE (with WHERE) without mutating live DB.',
    parameters: {
      type: 'object',
      properties: {
        sql: { type: 'string' },
        params: { type: 'array', items: {} },
      },
      required: ['sql'],
    },
  },
  {
    name: 'stripe_get_customer',
    description: 'Get a Stripe customer by ID (R0 with session overlay).',
    parameters: {
      type: 'object',
      properties: { customer_id: { type: 'string' } },
      required: ['customer_id'],
    },
  },
  {
    name: 'stripe_list_customers',
    description: 'List Stripe customers (R0).',
    parameters: {
      type: 'object',
      properties: { email: { type: 'string' }, limit: { type: 'integer' } },
    },
  },
  {
    name: 'stripe_get_charge',
    description: 'Get a Stripe charge by ID (R0 with session overlay).',
    parameters: {
      type: 'object',
      properties: { charge_id: { type: 'string' } },
      required: ['charge_id'],
    },
  },
  {
    name: 'stripe_list_charges',
    description: 'List Stripe charges (R0).',
    parameters: {
      type: 'object',
      properties: { customer: { type: 'string' }, limit: { type: 'integer' } },
    },
  },
  {
    name: 'stripe_get_subscription',
    description: 'Get a Stripe subscription by ID (R0 with session overlay).',
    parameters: {
      type: 'object',
      properties: { subscription_id: { type: 'string' } },
      required: ['subscription_id'],
    },
  },
  {
    name: 'stripe_list_subscriptions',
    description: 'List Stripe subscriptions (R0).',
    parameters: {
      type: 'object',
      properties: {
        customer: { type: 'string' },
        status: { type: 'string' },
        limit: { type: 'integer' },
      },
    },
  },
  {
    name: 'stripe_list_invoices',
    description: 'List Stripe invoices (R0).',
    parameters: {
      type: 'object',
      properties: {
        customer: { type: 'string' },
        subscription: { type: 'string' },
        limit: { type: 'integer' },
      },
    },
  },
  {
    name: 'stripe_create_refund',
    description: 'Stage a Stripe refund (R3). Produces a $ref token for downstream steps.',
    parameters: {
      type: 'object',
      properties: {
        charge: { type: 'string' },
        payment_intent: { type: 'string' },
        amount: { type: 'integer' },
        reason: { type: 'string' },
        metadata: { type: 'object' },
      },
    },
  },
  {
    name: 'stripe_update_customer',
    description: 'Stage a Stripe customer update (R1).',
    parameters: {
      type: 'object',
      properties: {
        customer_id: { type: 'string' },
        fields: { type: 'object' },
      },
      required: ['customer_id', 'fields'],
    },
  },
  {
    name: 'stripe_update_subscription',
    description: 'Stage a Stripe subscription update (R2).',
    parameters: {
      type: 'object',
      properties: {
        subscription_id: { type: 'string' },
        fields: { type: 'object' },
      },
      required: ['subscription_id', 'fields'],
    },
  },
  {
    name: 'stripe_cancel_subscription',
    description: 'Stage a Stripe subscription cancellation (R2/R3).',
    parameters: {
      type: 'object',
      properties: {
        subscription_id: { type: 'string' },
        cancel_at_period_end: { type: 'boolean' },
      },
      required: ['subscription_id'],
    },
  },
  {
    name: 'email_send',
    description: 'Stage an outbound email (R4 strictly held until Action PR merge).',
    parameters: {
      type: 'object',
      properties: {
        to: { type: 'string' },
        subject: { type: 'string' },
        body_text: { type: 'string' },
        body_html: { type: 'string' },
        reply_to: { type: 'string' },
      },
      required: ['to', 'subject', 'body_text'],
    },
  },
  {
    name: 'http_call',
    description: 'Stage or execute a configured declarative HTTP endpoint.',
    parameters: {
      type: 'object',
      properties: {
        endpoint: { type: 'string' },
        path_params: { type: 'object' },
        query: { type: 'object' },
        body: { type: 'object' },
      },
      required: ['endpoint'],
    },
  },
  {
    name: 'mcp_upstream_call',
    description: 'Invoke or stage a tool on a configured upstream MCP server.',
    parameters: {
      type: 'object',
      properties: {
        server: { type: 'string' },
        tool: { type: 'string' },
        arguments: { type: 'object' },
      },
      required: ['server', 'tool'],
    },
  },
];

export function toOpenAITools() {
  return KEZAR_TOOL_DEFINITIONS.map((def) => ({
    type: 'function' as const,
    function: {
      name: def.name,
      description: def.description,
      parameters: def.parameters,
    },
  }));
}

export function toAnthropicTools() {
  return KEZAR_TOOL_DEFINITIONS.map((def) => ({
    name: def.name,
    description: def.description,
    input_schema: def.parameters,
  }));
}

export async function executeToolCall(
  session: KezarSession,
  toolName: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  switch (toolName) {
    case 'kezar_submit_pr':
      return session.submit(String(args.title ?? ''), String(args.summary ?? ''));
    case 'pg_describe_schema':
      return session.pgDescribeSchema();
    case 'pg_query':
      return session.pgQuery(
        String(args.sql ?? ''),
        Array.isArray(args.params) ? args.params : undefined,
      );
    case 'pg_execute':
      return session.pgExecute(
        String(args.sql ?? ''),
        Array.isArray(args.params) ? args.params : undefined,
      );
    case 'stripe_get_customer':
      return session.stripeGetCustomer(String(args.customer_id ?? ''));
    case 'stripe_list_customers':
      return session.stripeListCustomers(args as { email?: string; limit?: number });
    case 'stripe_get_charge':
      return session.stripeGetCharge(String(args.charge_id ?? ''));
    case 'stripe_list_charges':
      return session.stripeListCharges(args as { customer?: string; limit?: number });
    case 'stripe_get_subscription':
      return session.stripeGetSubscription(String(args.subscription_id ?? ''));
    case 'stripe_list_subscriptions':
      return session.stripeListSubscriptions(
        args as { customer?: string; status?: string; limit?: number },
      );
    case 'stripe_list_invoices':
      return session.stripeListInvoices(
        args as { customer?: string; subscription?: string; limit?: number },
      );
    case 'stripe_create_refund':
      return session.stripeCreateRefund(
        args as Parameters<KezarSession['stripeCreateRefund']>[0],
      );
    case 'stripe_update_customer':
      return session.stripeUpdateCustomer(
        String(args.customer_id ?? ''),
        (args.fields ?? {}) as Parameters<KezarSession['stripeUpdateCustomer']>[1],
      );
    case 'stripe_update_subscription':
      return session.stripeUpdateSubscription(
        String(args.subscription_id ?? ''),
        (args.fields ?? {}) as Parameters<KezarSession['stripeUpdateSubscription']>[1],
      );
    case 'stripe_cancel_subscription':
      return session.stripeCancelSubscription(
        String(args.subscription_id ?? ''),
        typeof args.cancel_at_period_end === 'boolean' ? args.cancel_at_period_end : true,
      );
    case 'email_send':
      return session.emailSend(args as Parameters<KezarSession['emailSend']>[0]);
    case 'http_call':
      return session.httpCall(args as Parameters<KezarSession['httpCall']>[0]);
    case 'mcp_upstream_call':
      return session.mcpUpstreamCall(args as Parameters<KezarSession['mcpUpstreamCall']>[0]);
    default:
      throw new Error(`Unknown Kezar tool "${toolName}"`);
  }
}
