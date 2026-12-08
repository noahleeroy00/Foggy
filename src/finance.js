import { getCurrentUser } from "./auth.js";

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store"
    }
  });
}

function validOrigin(request) {
  const origin = request.headers.get("Origin");
  return !origin || origin === new URL(request.url).origin;
}

async function getArtist(request, env) {
  const user = await getCurrentUser(request, env);

  if (!user || user.role !== "artist" || !user.artist?.id) {
    return null;
  }

  return user.artist.id;
}

async function walletSummary(env, artistId) {
  const result = await env.DB.prepare(`
    SELECT
      COALESCE(SUM(
        CASE
          WHEN entry_type IN ('sale_credit', 'adjustment_credit')
            THEN amount_cents
          WHEN entry_type IN (
            'refund_debit',
            'withdrawal_debit',
            'adjustment_debit',
            'chargeback_debit'
          )
            THEN -amount_cents
          ELSE 0
        END
      ), 0) AS lifetime_balance_cents,

      COALESCE(SUM(
        CASE
          WHEN entry_type IN ('sale_credit', 'adjustment_credit')
            AND available_at IS NOT NULL
            AND available_at > CURRENT_TIMESTAMP
            THEN amount_cents
          ELSE 0
        END
      ), 0) AS pending_maturity_cents,

      COALESCE(SUM(
        CASE
          WHEN entry_type = 'sale_credit'
            AND available_at IS NOT NULL
            AND available_at <= CURRENT_TIMESTAMP
            THEN amount_cents
          WHEN entry_type = 'adjustment_credit'
            AND (
              available_at IS NULL
              OR available_at <= CURRENT_TIMESTAMP
            )
            THEN amount_cents
          WHEN entry_type IN (
            'refund_debit',
            'withdrawal_debit',
            'adjustment_debit',
            'chargeback_debit'
          )
            THEN -amount_cents
          ELSE 0
        END
      ), 0) AS matured_balance_cents,

      COALESCE(SUM(
        CASE
          WHEN entry_type = 'sale_credit'
            AND available_at IS NULL
            THEN amount_cents
          ELSE 0
        END
      ), 0) AS unscheduled_sale_credits_cents

    FROM financial_ledger
    WHERE artist_id = ?
  `).bind(artistId).first();

  const holds = await env.DB.prepare(`
    SELECT COALESCE(SUM(h.amount_cents), 0) AS held_cents
    FROM financial_holds h
    INNER JOIN financial_ledger l
      ON l.id = h.financial_ledger_id
     AND l.artist_id = h.artist_id
    WHERE h.artist_id = ?
      AND h.status = 'active'
      AND (
        (
          l.entry_type = 'sale_credit'
          AND l.available_at IS NOT NULL
          AND l.available_at <= CURRENT_TIMESTAMP
        )
        OR
        (
          l.entry_type = 'adjustment_credit'
          AND (
            l.available_at IS NULL
            OR l.available_at <= CURRENT_TIMESTAMP
          )
        )
      )
  `).bind(artistId).first();

  const reservations = await env.DB.prepare(`
    SELECT COALESCE(SUM(amount_cents), 0) AS reserved_cents
    FROM withdrawal_requests
    WHERE artist_id = ?
      AND status IN ('requested', 'approved', 'processing')
  `).bind(artistId).first();

  const lifetime = Number(result?.lifetime_balance_cents || 0);
  const matured = Number(result?.matured_balance_cents || 0);
  const pending = Number(result?.pending_maturity_cents || 0);
  const unscheduled = Number(result?.unscheduled_sale_credits_cents || 0);
  const held = Number(holds?.held_cents || 0);
  const reserved = Number(reservations?.reserved_cents || 0);

  return {
    currency: "ZAR",
    lifetimeBalanceCents: lifetime,
    maturedBalanceCents: matured,
    pendingMaturityCents: pending,
    unscheduledSaleCreditsCents: unscheduled,
    heldCents: held,
    reservedCents: reserved,
    availableCents: Math.max(0, matured - held - reserved),
    balanceShortfallCents: Math.max(0, held + reserved - matured),
    minimumWithdrawalCents: 5000,
    withdrawalsEnabled: false,
    paymentProviderConnected: false
  };
}

