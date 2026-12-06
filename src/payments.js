import { getCurrentUser } from "./auth.js";
import { calculateArtistMaturityDate } from "./business-days.js";

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store"
    }
  });
}

function validWriteOrigin(request) {
  const origin = request.headers.get("Origin");
  if (!origin) return false;

  try {
    return origin === new URL(request.url).origin;
  } catch {
    return false;
  }
}

export async function handlePayments(request, env) {
  const url = new URL(request.url);
  const path = url.pathname;

  if (path !== "/api/checkout/create") return null;

  if (request.method !== "POST") {
    return json({ success: false, message: "Method not allowed." }, 405);
  }

  if (!validWriteOrigin(request)) {
    return json({ success: false, message: "Invalid request origin." }, 403);
  }

  if (env.FOGGY_PAYMENT_MODE !== "test") {
    return json({
      success: false,
      message: "Checkout is not available yet. FOGGY's payment provider is not connected."
    }, 503);
  }

  if (!request.headers.get("Content-Type")?.includes("application/json")) {
    return json({ success: false, message: "JSON request required." }, 415);
  }

  try {
    const user = await getCurrentUser(request, env);

    if (!user || user.role !== "customer") {
      return json({
        success: false,
        message: "Sign in with a customer account before purchasing."
      }, 401);
    }

    const body = await request.json();
    const musicId = typeof body.musicId === "string" ? body.musicId.trim() : "";

    if (!musicId || musicId.length > 100) {
      return json({ success: false, message: "A valid music release is required." }, 400);
    }

    const release = await env.DB.prepare(`
      SELECT
        m.id,
        m.artist_id,
        m.title,
        m.type,
        m.price_cents,
        m.status AS release_status,
        m.verification_status,
        a.status AS artist_status
      FROM music m
      INNER JOIN artists a ON a.id = m.artist_id
      WHERE m.id = ?
      LIMIT 1
    `).bind(musicId).first();

    if (
      !release ||
      release.release_status !== "published" ||
      release.verification_status !== "verified" ||
      release.artist_status !== "active"
    ) {
      return json({
        success: false,
        message: "This release is not currently available for purchase."
      }, 404);
    }

    const amountCents = Number(release.price_cents);

    if (!Number.isSafeInteger(amountCents) || amountCents < 1) {
      return json({ success: false, message: "This release has an invalid price." }, 400);
    }

    const owned = await env.DB.prepare(`
      SELECT id
      FROM library_items
      WHERE customer_id = ? AND music_id = ?
      LIMIT 1
    `).bind(user.id, musicId).first();

    if (owned) {
      return json({
        success: false,
        alreadyOwned: true,
        message: "You already own this release. Find it in your FOGGY library."
      }, 409);
    }

    const now = new Date();
    const nowIso = now.toISOString();
    const expiresAt = new Date(now.getTime() + 20 * 60 * 1000).toISOString();

    // Expire abandoned attempts and close their unpaid purchases.
    // This releases the one-pending-purchase-per-customer/music constraint.
    await env.DB.batch([
      env.DB.prepare(`
        UPDATE payment_attempts
        SET status = 'expired', updated_at = ?
        WHERE status IN ('initiated', 'checkout_pending')
          AND expires_at IS NOT NULL
          AND expires_at <= ?
      `).bind(nowIso, nowIso),

      env.DB.prepare(`
        UPDATE purchases
        SET payment_status = 'failed'
        WHERE payment_status = 'pending'
          AND EXISTS (
            SELECT 1
            FROM payment_attempts pa
            WHERE pa.purchase_id = purchases.id
              AND pa.status = 'expired'
              AND pa.expires_at IS NOT NULL
              AND pa.expires_at <= ?
          )
          AND NOT EXISTS (
            SELECT 1
            FROM payment_attempts active
            WHERE active.purchase_id = purchases.id
              AND active.status IN ('initiated', 'checkout_pending')
          )
      `).bind(nowIso)
    ]);

    const existing = await env.DB.prepare(`
      SELECT
        p.id AS purchase_id,
        p.amount_cents,
        p.platform_fee_cents,
        p.artist_amount_cents,
        pa.id AS attempt_id,
        pa.amount_cents AS attempt_amount_cents,
        pa.expires_at
      FROM purchases p
      INNER JOIN payment_attempts pa ON pa.purchase_id = p.id
      WHERE p.customer_id = ?
        AND p.music_id = ?
        AND p.payment_status = 'pending'
        AND pa.status IN ('initiated', 'checkout_pending')
      ORDER BY pa.created_at DESC
      LIMIT 1
    `).bind(user.id, musicId).first();

    if (existing && Number(existing.amount_cents) === amountCents &&
        Number(existing.attempt_amount_cents) === amountCents) {
      return json({
        success: true,
        mode: "test",
        reused: true,
        message: "Your existing checkout is still active. No payment has been collected.",
        purchase: {
          id: existing.purchase_id,
          title: release.title,
          type: release.type,
          amountCents,
          currency: "ZAR",
          platformFeeCents: Number(existing.platform_fee_cents),
          artistAmountCents: Number(existing.artist_amount_cents),
          paymentStatus: "pending"
        },
        paymentAttemptId: existing.attempt_id,
        expiresAt: existing.expires_at
      });
    }

    // If the price changed, close the old unpaid checkout before creating another.
    if (existing) {
      await env.DB.batch([
        env.DB.prepare(`
          UPDATE payment_attempts
          SET status = 'expired', updated_at = ?
          WHERE id = ?
            AND status IN ('initiated', 'checkout_pending')
        `).bind(nowIso, existing.attempt_id),

        env.DB.prepare(`
          UPDATE purchases
          SET payment_status = 'failed'
          WHERE id = ? AND payment_status = 'pending'
        `).bind(existing.purchase_id)
      ]);
    }

    const platformFeeCents = Math.round(amountCents * 0.14);
    const artistAmountCents = amountCents - platformFeeCents;

    if (artistAmountCents < 1) {
      return json({ success: false, message: "The release price is too low." }, 400);
    }

    const purchaseId = crypto.randomUUID();
    const attemptId = crypto.randomUUID();

    await env.DB.batch([
      env.DB.prepare(`
        INSERT INTO purchases (
          id,
          customer_id,
          music_id,
          amount_cents,
          platform_fee_cents,
          artist_amount_cents,
          payment_status,
          payment_provider
        )
        VALUES (?, ?, ?, ?, ?, ?, 'pending', 'test')
      `).bind(
        purchaseId,
        user.id,
        musicId,
        amountCents,
        platformFeeCents,
        artistAmountCents
      ),

      env.DB.prepare(`
        INSERT INTO payment_attempts (
          id,
          purchase_id,
          provider,
          status,
          amount_cents,
          currency,
          expires_at
        )
        VALUES (?, ?, 'test', 'initiated', ?, 'ZAR', ?)
      `).bind(attemptId, purchaseId, amountCents, expiresAt)
    ]);

    return json({
      success: true,
      mode: "test",
      reused: false,
      message: "Test checkout created. No payment has been collected.",
      purchase: {
        id: purchaseId,
        title: release.title,
        type: release.type,
        amountCents,
        currency: "ZAR",
        platformFeeCents,
        artistAmountCents,
        paymentStatus: "pending"
      },
      paymentAttemptId: attemptId,
      expiresAt
    }, 201);

  } catch (error) {
    console.error("FOGGY checkout creation:", error);

    return json({
      success: false,
      message: "Unable to create checkout. Please try again."
    }, 500);
  }
}

