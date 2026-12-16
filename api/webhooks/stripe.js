// api/webhooks/stripe.js
// Inbound Stripe webhook. Stripe is used for the USD Power Reset checkout
// (buy.stripe.com payment link); ThriveCart still handles the EUR funnel.
//
// Without this endpoint a Stripe payment takes the money and grants nothing:
// nothing else in this codebase listens to Stripe, and the Kajabi webhook
// that normally flips users.tier never fires for a Stripe sale. So unlike
// the ThriveCart webhook (which only records revenue and lets Kajabi do the
// granting), this one does BOTH: it records the purchase and grants the
// entitlement itself.
//
// Setup (one-time):
//   1. Stripe Dashboard -> Developers -> Webhooks -> Add endpoint:
//        https://www.thefieldai.app/api/webhooks/stripe
//      Select events: checkout.session.completed, charge.refunded.
//   2. Copy the signing secret (starts with whsec_) and set it in Vercel as
//      STRIPE_WEBHOOK_SECRET.
//   3. Optional env vars:
//        STRIPE_DEFAULT_TIER   'preview' (default) | 'full'
//        STRIPE_PRODUCT_NAME   label stored on the purchase row,
//                              default 'The Power Reset'
//   4. Send a test event from the Dashboard and check the Vercel logs.
//
// Which tier gets granted:
//   1. session.metadata.field_tier, if it is a valid tier. Set this on the
//      payment link when you sell a SECOND product through Stripe.
//   2. otherwise STRIPE_DEFAULT_TIER
//   3. otherwise 'preview'
//   Today Stripe only sells The Reset, so the default is correct. The day a
//   second product goes on Stripe without metadata, its buyers would silently
//   get preview access. Set the metadata then.
//
// Why event_type is 'order.success' and not something Stripe-shaped:
//   every revenue query in api/admin/* filters on event_type = 'order.success'
//   (and 'order.refund'). Reusing that vocabulary means Stripe sales appear in
//   the dashboards with zero changes elsewhere. The provider is recorded as
//   raw_payload.provider = 'stripe', so you can always separate them:
//     SELECT * FROM purchases WHERE raw_payload->>'provider' = 'stripe';
//
// KNOWN LIMITATION, read before trusting the revenue numbers:
//   purchases.amount_cents has always held EUR. Stripe sales in USD land in
//   the same column, so SUM(amount_cents) now mixes currencies. The currency
//   column records which is which, but no dashboard splits on it yet. Until
//   one does, read any total that includes Stripe rows as approximate.
//
// Idempotency: Stripe retries failed deliveries for up to 3 days and can
// deliver the same event more than once. Two guards:
//   - purchases has UNIQUE(thrivecart_id, event_type), so a repeat INSERT is
//     a no-op. (That column is the generic external-order-id column; Stripe
//     ids are stored there as-is and are unmistakable, they start with cs_.)
//   - grantEntitlement is ON CONFLICT DO UPDATE, safe to run repeatedly.

import crypto from "node:crypto";
import { sql } from "@vercel/postgres";
import { notifyAdmins } from "../../lib/adminNotify.js";
import { grantEntitlement, recordWebhookEvent } from "../../lib/db.js";

// Stripe signs the RAW request body. Vercel's JSON body parser rewrites the
// bytes (key order, whitespace), which breaks the HMAC. Turn it off and read
// the stream by hand.
export const config = {
  api: { bodyParser: false },
};

const VALID_TIERS = new Set(["preview", "full", "workshop"]);
const SIGNATURE_TOLERANCE_SEC = 300; // Stripe's own default

async function readRawBody(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks);
}

