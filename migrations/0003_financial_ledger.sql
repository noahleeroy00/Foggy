PRAGMA foreign_keys = ON;

-- ==========================================
-- FOGGY FINANCIAL ENGINE
-- Artist ledger, platform ledger and withdrawals
-- Currency: ZAR
-- ==========================================

-- 1. ARTIST LEDGER
-- Positive amounts; entry_type determines the direction.
-- Sale credits mature only when available_at is reached.
CREATE TABLE IF NOT EXISTS financial_ledger (
    id TEXT PRIMARY KEY,
    artist_id TEXT NOT NULL,
    purchase_id TEXT,

    entry_type TEXT NOT NULL CHECK (
        entry_type IN (
            'sale_credit',
            'refund_debit',
            'withdrawal_debit',
            'adjustment_credit',
            'adjustment_debit',
            'chargeback_debit'
        )
    ),

    amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
    currency TEXT NOT NULL DEFAULT 'ZAR' CHECK (currency = 'ZAR'),

    reference_type TEXT NOT NULL,
    reference_id TEXT NOT NULL,

    available_at TEXT,
    description TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,

    FOREIGN KEY (artist_id)
        REFERENCES artists(id) ON DELETE RESTRICT,

    FOREIGN KEY (purchase_id)
        REFERENCES purchases(id) ON DELETE RESTRICT,

    UNIQUE (id, artist_id),
    UNIQUE (entry_type, reference_type, reference_id)
);

CREATE INDEX IF NOT EXISTS idx_ledger_artist_created
ON financial_ledger(artist_id, created_at);

CREATE INDEX IF NOT EXISTS idx_ledger_artist_available
ON financial_ledger(artist_id, available_at);

CREATE INDEX IF NOT EXISTS idx_ledger_purchase
ON financial_ledger(purchase_id);


-- 2. PLATFORM LEDGER
-- FOGGY's commission is accounted for separately
-- and is never credited to an artist's balance.
CREATE TABLE IF NOT EXISTS platform_ledger (
    id TEXT PRIMARY KEY,
    purchase_id TEXT,

    entry_type TEXT NOT NULL CHECK (
        entry_type IN (
            'commission_credit',
            'refund_debit',
            'chargeback_debit',
            'adjustment_credit',
            'adjustment_debit'
        )
    ),

    amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
    currency TEXT NOT NULL DEFAULT 'ZAR' CHECK (currency = 'ZAR'),

    reference_type TEXT NOT NULL,
    reference_id TEXT NOT NULL,

    description TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,

    FOREIGN KEY (purchase_id)
        REFERENCES purchases(id) ON DELETE RESTRICT,

    UNIQUE (entry_type, reference_type, reference_id)
);

CREATE INDEX IF NOT EXISTS idx_platform_ledger_created
ON platform_ledger(created_at);

CREATE INDEX IF NOT EXISTS idx_platform_ledger_purchase
ON platform_ledger(purchase_id);


-- 3. SOUTH AFRICAN NON-BUSINESS DAYS
-- The backend must populate public holidays and
-- calculate each five-working-day maturity date.
CREATE TABLE IF NOT EXISTS non_business_days (
    calendar_date TEXT PRIMARY KEY,
    description TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);


-- 4. ARTIST PAYOUT ACCOUNTS
-- Do not store full bank account numbers here.
-- Use a provider token/reference for sensitive details.
CREATE TABLE IF NOT EXISTS artist_payout_accounts (
    id TEXT PRIMARY KEY,
    artist_id TEXT NOT NULL,

    provider TEXT NOT NULL,
    provider_account_reference TEXT,

    account_holder_name TEXT NOT NULL,
    bank_name TEXT NOT NULL,
    account_last4 TEXT NOT NULL
        CHECK (length(account_last4) = 4),

    account_type TEXT,
    branch_code TEXT,

    verification_status TEXT NOT NULL DEFAULT 'pending'
        CHECK (
            verification_status IN (
                'pending',
                'verified',
                'rejected'
            )
        ),

    is_default INTEGER NOT NULL DEFAULT 0
        CHECK (is_default IN (0, 1)),

    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,

    FOREIGN KEY (artist_id)
        REFERENCES artists(id) ON DELETE RESTRICT,

    UNIQUE (id, artist_id)
);

CREATE INDEX IF NOT EXISTS idx_payout_accounts_artist
ON artist_payout_accounts(artist_id);

CREATE UNIQUE INDEX IF NOT EXISTS idx_payout_accounts_one_default
ON artist_payout_accounts(artist_id)
WHERE is_default = 1;

CREATE UNIQUE INDEX IF NOT EXISTS idx_payout_accounts_provider_reference
ON artist_payout_accounts(provider, provider_account_reference)
WHERE provider_account_reference IS NOT NULL
  AND provider_account_reference != '';


