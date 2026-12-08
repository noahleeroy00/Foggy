-- Records the actual payment split reported by Paystack.
-- A successful payment is NOT proof that bank settlement has completed.
CREATE TABLE IF NOT EXISTS provider_split_records (
    id TEXT PRIMARY KEY,
    purchase_id TEXT NOT NULL UNIQUE,
    payment_attempt_id TEXT NOT NULL UNIQUE,
    provider TEXT NOT NULL,
    provider_reference TEXT NOT NULL UNIQUE,
    provider_transaction_id TEXT,
    currency TEXT NOT NULL DEFAULT 'ZAR' CHECK (currency = 'ZAR'),
    gross_amount_cents INTEGER NOT NULL CHECK (gross_amount_cents > 0),
    artist_amount_cents INTEGER NOT NULL CHECK (artist_amount_cents >= 0),
    platform_amount_cents INTEGER NOT NULL CHECK (platform_amount_cents >= 0),
    provider_fee_cents INTEGER NOT NULL DEFAULT 0 CHECK (provider_fee_cents >= 0),
    split_verified INTEGER NOT NULL DEFAULT 0 CHECK (split_verified IN (0, 1)),
    payment_confirmed_at TEXT NOT NULL,
    provider_settlement_status TEXT NOT NULL DEFAULT 'not_confirmed'
        CHECK (provider_settlement_status IN (
            'not_confirmed',
            'pending',
            'settled',
            'failed',
            'reversed'
        )),
    provider_settled_at TEXT,
    settlement_reference TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,

    FOREIGN KEY (purchase_id) REFERENCES purchases(id) ON DELETE RESTRICT,
    FOREIGN KEY (payment_attempt_id) REFERENCES payment_attempts(id) ON DELETE RESTRICT,

    CHECK (
        artist_amount_cents + platform_amount_cents + provider_fee_cents
        <= gross_amount_cents
    )
);

CREATE INDEX IF NOT EXISTS idx_provider_split_status
ON provider_split_records(provider_settlement_status, created_at);

CREATE INDEX IF NOT EXISTS idx_provider_split_settlement
ON provider_split_records(provider_settled_at);