// Verify a Stripe-Signature header without pulling in the stripe SDK.
// Header shape: t=1492774577,v1=<hex>,v1=<hex>
// Signed payload is `${timestamp}.${rawBody}`, HMAC-SHA256 with whsec_...
// Stripe can send several v1 values during a secret rotation, so any match
// counts. Comparison is timing-safe.
function verifyStripeSignature(rawBody, header, secret) {
  if (!header || !secret) return { ok: false, reason: "missing_signature_or_secret" };

  let timestamp = null;
  const signatures = [];
  for (const part of String(header).split(",")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    const key = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (key === "t") timestamp = value;
    else if (key === "v1") signatures.push(value);
  }

  const t = Number(timestamp);
  if (!Number.isFinite(t) || signatures.length === 0) {
    return { ok: false, reason: "malformed_signature_header" };
  }

  // Replay guard. An attacker who captured a valid request cannot resend it
  // later, because the timestamp is inside the signed payload.
  const ageSec = Math.abs(Math.floor(Date.now() / 1000) - t);
  if (ageSec > SIGNATURE_TOLERANCE_SEC) {
    return { ok: false, reason: "timestamp_out_of_tolerance" };
  }

  const expected = crypto
    .createHmac("sha256", secret)
    .update(`${t}.`, "utf8")
    .update(rawBody)
    .digest("hex");
  const expectedBuf = Buffer.from(expected, "utf8");

  const matched = signatures.some((sig) => {
    const sigBuf = Buffer.from(sig, "utf8");
    if (sigBuf.length !== expectedBuf.length) return false;
    return crypto.timingSafeEqual(sigBuf, expectedBuf);
  });

  return matched ? { ok: true } : { ok: false, reason: "signature_mismatch" };
}

function resolveTier(metadata) {
  const fromMetadata = String(metadata?.field_tier || "").toLowerCase().trim();
  if (VALID_TIERS.has(fromMetadata)) return fromMetadata;
  const fromEnv = String(process.env.STRIPE_DEFAULT_TIER || "").toLowerCase().trim();
  if (VALID_TIERS.has(fromEnv)) return fromEnv;
  return "preview";
}

export default async function handler(req, res) {
  if (req.method === "OPTIONS") return res.status(200).end();
  // Stripe only ever POSTs. GET is here so you can eyeball the URL in a
  // browser and confirm the function deployed.
  if (req.method === "GET" || req.method === "HEAD") {
    return res.status(200).json({ ok: true, note: "endpoint_alive" });
  }
  if (req.method !== "POST") {
    return res.status(405).json({ error: "method_not_allowed" });
  }

  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!secret) {
    console.error("stripe_webhook_misconfigured", { note: "STRIPE_WEBHOOK_SECRET not set" });
    // 500 on purpose: Stripe retries, so the events are not lost while the
    // env var is being added.
    return res.status(500).json({ error: "webhook_secret_not_configured" });
  }

  let rawBody;
  try {
    rawBody = await readRawBody(req);
  } catch (err) {
    console.error("stripe_webhook_body_read_failed", { message: err?.message });
    return res.status(400).json({ error: "unreadable_body" });
  }

  const verdict = verifyStripeSignature(rawBody, req.headers["stripe-signature"], secret);
  if (!verdict.ok) {
    // 400, never 200. An unsigned or stale request is not something we want
    // Stripe to consider delivered.
    console.warn("stripe_webhook_signature_rejected", { reason: verdict.reason });
    return res.status(400).json({ error: "invalid_signature" });
  }

  let event;
  try {
    event = JSON.parse(rawBody.toString("utf8"));
  } catch {
    return res.status(400).json({ error: "invalid_json" });
  }

  const eventType = String(event?.type || "");
  const eventId = String(event?.id || "");
  const object = event?.data?.object || {};

  try {
    if (eventType === "checkout.session.completed") {
      await handleCheckoutCompleted(object, eventId);
    } else if (eventType === "charge.refunded") {
      await handleChargeRefunded(object, eventId);
    } else {
      // Anything we did not subscribe to, or do not act on yet. Acknowledge
      // so Stripe stops retrying, and leave a trace.
      console.log("stripe_webhook_ignored", { eventType, eventId });
    }
    return res.status(200).json({ ok: true, received: eventType });
  } catch (err) {
    console.error("stripe_webhook_error", { message: err?.message, eventType, eventId });
    // 500 so Stripe retries. Unlike ThriveCart (which retry-storms), Stripe
    // backs off sensibly, and a failed grant is worth retrying: the buyer has
    // paid and has no access until it succeeds.
    try {
      await recordWebhookEvent({
        source: "stripe",
        eventType,
        externalId: eventId,
        payload: event,
        signatureVerified: true,
        processingError: String(err?.message || "unknown").slice(0, 500),
      });
    } catch { /* audit row is best effort */ }
    return res.status(500).json({ error: "processing_failed" });
  }
}

