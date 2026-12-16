import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { Ledger } from '../ledger.js';
import { loadConfig } from '../config.js';
import { KezarEngine } from '../engine.js';
import { attachWebhookNotifier } from '../notifier.js';
import { MockStripeBackend, StripeConnector } from '../../../connectors/src/index.js';
import type { Connector, ConnectorName } from '../types.js';

describe('webhook notifier', () => {
  it('posts Slack Block Kit payloads for subscribed lifecycle events', async () => {
    const ledger = new Ledger(':memory:');
    const config = loadConfig(path.resolve(process.cwd(), 'kezar.yaml'));
    config.notifications = {
      webhook_url: 'https://hooks.slack.example.com/services/T000/B000/XXX',
      events: ['PR_SUBMITTED', 'PR_MERGED'],
    };

    const stripeBackend = new MockStripeBackend();
    stripeBackend.seedCharge({
      id: 'ch_notify',
      customer: 'cus_1',
      amount: 5000,
      amount_refunded: 0,
      refunded: false,
      currency: 'usd',
      status: 'succeeded',
    });

    const engine = new KezarEngine(
      ledger,
      config,
      new Map<ConnectorName, Connector>([['stripe', new StripeConnector(stripeBackend)]]),
    );

    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const mockFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({
        url: String(url),
        body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
      });
      return new Response('ok', { status: 200 });
    }) as typeof fetch;

    const detach = attachWebhookNotifier(engine, config, () => 'http://127.0.0.1:4311', mockFetch);
    try {
      const s = engine.createSession('Slack alert test');
      await engine.invoke(s.id, 'stripe', 'stripe_create_refund', {
        charge: 'ch_notify',
        amount: 2500,
      });
      await engine.submit(s.id, 'Refund $25', 'Customer overbilled');
      await engine.merge(s.id);
      await new Promise((r) => setTimeout(r, 25));

      assert.equal(calls.length, 2);
      assert.equal(calls[0].url, 'https://hooks.slack.example.com/services/T000/B000/XXX');
      assert.ok(String(calls[0].body.text).includes('Refund $25'));
      assert.ok(String(calls[0].body.text).includes(`/prs/${s.id}`));
      assert.ok(Array.isArray(calls[0].body.blocks));
      assert.ok(String(calls[1].body.text).includes('[MERGED]'));
    } finally {
      detach();
      ledger.close();
    }
  });
});