// Internal settlement helper.
// Call only after a trusted provider webhook or server-side verification.
export async function recordVerifiedPayment(env, {
  purchaseId,
  attemptId,
  provider,
  providerReference,
  amountCents
}) {
  if (
    !env?.DB ||
    typeof purchaseId !== "string" ||
    typeof attemptId !== "string" ||
    typeof provider !== "string" ||
    typeof providerReference !== "string" ||
    !providerReference.trim() ||
    !Number.isSafeInteger(amountCents) ||
    amountCents < 1
  ) {
    throw new Error("Invalid verified payment data.");
  }

  const now = new Date().toISOString();
const availableAt = await calculateArtistMaturityDate(env, now, 5);
  const result = await env.DB.batch([
    // Mark the purchase paid only when its matching attempt and amount agree.
    env.DB.prepare(`
      UPDATE purchases
      SET payment_status = 'paid',
          payment_provider = ?,
          payment_reference = ?,
          paid_at = ?
      WHERE id = ?
        AND payment_status = 'pending'
        AND amount_cents = ?
        AND EXISTS (
          SELECT 1
          FROM payment_attempts pa
          WHERE pa.id = ?
            AND pa.purchase_id = purchases.id
            AND pa.provider = ?
            AND pa.amount_cents = ?
            AND pa.currency = 'ZAR'
            AND pa.status IN ('initiated', 'checkout_pending')
        )
    `).bind(
      provider,
      providerReference,
      now,
      purchaseId,
      amountCents,
      attemptId,
      provider,
      amountCents
    ),

    env.DB.prepare(`
      UPDATE payment_attempts
      SET status = 'paid',
          provider_reference = ?,
          updated_at = ?
      WHERE id = ?
        AND purchase_id = ?
        AND provider = ?
        AND amount_cents = ?
        AND status IN ('initiated', 'checkout_pending')
        AND EXISTS (
          SELECT 1 FROM purchases p
          WHERE p.id = payment_attempts.purchase_id
            AND p.payment_status = 'paid'
            AND p.payment_reference = ?
        )
    `).bind(
      providerReference,
      now,
      attemptId,
      purchaseId,
      provider,
      amountCents,
      providerReference
    ),

    // Add the release to the customer's library exactly once.
    env.DB.prepare(`
      INSERT INTO library_items (
        id, customer_id, music_id, purchase_id
      )
      SELECT ?, p.customer_id, p.music_id, p.id
      FROM purchases p
      WHERE p.id = ?
        AND p.payment_status = 'paid'
        AND p.payment_reference = ?
      ON CONFLICT(customer_id, music_id) DO NOTHING
    `).bind(crypto.randomUUID(), purchaseId, providerReference),

        // Record the artist's 86% share exactly once.
    // Earnings mature after five South African working days.
    env.DB.prepare(`
      INSERT INTO financial_ledger (
        id, artist_id, purchase_id, entry_type,
        amount_cents, currency, reference_type,
        reference_id, description, available_at
      )
      SELECT ?, m.artist_id, p.id, 'sale_credit',
             p.artist_amount_cents, 'ZAR', 'purchase',
             p.id, 'Verified music sale', ?
      FROM purchases p
      INNER JOIN music m ON m.id = p.music_id
      WHERE p.id = ?
        AND p.payment_status = 'paid'
        AND p.payment_reference = ?
      ON CONFLICT(entry_type, reference_type, reference_id) DO NOTHING
    `).bind(
      crypto.randomUUID(),
      availableAt,
      purchaseId,
      providerReference
    ),

    // Record FOGGY's 14% commission exactly once.
    env.DB.prepare(`
      INSERT INTO platform_ledger (
        id, purchase_id, entry_type, amount_cents,
        currency, reference_type, reference_id, description
      )
      SELECT ?, p.id, 'commission_credit',
             p.platform_fee_cents, 'ZAR', 'purchase',
             p.id, 'FOGGY marketplace commission'
      FROM purchases p
      WHERE p.id = ?
        AND p.payment_status = 'paid'
        AND p.payment_reference = ?
      ON CONFLICT(entry_type, reference_type, reference_id) DO NOTHING
    `).bind(crypto.randomUUID(), purchaseId, providerReference)
  ]);

  const settled = await env.DB.prepare(`
    SELECT p.id, p.payment_status, p.amount_cents,
           p.artist_amount_cents, p.platform_fee_cents,
           pa.status AS attempt_status
    FROM purchases p
    INNER JOIN payment_attempts pa ON pa.purchase_id = p.id
    WHERE p.id = ?
      AND pa.id = ?
      AND p.payment_status = 'paid'
      AND p.payment_reference = ?
      AND pa.status = 'paid'
    LIMIT 1
  `).bind(purchaseId, attemptId, providerReference).first();

  if (!settled) {
    throw new Error("Payment was not settled: purchase or attempt verification failed.");
  }

  return {
    success: true,
    alreadySettled: Number(result?.[0]?.meta?.changes || 0) === 0,
    purchaseId: settled.id,
    amountCents: Number(settled.amount_cents),
    artistAmountCents: Number(settled.artist_amount_cents),
    platformFeeCents: Number(settled.platform_fee_cents)
  };
}