// ============================================================================
// checkout.session.completed
// ============================================================================
async function handleCheckoutCompleted(session, eventId) {
  const sessionId = String(session?.id || "");
  // A session can complete without being paid, for example a bank debit that
  // is still processing. Granting access then would hand out the product
  // before the money clears.
  const paymentStatus = String(session?.payment_status || "");
  if (paymentStatus !== "paid") {
    console.log("stripe_checkout_not_paid_yet", { sessionId, paymentStatus });
    return;
  }

  const email = String(
    session?.customer_details?.email || session?.customer_email || ""
  ).toLowerCase().trim();

  if (!sessionId || !email) {
    console.warn("stripe_checkout_missing_fields", { sessionId, hasEmail: !!email });
    return;
  }

  const fullName = String(session?.customer_details?.name || "").trim();
  const metadata = session?.metadata || {};

  // amount_total includes tax. purchases.amount_cents holds NET by
  // convention (see the pricing table in CLAUDE.md), so take the tax back
  // out. total_details.amount_tax is 0 when Stripe Tax is off.
  const amountTotal = Number(session?.amount_total || 0);
  const amountTax = Number(session?.total_details?.amount_tax || 0);
  const amountCents = Math.max(0, amountTotal - amountTax);
  const currency = String(session?.currency || "usd").toUpperCase();

  const tier = resolveTier(metadata);
  const productName = String(
    metadata.product_name || process.env.STRIPE_PRODUCT_NAME || "The Power Reset"
  );

  // UTMs cannot ride along on a buy.stripe.com URL the way they do on a
  // ThriveCart checkout link, so they only exist here if they were set as
  // metadata on the payment link. Left NULL otherwise, which the admin
  // attribution hierarchy reads as "Organic / Direct". Do not invent a
  // utm_source of 'stripe': that is a payment processor, not a traffic
  // source, and it would corrupt the ads-vs-organic split.
  const utm = {
    source: metadata.utm_source || null,
    medium: metadata.utm_medium || null,
    campaign: metadata.utm_campaign || null,
    content: metadata.utm_content || null,
    term: metadata.utm_term || null,
  };

  // 1. Record the sale. Stored in the ThriveCart-shaped vocabulary so the
  //    existing revenue dashboards pick it up untouched.
  const payload = {
    provider: "stripe",
    stripe_event_id: eventId,
    stripe_session_id: sessionId,
    stripe_payment_intent: session?.payment_intent || null,
    stripe_mode: session?.mode || null,
    client_reference_id: session?.client_reference_id || null,
    // Proof of terms acceptance, for the EU withdrawal waiver. 'accepted'
    // when the buyer ticked the consent box at checkout.
    terms_of_service: session?.consent?.terms_of_service || null,
    amount_total: amountTotal,
    amount_tax: amountTax,
    customer_details: session?.customer_details || null,
    metadata,
  };

  await sql`
    INSERT INTO purchases (
      thrivecart_id, event_type, email,
      product_id, product_name,
      amount_cents, currency, coupon_code,
      raw_payload
    ) VALUES (
      ${sessionId}, 'order.success', ${email},
      ${null}, ${productName},
      ${amountCents}, ${currency}, ${null},
      ${JSON.stringify(payload)}::jsonb
    )
    ON CONFLICT (thrivecart_id, event_type) DO NOTHING
  `;

  // Clear any auto-reconcile placeholder for this buyer, same as the
  // ThriveCart webhook does, so revenue is not counted twice.
  if (amountCents > 0) {
    await sql`
      DELETE FROM purchases
      WHERE LOWER(email) = ${email}
        AND (raw_payload->>'auto_created')::boolean = true
        AND created_at > NOW() - INTERVAL '7 days'
    `;
  }

  // 2. Grant access. This is the step that does not exist anywhere else in
  //    the Stripe path. It sets users.tier and kajabi_entitled = true, which
  //    is what both the email-code login and the app itself check.
  const user = await grantEntitlement({
    email,
    tier,
    subscriptionPlan: null, // Stripe sells the one-off Reset today
    utm,
  });

  // 3. Fill in a display name if we have a real one and the row does not.
  //    Same guard as the ThriveCart webhook: only overwrite an empty name or
  //    an email-prefix placeholder, never a name the member chose.
  if (fullName && fullName.includes(" ")) {
    const localPart = email.split("@")[0].toLowerCase().replace(/[^a-z0-9]/g, "");
    await sql`
      UPDATE users
      SET display_name = ${fullName}, updated_at = NOW()
      WHERE email = ${email}
        AND (
          display_name IS NULL
          OR display_name = ''
          OR (
            POSITION(' ' IN display_name) = 0
            AND LOWER(REGEXP_REPLACE(display_name, '[^a-zA-Z0-9]', '', 'g')) = ${localPart}
          )
        )
    `;
  }

  await recordWebhookEvent({
    source: "stripe",
    eventType: "checkout.session.completed",
    externalId: eventId,
    payload,
    signatureVerified: true,
    userId: user?.id || null,
  });

  console.log("stripe_grant_ok", { email, tier, sessionId, amountCents, currency });

  if (amountCents > 0) {
    notifyAdmins({
      title: "💰 New sale (Stripe)",
      body: `${currency} ${(amountCents / 100).toFixed(2)} from ${fullName || email.split("@")[0]}, ${productName}`,
      url: "/admin",
      tag: `stripe-sale-${Date.now()}`,
      notificationKey: `stripe-sale-${sessionId}`,
    }).catch((e) => console.warn("stripe_sale_notify_failed", e?.message));
  }
}

