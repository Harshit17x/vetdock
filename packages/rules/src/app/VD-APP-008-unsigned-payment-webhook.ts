import type { Finding, Rule } from "@vetdock/core";
import { createFinding } from "../utils/findings.js";
import { isTestOrFixturePath } from "../utils/paths.js";

/*
 * A Stripe webhook that trusts the request body without checking the
 * `Stripe-Signature` header lets anyone POST a fake `checkout.session.completed`
 * and unlock paid features for free. The rule fires only when a file both
 * handles Stripe event types and parses the raw request body, and contains no
 * signature verification of any kind.
 */

const STRIPE_EVENT_RE =
  /["'`](?:checkout\.session\.(?:completed|async_payment_succeeded)|payment_intent\.succeeded|invoice\.(?:paid|payment_succeeded)|customer\.subscription\.(?:created|updated|deleted)|charge\.succeeded)["'`]/;

const BODY_PARSE_RE =
  /\b(?:await\s+(?:req|request)\.json\(\)|(?:req|request)\.body\b|await\s+request\.(?:json|body)\(\)|request\.get_json\(|request\.json\b|json\.loads\(\s*(?:await\s+)?request\.)/;

const SIGNATURE_RE =
  /constructEvent(?:Async)?\s*\(|construct_event\s*\(|stripe-signature|Stripe-Signature|HTTP_STRIPE_SIGNATURE|stripe_signature|webhooks\.(?:verify|signature)|verifyHeader|verify_header|WebhookSignature|createHmac|hmac\.(?:new|compare_digest)|timingSafeEqual/i;

export const vdApp008UnsignedPaymentWebhook: Rule = {
  id: "VD-APP-008",
  title: "Payment webhook trusts the request without verifying the Stripe signature",
  severity: "critical",
  category: "web-security",
  modes: ["app"],
  fileTags: ["js-ts", "python"],
  run(ctx): readonly Finding[] {
    const findings: Finding[] = [];
    for (const file of ctx.files) {
      if (!(file.tags.has("js-ts") || file.tags.has("python")) || isTestOrFixturePath(file.path)) continue;
      if (!STRIPE_EVENT_RE.test(file.content) || !BODY_PARSE_RE.test(file.content)) continue;
      // A comment that mentions the signature header is not a check of it.
      const code = file.lines.filter((l) => !/^\s*(?:\/\/|#|\*|\/\*)/.test(l)).join("\n");
      if (SIGNATURE_RE.test(code)) continue;
      const idx = file.lines.findIndex((l) => STRIPE_EVENT_RE.test(l));
      const line = idx === -1 ? 1 : idx + 1;
      findings.push(
        createFinding(vdApp008UnsignedPaymentWebhook, {
          file: file.path,
          line,
          snippet: (file.lines[line - 1] ?? "").trim(),
          why: "This handler acts on Stripe payment events read straight from the request body. Without checking the Stripe-Signature header, anyone can send a fake \"payment succeeded\" event and get paid features for free.",
          remediation:
            "Read the raw body and verify it first: `stripe.webhooks.constructEvent(rawBody, req.headers['stripe-signature'], process.env.STRIPE_WEBHOOK_SECRET)` (Python: `stripe.Webhook.construct_event(...)`), and reject the request if it throws.",
        }),
      );
    }
    return findings;
  },
};
