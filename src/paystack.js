
/* =========================================
   FOGGY — PAYSTACK PAYMENT MODULE
   Server-side transaction initialization
   and verification
   ========================================= */

const PAYSTACK_API = "https://api.paystack.co";

function getPaystackSecret(env) {
  const secret = env.PAYSTACK_SECRET_KEY;

  if (
    typeof secret !== "string" ||
    !secret.trim()
  ) {
    throw new Error("Paystack secret key is not configured.");
  }

  const mode = env.FOGGY_PAYMENT_MODE;

  if (mode === "test" && !secret.startsWith("sk_test_")) {
    throw new Error("Test mode requires a Paystack test secret key.");
  }

  if (mode === "live" && !secret.startsWith("sk_live_")) {
    throw new Error("Live mode requires a Paystack live secret key.");
  }

  if (mode !== "test" && mode !== "live") {
    throw new Error("Invalid FOGGY payment mode.");
  }

  return secret.trim();
}

async function paystackRequest(env, endpoint, options = {}) {
  const secret = getPaystackSecret(env);

  const response = await fetch(
    `${PAYSTACK_API}${endpoint}`,
    {
      ...options,
      headers: {
        Authorization: `Bearer ${secret}`,
        "Content-Type": "application/json",
        Accept: "application/json",
        ...options.headers
      }
    }
  );

  let result;

  try {
    result = await response.json();
  } catch {
    throw new Error("Invalid response received from Paystack.");
  }

  if (!response.ok || result?.status !== true) {
    console.error("FOGGY Paystack API error:", {
      status: response.status,
      message: result?.message || "Transaction request failed."
    });

    throw new Error(
      result?.message || "Paystack transaction request failed."
    );
  }

  return result.data;
}

/**
 * Initialize a Paystack transaction.
 *
 * Amount must be supplied in ZAR cents.
 * The amount must always come from FOGGY's database.
 */
export async function initializePaystackTransaction(
  env,
  {
    email,
    amountCents,
    reference,
    callbackUrl,
    metadata
  }
) {
  if (
    typeof email !== "string" ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
  ) {
    throw new Error("A valid customer email is required.");
  }

  if (
    !Number.isSafeInteger(amountCents) ||
    amountCents < 1
  ) {
    throw new Error("Invalid transaction amount.");
  }

  if (
    typeof reference !== "string" ||
    !/^[a-zA-Z0-9._=-]{1,100}$/.test(reference)
  ) {
    throw new Error("Invalid transaction reference.");
  }

  if (typeof callbackUrl !== "string") {
    throw new Error("A valid callback URL is required.");
  }

  const callback = new URL(callbackUrl);

  if (
    callback.protocol !== "https:" &&
    callback.hostname !== "localhost"
  ) {
    throw new Error("Paystack callback must use HTTPS.");
  }

  const data = await paystackRequest(
    env,
    "/transaction/initialize",
    {
      method: "POST",
      body: JSON.stringify({
        email,
        amount: amountCents,
        currency: "ZAR",
        reference,
        callback_url: callback.toString(),
        metadata: metadata || {}
      })
    }
  );

  if (
    typeof data?.authorization_url !== "string" ||
    typeof data?.reference !== "string" ||
    data.reference !== reference
  ) {
    throw new Error("Paystack returned an invalid checkout response.");
  }

  const authorizationUrl = new URL(data.authorization_url);

  if (
    authorizationUrl.protocol !== "https:" ||
    authorizationUrl.hostname !== "checkout.paystack.com"
  ) {
    throw new Error("Unexpected Paystack checkout URL.");
  }

  return {
    authorizationUrl: authorizationUrl.toString(),
    accessCode: data.access_code,
    reference: data.reference
  };
}

/**
 * Verify a Paystack transaction.
 *
 * Never trust the browser's payment-success response.
 * Verification must happen on the server.
 */
export async function verifyPaystackTransaction(
  env,
  reference
) {
  if (
    typeof reference !== "string" ||
    !/^[a-zA-Z0-9._=-]{1,100}$/.test(reference)
  ) {
    throw new Error("Invalid Paystack reference.");
  }

  const data = await paystackRequest(
    env,
    `/transaction/verify/${encodeURIComponent(reference)}`,
    {
      method: "GET"
    }
  );

  return {
    status: data.status,
    reference: data.reference,
    amountCents: Number(data.amount),
    currency: data.currency,
    paidAt: data.paid_at || null,
    channel: data.channel || null,
    customerEmail: data.customer?.email || null
  };
}