-- 5. WITHDRAWAL REQUESTS
-- requested, approved and processing withdrawals reserve
-- funds. Only paid withdrawals create a ledger debit.
-- Failed, rejected and cancelled requests release the reserve.
CREATE TABLE IF NOT EXISTS withdrawal_requests (
    id TEXT PRIMARY KEY,
    artist_id TEXT NOT NULL,
    payout_account_id TEXT NOT NULL,
    idempotency_key TEXT NOT NULL UNIQUE,

    amount_cents INTEGER NOT NULL
        CHECK (amount_cents >= 5000),

    currency TEXT NOT NULL DEFAULT 'ZAR'
        CHECK (currency = 'ZAR'),

    status TEXT NOT NULL DEFAULT 'requested'
        CHECK (
            status IN (
                'requested',
                'approved',
                'rejected',
                'processing',
                'paid',
                'failed',
                'cancelled'
            )
        ),

    provider TEXT,
    provider_payout_reference TEXT UNIQUE,

    admin_notes TEXT,
    failure_reason TEXT,

    requested_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    reviewed_at TEXT,
    processed_at TEXT,
    completed_at TEXT,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,

    FOREIGN KEY (artist_id)
        REFERENCES artists(id) ON DELETE RESTRICT,

    FOREIGN KEY (payout_account_id, artist_id)
        REFERENCES artist_payout_accounts(id, artist_id)
        ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_withdrawals_artist
ON withdrawal_requests(artist_id, requested_at);

CREATE INDEX IF NOT EXISTS idx_withdrawals_status
ON withdrawal_requests(status);


-- 6. WITHDRAWAL AUDIT HISTORY
CREATE TABLE IF NOT EXISTS withdrawal_events (
    id TEXT PRIMARY KEY,
    withdrawal_id TEXT NOT NULL,

    event_type TEXT NOT NULL CHECK (
        event_type IN (
            'requested',
            'approved',
            'rejected',
            'processing',
            'paid',
            'failed',
            'cancelled'
        )
    ),

    actor_type TEXT NOT NULL
        CHECK (actor_type IN ('artist', 'admin', 'system')),

    actor_id TEXT,
    details_json TEXT,

    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,

    FOREIGN KEY (withdrawal_id)
        REFERENCES withdrawal_requests(id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_withdrawal_events_request
ON withdrawal_events(withdrawal_id, created_at);


-- ==========================================

-- 7. FINANCIAL HOLDS
-- Active holds reduce the amount an artist can withdraw.
-- A hold never changes the underlying ledger entry.
CREATE TABLE IF NOT EXISTS financial_holds (
    id TEXT PRIMARY KEY,
    artist_id TEXT NOT NULL,
    financial_ledger_id TEXT NOT NULL,
    amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
    reason TEXT NOT NULL CHECK (
        reason IN (
            'payment_review',
            'refund_review',
            'chargeback_review',
            'fraud_review',
            'compliance_review',
            'admin_review'
        )
    ),
    status TEXT NOT NULL DEFAULT 'active'
        CHECK (status IN ('active', 'released')),
    reference_type TEXT NOT NULL,
    reference_id TEXT NOT NULL,
    notes TEXT,
    created_by_type TEXT NOT NULL
        CHECK (created_by_type IN ('admin', 'system')),
    created_by_id TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    released_at TEXT,
    released_by_type TEXT
        CHECK (released_by_type IS NULL OR released_by_type IN ('admin', 'system')),
    released_by_id TEXT,
    release_notes TEXT,

    FOREIGN KEY (artist_id)
        REFERENCES artists(id) ON DELETE RESTRICT,
    FOREIGN KEY (financial_ledger_id, artist_id)
        REFERENCES financial_ledger(id, artist_id) ON DELETE RESTRICT,

    UNIQUE (reference_type, reference_id)
);

CREATE INDEX IF NOT EXISTS idx_financial_holds_artist_status
ON financial_holds(artist_id, status, created_at);

CREATE INDEX IF NOT EXISTS idx_financial_holds_ledger_status
ON financial_holds(financial_ledger_id, status);

-- 8. FINANCIAL HOLD AUDIT HISTORY
CREATE TABLE IF NOT EXISTS financial_hold_events (
    id TEXT PRIMARY KEY,
    financial_hold_id TEXT NOT NULL,
    event_type TEXT NOT NULL
        CHECK (event_type IN ('created', 'released', 'adjusted')),
    actor_type TEXT NOT NULL
        CHECK (actor_type IN ('admin', 'system')),
    actor_id TEXT,
    amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
    details_json TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,

    FOREIGN KEY (financial_hold_id)
        REFERENCES financial_holds(id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_financial_hold_events_hold
ON financial_hold_events(financial_hold_id, created_at);

-- END FOGGY FINANCIAL ENGINE MIGRATION
-- ==========================================
