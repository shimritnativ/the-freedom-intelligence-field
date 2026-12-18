// api/checkout/power-reset.js
//
// Creates a Stripe Checkout Session for The Power Reset and redirects the
// buyer straight to it. Share /buy/power-reset; it never expires, while a
// Checkout Session URL does (24h), which is why this has to be an endpoint
// and not a pasted link.
//
// WHY THIS EXISTS AT ALL (read before simplifying it back to a payment link):
//
//   Shimrit wants the VAT line visible on every checkout, including for
//   customers outside the EU. A Stripe Payment Link cannot do that. Payment
//   Links only support Stripe Tax, which calculates from the buyer's address
//   and correctly returns zero for a US buyer, because a German business owes
//   no EU VAT on a digital sale to a US consumer. The only mechanism that
//   shows a fixed VAT line regardless of location is a MANUAL tax rate passed
//   as line_items[0][tax_rates] on an API-created Checkout Session, and that
//   parameter does not exist on Payment Links. Hence this file.
//
//   Geo asked for this on 18 December 2026 after being shown that the 19%
//   charged to a non-EU buyer is not remittable to any tax authority. It is
//   worth Shimrit's Steuerberater confirming the treatment. If they say no,
//   delete this file, drop the /buy/power-reset rewrite, and go back to the
//   payment link, which is already configured correctly.
//
// WHY THE EU IS NOT ON THE FIXED RATE:
//
//   Manual tax rates and Stripe Tax are mutually exclusive on one session
//   (Stripe: items with "manually specified tax rates ... cannot be added to
//   automatic tax invoices"). Putting every country on the fixed German 19%
//   would therefore UNDER-collect in the EU: Portugal is 23%, the Netherlands
//   21%, France 20%. That shortfall is a real liability at filing time and
//   nobody asked for it, so the EU keeps Stripe Tax and its Union OSS
//   registration, and only non-EU buyers get the fixed rate.
//
//   The split is decided from the Vercel edge geo header, because the session
//   has to be created BEFORE the buyer types an address. It is therefore a
//   guess, and a good one, but a buyer on a US IP with a German billing
//   address lands on the fixed 19%, which happens to be the correct German
//   rate anyway. The reverse (EU IP, non-EU address) gets Stripe Tax, which
//   returns zero. Neither case over-charges an EU buyer.
//
// Required env var: STRIPE_SECRET_KEY (sk_live_...). Set it in the Vercel
// dashboard, never in the terminal. Without it this endpoint 500s rather than
// silently falling back, because a checkout that quietly charges the wrong
// tax is worse than one that visibly fails.
//
// The sale is still granted by api/webhooks/stripe.js on
// checkout.session.completed, exactly as it was for the payment link. Nothing
// about entitlement changes here. metadata.field_tier is set explicitly so a
// future second product cannot inherit this one's default by accident.

const PRICE_ID = process.env.STRIPE_POWER_RESET_PRICE || "price_1UnnWrCXi2xSEr3LAmGBWuHN";

// "VAT at 19%", exclusive, created by ThriveCart in Feb 2024 and still the
// only VAT rate on the account. Exclusive means it is added on top of the
// €7.56 price rather than carved out of it, giving €9.00.
const VAT_RATE_ID = process.env.STRIPE_VAT_RATE || "txr_1OoR2iCXi2xSEr3LoVP3URn2";

const SUCCESS_URL =
  process.env.STRIPE_SUCCESS_URL || "https://www.thefieldai.app/?purchase=success";
const CANCEL_URL =
  process.env.STRIPE_CANCEL_URL || "https://www.thefieldai.app/power-reset";

// The 27 EU member states. The UK is deliberately absent: it left the EU, it
// is not covered by Union OSS, and Shimrit has no UK registration, so a UK
// buyer takes the non-EU branch.
const EU_COUNTRIES = new Set([
  "AT", "BE", "BG", "HR", "CY", "CZ", "DK", "EE", "FI", "FR",
  "DE", "GR", "HU", "IE", "IT", "LV", "LT", "LU", "MT", "NL",
  "PL", "PT", "RO", "SK", "SI", "ES", "SE",
]);

export default async function handler(req, res) {
  const secret = process.env.STRIPE_SECRET_KEY;
  if (!secret) {
    console.error("[checkout/power-reset] STRIPE_SECRET_KEY is not set");
    return res.status(500).send("Checkout is temporarily unavailable.");
  }

  // Vercel resolves this at the edge on every request. Empty in local dev.
  const country = String(req.headers["x-vercel-ip-country"] || "").toUpperCase();
  const inEU = EU_COUNTRIES.has(country);

  const form = new URLSearchParams({
    mode: "payment",
    "line_items[0][price]": PRICE_ID,
    "line_items[0][quantity]": "1",
    success_url: SUCCESS_URL,
    cancel_url: CANCEL_URL,
    // Mirrors the payment link this replaces.
    allow_promotion_codes: "true",
    billing_address_collection: "required",
    "consent_collection[terms_of_service]": "required",
    customer_creation: "always",
    "metadata[field_tier]": "preview",
    "metadata[source]": "the-field-api-checkout",
    "metadata[tax_mode]": inEU ? "stripe_tax" : "fixed_vat_19",
  });

  if (inEU) {
    // Correct destination-country VAT via the Union OSS registration added
    // on 18 December 2026. Portugal 23%, NL 21%, FR 20%, DE 19%, and so on.
    form.set("automatic_tax[enabled]", "true");
    // Lets an EU business enter a VAT ID and get reverse-charged.
    form.set("tax_id_collection[enabled]", "true");
  } else {
    // The fixed line Shimrit asked for. Applies regardless of address.
    form.set("line_items[0][tax_rates][0]", VAT_RATE_ID);
  }

  try {
    const r = await fetch("https://api.stripe.com/v1/checkout/sessions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${secret}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: form.toString(),
    });

    const session = await r.json();

    if (!r.ok || !session.url) {
      // Surface the real Stripe message in the logs. The most likely failure
      // on first deploy is the fixed-rate branch arguing with the price's
      // tax_behavior; the message will say so plainly.
      console.error(
        "[checkout/power-reset] Stripe rejected the session",
        r.status,
        session?.error?.message || session
      );
      return res.status(502).send("Checkout is temporarily unavailable.");
    }

    // 303 so the browser issues a GET to Stripe regardless of how it got here.
    res.setHeader("Cache-Control", "no-store");
    return res.redirect(303, session.url);
  } catch (err) {
    console.error("[checkout/power-reset] failed to reach Stripe", err);
    return res.status(502).send("Checkout is temporarily unavailable.");
  }
}
