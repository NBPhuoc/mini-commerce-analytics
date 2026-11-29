CREATE TABLE mock_payment.transactions (
  id text PRIMARY KEY, merchant_id text NOT NULL, order_ref text NOT NULL, attempt_ref text NOT NULL UNIQUE,
  idempotency_key text NOT NULL UNIQUE, request_hash text NOT NULL, amount_vnd bigint NOT NULL,
  currency text NOT NULL DEFAULT 'VND', expires_at timestamptz NOT NULL, return_destination text NOT NULL,
  state text NOT NULL DEFAULT 'CREATED', version bigint NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT transactions_identity_check CHECK (id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$' AND merchant_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$' AND order_ref ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$' AND attempt_ref ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  CONSTRAINT transactions_key_check CHECK (length(idempotency_key) BETWEEN 16 AND 128 AND request_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT transactions_values_check CHECK (amount_vnd > 0 AND currency = 'VND' AND return_destination = 'PAYMENT_RESULT' AND version > 0),
  CONSTRAINT transactions_state_check CHECK (state IN ('CREATED', 'PENDING', 'SUCCEEDED', 'FAILED', 'CANCELLED', 'EXPIRED'))
);
CREATE INDEX transactions_order_idx ON mock_payment.transactions (merchant_id, order_ref);
CREATE TABLE mock_payment.sessions (
  transaction_id text PRIMARY KEY REFERENCES mock_payment.transactions(id), token_hash text NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT sessions_hash_check CHECK (token_hash ~ '^[0-9a-f]{64}$')
);
CREATE TABLE mock_payment.receipts (
  id text PRIMARY KEY, transaction_id text NOT NULL REFERENCES mock_payment.transactions(id),
  amount_vnd bigint NOT NULL, currency text NOT NULL DEFAULT 'VND', provider_event_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT receipts_values_check CHECK (id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$' AND amount_vnd > 0 AND currency = 'VND'),
  CONSTRAINT receipts_full_amount_unique UNIQUE (id, amount_vnd, currency)
);
CREATE INDEX receipts_transaction_idx ON mock_payment.receipts (transaction_id);
CREATE TABLE mock_payment.refunds (
  id text PRIMARY KEY, merchant_refund_ref text NOT NULL UNIQUE, receipt_id text NOT NULL,
  idempotency_key text NOT NULL UNIQUE, request_hash text NOT NULL, amount_vnd bigint NOT NULL,
  currency text NOT NULL DEFAULT 'VND', state text NOT NULL DEFAULT 'PENDING', provider_event_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT refunds_identity_check CHECK (id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$' AND merchant_refund_ref ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$' AND length(idempotency_key) BETWEEN 16 AND 128 AND request_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT refunds_values_check CHECK (amount_vnd > 0 AND currency = 'VND' AND state IN ('PENDING', 'SUCCEEDED', 'FAILED')),
  CONSTRAINT refunds_full_receipt_fk FOREIGN KEY (receipt_id, amount_vnd, currency) REFERENCES mock_payment.receipts (id, amount_vnd, currency)
);
CREATE UNIQUE INDEX refunds_one_live_per_receipt ON mock_payment.refunds (receipt_id) WHERE state IN ('PENDING', 'SUCCEEDED');
CREATE TABLE mock_payment.events (
  id text PRIMARY KEY, transaction_id text NOT NULL REFERENCES mock_payment.transactions(id),
  payload text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT events_id_check CHECK (id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  CONSTRAINT events_payload_size_check CHECK (octet_length(payload) BETWEEN 2 AND 65536)
);
CREATE INDEX events_transaction_idx ON mock_payment.events (transaction_id);
CREATE TABLE mock_payment.deliveries (
  event_id text PRIMARY KEY REFERENCES mock_payment.events(id), state text NOT NULL DEFAULT 'PENDING',
  attempts integer NOT NULL DEFAULT 0, next_attempt_at timestamptz NOT NULL DEFAULT now(),
  lease_token text, lease_until timestamptz, last_status integer, updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT deliveries_state_check CHECK (state IN ('PENDING', 'DELIVERED', 'FAILED') AND attempts >= 0),
  CONSTRAINT deliveries_lease_check CHECK ((lease_token IS NULL) = (lease_until IS NULL) AND (state = 'PENDING' OR lease_token IS NULL)),
  CONSTRAINT deliveries_status_check CHECK (last_status IS NULL OR last_status BETWEEN 100 AND 599)
);
CREATE INDEX deliveries_due_idx ON mock_payment.deliveries (next_attempt_at) WHERE state = 'PENDING';
GRANT SELECT, INSERT ON mock_payment.transactions, mock_payment.sessions, mock_payment.receipts, mock_payment.refunds, mock_payment.events, mock_payment.deliveries TO mock_runtime;
GRANT UPDATE (state, version, updated_at) ON mock_payment.transactions TO mock_runtime;
GRANT UPDATE (state, provider_event_at, updated_at) ON mock_payment.refunds TO mock_runtime;
GRANT UPDATE (state, attempts, next_attempt_at, lease_token, lease_until, last_status, updated_at) ON mock_payment.deliveries TO mock_runtime;