// ============================================================================
// charge.refunded
// ============================================================================
// Recorded so revenue stays honest. Deliberately does NOT revoke access: the
// ThriveCart side does not either, and a refunded Reset buyer losing their
// conversation mid-process is worse than them keeping access they no longer
// paid for. Revoke by hand in Neon if you ever need to.
async function handleChargeRefunded(charge, eventId) {
  const chargeId = String(charge?.id || "");
  const email = String(
    charge?.billing_details?.email || charge?.receipt_email || ""
  ).toLowerCase().trim();

  if (!chargeId || !email) {
    console.warn("stripe_refund_missing_fields", { chargeId, hasEmail: !!email });
    return;
  }

  const refundedCents = Number(charge?.amount_refunded || 0);
  const currency = String(charge?.currency || "usd").toUpperCase();

  await sql`
    INSERT INTO purchases (
      thrivecart_id, event_type, email,
      product_id, product_name,
      amount_cents, currency, coupon_code,
      raw_payload
    ) VALUES (
      ${chargeId}, 'order.refund', ${email},
      ${null}, ${String(process.env.STRIPE_PRODUCT_NAME || "The Power Reset")},
      ${-Math.abs(refundedCents)}, ${currency}, ${null},
      ${JSON.stringify({
        provider: "stripe",
        stripe_event_id: eventId,
        stripe_charge_id: chargeId,
        stripe_payment_intent: charge?.payment_intent || null,
        amount_refunded: refundedCents,
      })}::jsonb
    )
    ON CONFLICT (thrivecart_id, event_type) DO NOTHING
  `;

  await recordWebhookEvent({
    source: "stripe",
    eventType: "charge.refunded",
    externalId: eventId,
    payload: { chargeId, email, refundedCents, currency },
    signatureVerified: true,
  });

  console.log("stripe_refund_recorded", { email, chargeId, refundedCents, currency });

  notifyAdmins({
    title: "↩️ Refund (Stripe)",
    body: `${currency} ${(refundedCents / 100).toFixed(2)} refunded to ${email}`,
    url: "/admin",
    tag: `stripe-refund-${Date.now()}`,
    notificationKey: `stripe-refund-${chargeId}`,
  }).catch((e) => console.warn("stripe_refund_notify_failed", e?.message));
}
