
import { getCurrentUser } from "./auth.js";
import { calculateArtistMaturityDate } from "./business-days.js";
import {
  initializePaystackTransaction,
  verifyPaystackTransaction
} from "./paystack.js";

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

function paymentRedirect(request, result) {
  const url = new URL("/", request.url);
  url.searchParams.set("payment", result);
  return Response.redirect(url.toString(), 303);
}


async function hmacSha512Hex(secret, message) {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-512" },
    false,
    ["sign"]
  );

  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    message
  );

  return Array.from(new Uint8Array(signature))
    .map(byte => byte.toString(16).padStart(2, "0"))
    .join("");
}

function constantTimeHexEqual(a, b) {
  if (
    typeof a !== "string" ||
    typeof b !== "string" ||
    !/^[0-9a-f]{128}$/i.test(a) ||
    !/^[0-9a-f]{128}$/i.test(b)
  ) return false;

  let difference = 0;

  for (let i = 0; i < 128; i++) {
    difference |=
      a.charCodeAt(i) ^ b.charCodeAt(i);
  }

  return difference === 0;
}

async function verifyPaystackWebhookSignature(request, rawBody, env) {
  const modernHeader = request.headers.get("Paystack-Signature");
  const webhookSecret = env.PAYSTACK_WEBHOOK_SECRET;

  // New Paystack signing-secret format.
  if (modernHeader && webhookSecret) {
    let timestamp = null;
    const signatures = [];

    for (const part of modernHeader.split(",")) {
      const separator = part.indexOf("=");
      if (separator < 0) continue;

      const key = part.slice(0, separator).trim();
      const value = part.slice(separator + 1).trim();

      if (key === "t") {
        if (timestamp !== null || !/^[0-9]+$/.test(value)) {
          return false;
        }
        timestamp = Number(value);
      }

      if (key === "v1") {
        const colon = value.indexOf(":");
        if (colon >= 0) {
          signatures.push(value.slice(colon + 1));
        }
      }
    }

    const now = Math.floor(Date.now() / 1000);

    if (
      timestamp === null ||
      Math.abs(now - timestamp) > 300 ||
      signatures.length === 0
    ) {
      return false;
    }

    const message = new Uint8Array(
      new TextEncoder().encode(`${timestamp}.`).length +
      rawBody.length
    );

    const prefix = new TextEncoder().encode(`${timestamp}.`);
    message.set(prefix);
    message.set(rawBody, prefix.length);

    const expected = await hmacSha512Hex(
      webhookSecret,
      message
    );

    return signatures.some(signature =>
      constantTimeHexEqual(expected, signature)
    );
  }

  // Legacy Paystack signature, signed using the API secret key.
  const legacyHeader = request.headers.get("x-paystack-signature");
  const apiSecret = env.PAYSTACK_SECRET_KEY;

  if (!legacyHeader || !apiSecret) return false;

  const expected = await hmacSha512Hex(apiSecret, rawBody);

  return constantTimeHexEqual(expected, legacyHeader);
}


async function createPaystackCheckout(env, request, user, purchase, attempt) {
  const reference = `foggy_${crypto.randomUUID().replace(/-/g, "")}`;
  const callbackUrl = new URL(
    "/api/checkout/paystack/callback",
    request.url
  ).toString();

  // Store the reference before sending the customer to Paystack.
  await env.DB.prepare(`
    UPDATE payment_attempts
    SET provider_reference = ?,
        updated_at = ?
    WHERE id = ?
      AND purchase_id = ?
      AND provider = 'paystack'
      AND status IN ('initiated', 'checkout_pending')
  `).bind(
    reference,
    new Date().toISOString(),
    attempt.id,
    purchase.id
  ).run();

  const checkout = await initializePaystackTransaction(env, {
    email: user.email,
    amountCents: Number(purchase.amount_cents),
    reference,
    callbackUrl,
    metadata: {
      platform: "FOGGY",
      purchase_id: purchase.id,
      payment_attempt_id: attempt.id,
      customer_id: user.id
    }
  });

  if (checkout.reference !== reference) {
    throw new Error("Paystack reference mismatch.");
  }

  await env.DB.prepare(`
    UPDATE payment_attempts
    SET status = 'checkout_pending',
        updated_at = ?
    WHERE id = ?
      AND purchase_id = ?
      AND provider = 'paystack'
      AND provider_reference = ?
      AND status = 'initiated'
  `).bind(
    new Date().toISOString(),
    attempt.id,
    purchase.id,
    reference
  ).run();

  return {
    authorizationUrl: checkout.authorizationUrl,
    reference: checkout.reference
  };
}