async function ledgerHistory(env, artistId, url) {
  const limit = Math.min(
    Math.max(Number(url.searchParams.get("limit")) || 25, 1),
    100
  );

  const before = url.searchParams.get("before");
  const beforeId = url.searchParams.get("beforeId");

  let query = `
    SELECT
      id,
      entry_type,
      amount_cents,
      currency,
      reference_type,
      reference_id,
      available_at,
      description,
      created_at
    FROM financial_ledger
    WHERE artist_id = ?
  `;

  const bindings = [artistId];

  if (before && beforeId) {
    query += " AND (created_at < ? OR (created_at = ? AND id < ?))";
    bindings.push(before, before, beforeId);
  } else if (before) {
    query += " AND created_at < ?";
    bindings.push(before);
  }

  query += " ORDER BY created_at DESC, id DESC LIMIT ?";
  bindings.push(limit);

  const result = await env.DB.prepare(query).bind(...bindings).all();
  const entries = result.results || [];
  const lastEntry = entries[entries.length - 1];

  return {
    entries,
    limit,
    nextCursor: entries.length === limit && lastEntry
      ? {
          before: lastEntry.created_at,
          beforeId: lastEntry.id
        }
      : null
  };
}

async function withdrawalHistory(env, artistId) {
  const result = await env.DB.prepare(`
    SELECT
      w.id,
      w.amount_cents,
      w.currency,
      w.status,
      w.requested_at,
      w.reviewed_at,
      w.processed_at,
      w.completed_at,
      w.failure_reason,
      a.bank_name,
      a.account_last4,
      a.account_holder_name
    FROM withdrawal_requests w
    INNER JOIN artist_payout_accounts a
      ON a.id = w.payout_account_id
     AND a.artist_id = w.artist_id
    WHERE w.artist_id = ?
    ORDER BY w.requested_at DESC
    LIMIT 100
  `).bind(artistId).all();

  return result.results || [];
}

