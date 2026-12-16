CREATE TABLE IF NOT EXISTS customers (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  name TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS subscriptions (
  id TEXT PRIMARY KEY,
  customer_id TEXT NOT NULL REFERENCES customers(id),
  plan_id TEXT NOT NULL,
  status TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS refund_ledger (
  id SERIAL PRIMARY KEY,
  customer_id TEXT NOT NULL,
  stripe_refund_id TEXT NOT NULL,
  amount_cents INTEGER NOT NULL
);

INSERT INTO customers (id, email, name)
VALUES
  ('cust_1', 'alice@acme.io', 'Alice Vance'),
  ('cust_2', 'bob@globex.io', 'Bob Mercer')
ON CONFLICT (id) DO NOTHING;

INSERT INTO subscriptions (id, customer_id, plan_id, status)
VALUES
  ('sub_42', 'cust_1', 'pro', 'past_due'),
  ('sub_99', 'cust_2', 'starter', 'past_due')
ON CONFLICT (id) DO NOTHING;