export async function handlePayments(request, env) {
  const url = new URL(request.url);
  const path = url.pathname;


  // --------------------------------------------------
  // PAYSTACK WEBHOOK
  // Server-to-server payment confirmation.
  // --------------------------------------------------

  if (path === "/api/webhooks/paystack") {
    if (request.method !== "POST") {
      return json({ success: false }, 405);
    }

    if (env.FOGGY_PAYMENT_MODE !== "test") {
      return json({ success: false }, 403);
    }

    try {
      // Read the original bytes before parsing JSON.
      const rawBody = new Uint8Array(
        await request.arrayBuffer()
      );

      if (rawBody.length === 0 || rawBody.length > 1024 * 1024) {
        return json({ success: false }, 400);
      }

      const validSignature =
        await verifyPaystackWebhookSignature(
          request,
          rawBody,
          env
        );

      if (!validSignature) {
        return json({ success: false, message: "Invalid signature." }, 401);
      }

      const event = JSON.parse(
        new TextDecoder().decode(rawBody)
      );

      // Acknowledge other legitimate event types without
      // treating them as successful purchases.
      if (event.event !== "charge.success") {
        return json({ success: true, received: true });
      }

      const data = event.data || {};
      const reference =
        typeof data.reference === "string"
          ? data.reference
          : "";

      const amount = Number(data.amount);
      const currency = data.currency;
      const status = data.status;

      if (
        status !== "success" ||
        !reference ||
        reference.length > 100 ||
        !Number.isSafeInteger(amount) ||
        amount < 1 ||
        currency !== "ZAR"
      ) {
        return json({ success: false, message: "Invalid payment data." }, 400);
      }

      const attempt = await env.DB.prepare(`
        SELECT
          pa.id AS attempt_id,
          pa.purchase_id,
          pa.provider,
          pa.status AS attempt_status,
          pa.provider_reference,
          pa.amount_cents AS attempt_amount,
          pa.currency,
          p.customer_id,
          p.payment_status,
          p.payment_reference,
          p.amount_cents
        FROM payment_attempts pa
        INNER JOIN purchases p ON p.id = pa.purchase_id
        WHERE pa.provider_reference = ?
        LIMIT 1
      `).bind(reference).first();

      if (!attempt || attempt.provider !== "paystack") {
        return json({ success: false, message: "Unknown payment reference." }, 404);
      }

      // Duplicate webhook delivery is safe.
      if (
        attempt.attempt_status === "paid" &&
        attempt.payment_status === "paid" &&
        attempt.payment_reference === reference
      ) {
        return json({ success: true, alreadySettled: true });
      }

      if (
        !["initiated", "checkout_pending"].includes(attempt.attempt_status) ||
        attempt.payment_status !== "pending" ||
        attempt.currency !== "ZAR" ||
        Number(attempt.attempt_amount) !== amount ||
        Number(attempt.amount_cents) !== amount
      ) {
        return json({ success: false, message: "Payment does not match the pending purchase." }, 409);
      }

      await recordVerifiedPayment(env, {
        purchaseId: attempt.purchase_id,
        attemptId: attempt.attempt_id,
        provider: "paystack",
        providerReference: reference,
        amountCents: amount
      });

      return json({ success: true, received: true });

    } catch (error) {
      console.error("FOGGY Paystack webhook:", error);

      // A server error allows Paystack to retry delivery.
      return json({ success: false, message: "Webhook processing failed." }, 500);
    }
  }


  // --------------------------------------------------
  // PAYSTACK CALLBACK
  // Paystack redirects the customer's browser here.
  // The server independently verifies the transaction.
  // --------------------------------------------------

  if (path === "/api/checkout/paystack/callback") {
    if (request.method !== "GET") {
      return json({ success: false, message: "Method not allowed." }, 405);
    }

    if (env.FOGGY_PAYMENT_MODE !== "test") {
      return paymentRedirect(request, "failed");
    }

    const user = await getCurrentUser(request, env);

    if (!user || user.role !== "customer") {
      return paymentRedirect(request, "failed");
    }

    const reference = url.searchParams.get("reference") || "";

    if (
      !reference ||
      reference.length > 100 ||
      !/^[a-zA-Z0-9._=-]+$/.test(reference)
    ) {
      return paymentRedirect(request, "failed");
    }

    try {
      const attempt = await env.DB.prepare(`
        SELECT
          pa.id AS attempt_id,
          pa.purchase_id,
          pa.provider,
          pa.status AS attempt_status,
          pa.provider_reference,
          pa.amount_cents AS attempt_amount,
          pa.currency,
          pa.expires_at,
          p.customer_id,
          p.payment_status,
          p.payment_reference,
          p.amount_cents
        FROM payment_attempts pa
        INNER JOIN purchases p ON p.id = pa.purchase_id
        WHERE pa.provider_reference = ?
          AND p.customer_id = ?
        LIMIT 1
      `).bind(reference, user.id).first();

      if (!attempt || attempt.provider !== "paystack") {
        return paymentRedirect(request, "failed");
      }

      // Safe handling of a repeated callback.
      if (
        attempt.attempt_status === "paid" &&
        attempt.payment_status === "paid" &&
        attempt.payment_reference === reference
      ) {
        return paymentRedirect(request, "success");
      }

      if (
        !["initiated", "checkout_pending"].includes(attempt.attempt_status) ||
        attempt.payment_status !== "pending" ||
        attempt.currency !== "ZAR" ||
        Number(attempt.attempt_amount) !== Number(attempt.amount_cents)
      ) {
        return paymentRedirect(request, "failed");
      }

      if (
        attempt.expires_at &&
        Date.parse(attempt.expires_at) <= Date.now()
      ) {
        await env.DB.prepare(`
          UPDATE payment_attempts
          SET status = 'expired', updated_at = ?
          WHERE id = ?
            AND status IN ('initiated', 'checkout_pending')
        `).bind(new Date().toISOString(), attempt.attempt_id).run();

        return paymentRedirect(request, "failed");
      }

      const verified = await verifyPaystackTransaction(env, reference);

      // Every important payment field is checked server-side.
      if (
        verified.status !== "success" ||
        verified.reference !== reference ||
        Number(verified.amountCents) !== Number(attempt.amount_cents) ||
        verified.currency !== "ZAR" ||
        (
          verified.customerEmail &&
          verified.customerEmail.toLowerCase() !== user.email.toLowerCase()
        )
      ) {
        return paymentRedirect(request, "failed");
      }

      await recordVerifiedPayment(env, {
        purchaseId: attempt.purchase_id,
        attemptId: attempt.attempt_id,
        provider: "paystack",
        providerReference: reference,
        amountCents: Number(attempt.amount_cents)
      });

      return paymentRedirect(request, "success");

    } catch (error) {
      console.error("FOGGY Paystack callback:", error);
      return paymentRedirect(request, "failed");
    }
  }

  // --------------------------------------------------
  // LEGACY SIMULATED TEST CONFIRMATION
  // This does not collect money. Retained for compatibility.
  // --------------------------------------------------

  if (path === "/api/checkout/test/confirm") {
    if (request.method !== "POST") {
      return json({ success: false, message: "Method not allowed." }, 405);
    }

    if (!validWriteOrigin(request)) {
      return json({ success: false, message: "Invalid request origin." }, 403);
    }

    if (env.FOGGY_PAYMENT_MODE !== "test") {
      return json({ success: false, message: "Test payments are disabled." }, 403);
    }

    if (!request.headers.get("Content-Type")?.includes("application/json")) {
      return json({ success: false, message: "JSON request required." }, 415);
    }

    const user = await getCurrentUser(request, env);

    if (!user || user.role !== "customer") {
      return json({ success: false, message: "Please sign in with a customer account." }, 401);
    }

    let body;

    try {
      body = await request.json();
    } catch {
      return json({ success: false, message: "Invalid request body." }, 400);
    }

    const attemptId = typeof body.paymentAttemptId === "string"
      ? body.paymentAttemptId.trim()
      : "";

    if (!attemptId || attemptId.length > 100) {
      return json({ success: false, message: "A valid payment attempt is required." }, 400);
    }

    const attempt = await env.DB.prepare(`
      SELECT
        pa.id AS attempt_id,
        pa.purchase_id,
        pa.provider,
        pa.status AS attempt_status,
        pa.provider_reference,
        pa.amount_cents AS attempt_amount,
        pa.currency,
        pa.expires_at,
        p.customer_id,
        p.payment_status,
        p.payment_reference,
        p.amount_cents,
        p.artist_amount_cents,
        p.platform_fee_cents
      FROM payment_attempts pa
      INNER JOIN purchases p ON p.id = pa.purchase_id
      WHERE pa.id = ?
        AND p.customer_id = ?
      LIMIT 1
    `).bind(attemptId, user.id).first();

    if (!attempt) {
      return json({ success: false, message: "Payment attempt not found." }, 404);
    }

    if (attempt.provider !== "test" || attempt.currency !== "ZAR") {
      return json({ success: false, message: "This is not a valid simulated test payment." }, 400);
    }

    if (
      attempt.attempt_status === "paid" &&
      attempt.payment_status === "paid" &&
      attempt.provider_reference &&
      attempt.payment_reference === attempt.provider_reference
    ) {
      return json({
        success: true,
        testMode: true,
        alreadySettled: true,
        message: "Simulated test purchase is already confirmed. No money was collected.",
        purchaseId: attempt.purchase_id,
        amountCents: Number(attempt.amount_cents),
        artistAmountCents: Number(attempt.artist_amount_cents),
        platformFeeCents: Number(attempt.platform_fee_cents)
      });
    }

    if (!["initiated", "checkout_pending"].includes(attempt.attempt_status)) {
      return json({ success: false, message: "This payment attempt is no longer active." }, 409);
    }

    if (
      attempt.payment_status !== "pending" ||
      Number(attempt.attempt_amount) !== Number(attempt.amount_cents)
    ) {
      return json({ success: false, message: "Payment details could not be verified." }, 409);
    }

    if (attempt.expires_at && Date.parse(attempt.expires_at) <= Date.now()) {
      await env.DB.prepare(`
        UPDATE payment_attempts
        SET status = 'expired', updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
          AND status IN ('initiated', 'checkout_pending')
      `).bind(attemptId).run();

      return json({ success: false, message: "This checkout has expired. Please start again." }, 409);
    }

    const providerReference = "foggy_test_" + crypto.randomUUID();

    const referenceUpdate = await env.DB.prepare(`
      UPDATE payment_attempts
      SET provider_reference = ?, updated_at = ?
      WHERE id = ?
        AND purchase_id = ?
        AND provider = 'test'
        AND status IN ('initiated', 'checkout_pending')
    `).bind(
      providerReference,
      new Date().toISOString(),
      attempt.attempt_id,
      attempt.purchase_id
    ).run();

    if (Number(referenceUpdate.meta?.changes || 0) !== 1) {
      return json({
        success: false,
        message: "Payment attempt could not be confirmed."
      }, 409);
    }


    const settlement = await recordVerifiedPayment(env, {
      purchaseId: attempt.purchase_id,
      attemptId: attempt.attempt_id,
      provider: "test",
      providerReference,
      amountCents: Number(attempt.amount_cents)
    });

    return json({
      ...settlement,
      testMode: true,
      message: "Simulated test purchase confirmed. No money was collected."
    });
  }

  // --------------------------------------------------
  // CREATE PAYSTACK CHECKOUT
  // --------------------------------------------------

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
      message: "Paystack checkout is not enabled. FOGGY is not accepting live payments."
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

    let purchase;
    let attempt;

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
        AND pa.provider = 'paystack'
        AND pa.status IN ('initiated', 'checkout_pending')
      ORDER BY pa.created_at DESC
      LIMIT 1
    `).bind(user.id, musicId).first();

    if (
      existing &&
      Number(existing.amount_cents) === amountCents &&
      Number(existing.attempt_amount_cents) === amountCents
    ) {
      purchase = {
        id: existing.purchase_id,
        amount_cents: Number(existing.amount_cents)
      };

      attempt = {
        id: existing.attempt_id
      };

    } else {
      // Close any old active checkout if the price has changed.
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
          VALUES (?, ?, ?, ?, ?, ?, 'pending', 'paystack')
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
          VALUES (?, ?, 'paystack', 'initiated', ?, 'ZAR', ?)
        `).bind(attemptId, purchaseId, amountCents, expiresAt)
      ]);

      purchase = {
        id: purchaseId,
        amount_cents: amountCents
      };

      attempt = {
        id: attemptId
      };
    }

    const checkout = await createPaystackCheckout(
      env,
      request,
      user,
      purchase,
      attempt
    );

    return json({
      success: true,
      mode: "test",
      provider: "paystack",
      reused: Boolean(existing),
      message: "Paystack test checkout is ready.",
      purchase: {
        id: purchase.id,
        title: release.title,
        type: release.type,
        amountCents,
        currency: "ZAR",
        paymentStatus: "pending"
      },
      paymentAttemptId: attempt.id,
      reference: checkout.reference,
      authorizationUrl: checkout.authorizationUrl
    }, existing ? 200 : 201);

  } catch (error) {
    console.error("FOGGY Paystack checkout creation:", error);

    return json({
      success: false,
      message: "Unable to start Paystack checkout. Please try again."
    }, 500);
  }
}

// --------------------------------------------------
// INTERNAL PAYMENT SETTLEMENT
// Call only after trusted server-side verification
// or a verified provider webhook.
// --------------------------------------------------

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
            AND pa.provider_reference = ?
        )
    `).bind(
      provider,
      providerReference,
      now,
      purchaseId,
      amountCents,
      attemptId,
      provider,
      amountCents,
      providerReference
    ),

    env.DB.prepare(`
      UPDATE payment_attempts
      SET status = 'paid',
          updated_at = ?
      WHERE id = ?
        AND purchase_id = ?
        AND provider = ?
        AND amount_cents = ?
        AND provider_reference = ?
        AND status IN ('initiated', 'checkout_pending')
        AND EXISTS (
          SELECT 1 FROM purchases p
          WHERE p.id = payment_attempts.purchase_id
            AND p.payment_status = 'paid'
            AND p.payment_reference = ?
        )
    `).bind(
      now,
      attemptId,
      purchaseId,
      provider,
      amountCents,
      providerReference,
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
