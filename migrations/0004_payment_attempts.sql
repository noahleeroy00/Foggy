-- FOGGY payment attempts and webhook idempotency.
-- Provider credentials and live payment processing are configured separately.

CREATE TABLE IF NOT EXISTS payment_attempts (
    id TEXT PRIMARY KEY,
    purchase_id TEXT NOT NULL,
    provider TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'initiated'
        CHECK (
            status IN (
                'initiated',
                'checkout_pending',
                'paid',
                'failed',
                'expired',
                'cancelled'
            )
        ),
    provider_reference TEXT UNIQUE,
    checkout_url TEXT,
    amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
    currency TEXT NOT NULL DEFAULT 'ZAR'
        CHECK (currency = 'ZAR'),
    expires_at TEXT,
    failure_code TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,

    FOREIGN KEY (purchase_id)
        REFERENCES purchases(id)
        ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_payment_attempts_purchase
    ON payment_attempts(purchase_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_payment_attempts_status
    ON payment_attempts(status, created_at);

CREATE UNIQUE INDEX IF NOT EXISTS idx_payment_attempts_one_active
    ON payment_attempts(purchase_id)
    WHERE status IN ('initiated', 'checkout_pending');


-- Extend the existing payment_events table from migration 0001.
ALTER TABLE payment_events ADD COLUMN payload_hash TEXT;

ALTER TABLE payment_events ADD COLUMN processing_status TEXT
    NOT NULL DEFAULT 'received'
    CHECK (
        processing_status IN (
            'received',
            'processed',
            'ignored',
            'failed'
        )
    );

ALTER TABLE payment_events ADD COLUMN received_at TEXT
    NOT NULL DEFAULT CURRENT_TIMESTAMP;

ALTER TABLE payment_events ADD COLUMN failure_reason TEXT;

CREATE INDEX IF NOT EXISTS idx_payment_events_status
    ON payment_events(processing_status, received_at);