export async function handleFinance(request, env) {
  const url = new URL(request.url);
  const path = url.pathname;

  const isArtistFinance = path.startsWith("/api/artist/finance/");
  const isAdminFinance = path.startsWith("/api/admin/finance/");

  if (!isArtistFinance && !isAdminFinance) return null;

  if (!validOrigin(request)) {
    return json({
      success: false,
      message: "Invalid request origin."
    }, 403);
  }

  if (isAdminFinance) {
    if (request.method !== "GET") {
      return json({ success: false, message: "This endpoint is read-only." }, 405);
    }

    try {
      const user = await getCurrentUser(request, env);
      if (!user || user.role !== "admin") {
        return json({ success: false, message: "Administrator sign-in required." }, 401);
      }

      if (path !== "/api/admin/finance/overview") {
        return json({ success: false, message: "Finance endpoint not found." }, 404);
      }

      const [ledger, platform, holds, reservations, statuses, withdrawals] =
        await Promise.all([
          env.DB.prepare(`
            SELECT
              (SELECT COUNT(*) FROM artists WHERE status = 'active') AS artist_count,
              COALESCE(SUM(CASE
                WHEN entry_type IN ('sale_credit','adjustment_credit')
                THEN amount_cents
                WHEN entry_type IN ('refund_debit','withdrawal_debit','adjustment_debit','chargeback_debit')
                THEN -amount_cents ELSE 0 END), 0) AS lifetime_cents,
              COALESCE(SUM(CASE
                WHEN entry_type IN ('sale_credit','adjustment_credit') AND available_at IS NOT NULL AND available_at > CURRENT_TIMESTAMP
                THEN amount_cents ELSE 0 END), 0) AS pending_cents,
              COALESCE(SUM(CASE
                WHEN entry_type = 'sale_credit'
                 AND available_at IS NOT NULL
                 AND available_at <= CURRENT_TIMESTAMP
                THEN amount_cents
                WHEN entry_type = 'adjustment_credit'
                 AND (available_at IS NULL OR available_at <= CURRENT_TIMESTAMP)
                THEN amount_cents
                WHEN entry_type IN ('refund_debit','withdrawal_debit','adjustment_debit','chargeback_debit')
                THEN -amount_cents ELSE 0 END), 0) AS matured_cents
            FROM financial_ledger
          `).first(),

          env.DB.prepare(`
            SELECT
              COALESCE(SUM(CASE WHEN entry_type IN ('commission_credit','adjustment_credit')
                THEN amount_cents
                WHEN entry_type IN ('refund_debit','chargeback_debit','adjustment_debit')
                THEN -amount_cents ELSE 0 END), 0) AS net_commission_cents,
              COALESCE(SUM(CASE WHEN entry_type = 'commission_credit'
                THEN amount_cents ELSE 0 END), 0) AS gross_commission_cents
            FROM platform_ledger
          `).first(),

          env.DB.prepare(`
            SELECT COALESCE(SUM(h.amount_cents), 0) AS held_cents
            FROM financial_holds h
            INNER JOIN financial_ledger l
              ON l.id = h.financial_ledger_id
             AND l.artist_id = h.artist_id
            WHERE h.status = 'active'
              AND (
                (
                  l.entry_type = 'sale_credit'
                  AND l.available_at IS NOT NULL
                  AND l.available_at <= CURRENT_TIMESTAMP
                )
                OR
                (
                  l.entry_type = 'adjustment_credit'
                  AND (
                    l.available_at IS NULL
                    OR l.available_at <= CURRENT_TIMESTAMP
                  )
                )
              )
          `).first(),

          env.DB.prepare(`
            SELECT COALESCE(SUM(amount_cents), 0) AS reserved_cents
            FROM withdrawal_requests
            WHERE status IN ('requested','approved','processing')
          `).first(),

          env.DB.prepare(`
            SELECT status, COUNT(*) AS request_count,
                   COALESCE(SUM(amount_cents), 0) AS amount_cents
            FROM withdrawal_requests
            GROUP BY status
          `).all(),

          env.DB.prepare(`
            SELECT
              w.id, w.amount_cents, w.currency, w.status,
              w.requested_at, w.reviewed_at, w.processed_at,
              w.completed_at, w.failure_reason,
              ar.artist_name,
              a.account_holder_name, a.bank_name, a.account_last4
            FROM withdrawal_requests w
            JOIN artists ar ON ar.id = w.artist_id
            JOIN artist_payout_accounts a
              ON a.id = w.payout_account_id
             AND a.artist_id = w.artist_id
            ORDER BY w.requested_at DESC
            LIMIT 100
          `).all()
        ]);

      const matured = Number(ledger?.matured_cents || 0);
      const held = Number(holds?.held_cents || 0);
      const reserved = Number(reservations?.reserved_cents || 0);

      return json({
        success: true,
        overview: {
          currency: "ZAR",
          artistCount: Number(ledger?.artist_count || 0),
          artistLifetimeCents: Number(ledger?.lifetime_cents || 0),
          artistPendingCents: Number(ledger?.pending_cents || 0),
          artistMaturedCents: matured,
          artistHeldCents: held,
          artistReservedCents: reserved,
          artistAvailableCents: Math.max(0, matured - held - reserved),
          artistBalanceShortfallCents: Math.max(0, held + reserved - matured),
          platformGrossCommissionCents: Number(platform?.gross_commission_cents || 0),
          platformNetCommissionCents: Number(platform?.net_commission_cents || 0),
          withdrawalsEnabled: false,
          paymentProviderConnected: false
        },
        withdrawalStatuses: statuses.results || [],
        withdrawals: withdrawals.results || []
      });
    } catch (error) {
      console.error("FOGGY admin finance overview:", error);
      return json({ success: false, message: "Unable to load finance overview." }, 500);
    }
  }

  if (request.method !== "GET") {
    return json({
      success: false,
      message: "This finance endpoint is currently read-only."
    }, 405);
  }

  try {
    const artistId = await getArtist(request, env);

    if (!artistId) {
      return json({
        success: false,
        message: "Artist sign-in required."
      }, 401);
    }

    if (path === "/api/artist/finance/summary") {
      const summary = await walletSummary(env, artistId);
      return json({ success: true, summary });
    }

    if (path === "/api/artist/finance/ledger") {
      const history = await ledgerHistory(env, artistId, url);
      return json({ success: true, ...history });
    }

    if (path === "/api/artist/finance/withdrawals") {
      const withdrawals = await withdrawalHistory(env, artistId);
      return json({ success: true, withdrawals });
    }

    return json({
      success: false,
      message: "Finance endpoint not found."
    }, 404);

  } catch (error) {
    console.error("FOGGY finance API:", error);

    return json({
      success: false,
      message: "Unable to load financial information."
    }, 500);
  }
}
