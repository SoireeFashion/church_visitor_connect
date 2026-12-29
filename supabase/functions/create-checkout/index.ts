import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

function getSupabaseSecretKey() {
  const raw = Deno.env.get("SUPABASE_SECRET_KEYS");

  if (!raw) {
    throw new Error("SUPABASE_SECRET_KEYS is not available.");
  }

  const parsed = JSON.parse(raw);

  const secretKey =
    parsed.secret ||
    parsed.secret_key ||
    parsed.service_role ||
    parsed.service_role_key ||
    Object.values(parsed).find(
      (value) =>
        typeof value === "string" &&
        value.startsWith("sb_secret_")
    );

  if (!secretKey || typeof secretKey !== "string") {
    throw new Error("Unable to locate Supabase secret key.");
  }

  return secretKey;
}

async function verifyStripeSignature(
  payload: string,
  signatureHeader: string,
  secret: string
) {
  const parts = signatureHeader.split(",");
  let timestamp = "";
  const signatures: string[] = [];

  for (const part of parts) {
    const [key, value] = part.split("=");

    if (key === "t") timestamp = value;
    if (key === "v1") signatures.push(value);
  }

  if (!timestamp || signatures.length === 0) {
    return false;
  }

  const signedPayload = `${timestamp}.${payload}`;

  const encoder = new TextEncoder();

  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    {
      name: "HMAC",
      hash: "SHA-256",
    },
    false,
    ["sign"]
  );

  const signatureBuffer = await crypto.subtle.sign(
    "HMAC",
    key,
    encoder.encode(signedPayload)
  );

  const expectedSignature = Array.from(
    new Uint8Array(signatureBuffer)
  )
    .map(byte => byte.toString(16).padStart(2, "0"))
    .join("");

  return signatures.includes(expectedSignature);
}

async function handleWebhook(req: Request) {
  if (req.method !== "POST") {
    return new Response("Method not allowed", {
      status: 405,
    });
  }

  try {
    const signature =
      req.headers.get("stripe-signature");

    if (!signature) {
      return new Response("Missing Stripe signature", {
        status: 400,
      });
    }

    const webhookSecret =
      Deno.env.get("STRIPE_WEBHOOK_SECRET");

    if (!webhookSecret) {
      throw new Error(
        "STRIPE_WEBHOOK_SECRET is not available."
      );
    }

    const body = await req.text();

    const validSignature =
      await verifyStripeSignature(
        body,
        signature,
        webhookSecret
      );

    if (!validSignature) {
      return new Response("Invalid Stripe signature", {
        status: 400,
      });
    }

    const event = JSON.parse(body);

    if (event.type === "checkout.session.completed") {
      const session = event.data.object;

      const signupRequestId =
        session.client_reference_id;

      if (!signupRequestId) {
        console.log(
          "Checkout session has no Visitor Connect signup request ID."
        );

        return new Response(
          JSON.stringify({ received: true }),
          {
            status: 200,
            headers: {
              "Content-Type": "application/json",
            },
          }
        );
      }

      // Only mark the signup paid when Stripe says
      // the payment was actually paid.
      if (session.payment_status === "paid") {
        const supabase = createClient(
          Deno.env.get("SUPABASE_URL")!,
          getSupabaseSecretKey()
        );

        const { error } = await supabase
          .from("church_signup_requests")
          .update({
            status: "paid",

            stripe_customer_id:
              typeof session.customer === "string"
                ? session.customer
                : session.customer?.id || null,

            stripe_subscription_id:
              typeof session.subscription === "string"
                ? session.subscription
                : session.subscription?.id || null,

            stripe_payment_status:
              session.payment_status,

            paid_at: new Date().toISOString(),
          })
          .eq("id", signupRequestId);

        if (error) {
          console.error(
            "Database update error:",
            error
          );

          throw error;
        }

        console.log(
          `Signup request ${signupRequestId} marked paid.`
        );
      } else {
        console.log(
          `Checkout completed but payment status is ${session.payment_status}.`
        );
      }
    }

    return new Response(
      JSON.stringify({ received: true }),
      {
        status: 200,
        headers: {
          "Content-Type": "application/json",
        },
      }
    );

  } catch (error) {
    console.error("Stripe webhook error:", error);

    return new Response(
      JSON.stringify({
        error: "Webhook processing failed.",
      }),
      {
        status: 400,
        headers: {
          "Content-Type": "application/json",
        },
      }
    );
  }
}

const site = "https://getvisitorconnect.com/";
const prices = {
  monthly: "price_1ULVsmQ5EN0tPtdNIYvEKbKU",
  annual: "price_1Urn6PQ5EN0tPtdNK67YCz5j",
};
const allowedOrigins = new Set(["https://getvisitorconnect.com", "https://www.getvisitorconnect.com", "https://soireefashion.github.io"]);

Deno.serve(async (req) => {
  if (req.headers.has("stripe-signature")) return handleWebhook(req);
  const origin = req.headers.get("origin") ?? "";
  const headers = {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Content-Type": "application/json",
    "Vary": "Origin",
  };
  const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers });
  if (!allowedOrigins.has(origin)) return new Response("Origin not allowed", { status: 403 });
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers });
  if (req.method !== "POST") return reply(405, { error: "Method not allowed." });

  let body;
  try {
    const raw = await req.text();
    if (raw.length > 8192) return reply(413, { error: "Signup form is too large." });
    body = JSON.parse(raw);
    if (!body || typeof body !== "object") return reply(400, { error: "Invalid signup form." });
  } catch {
    return reply(400, { error: "Invalid signup form." });
  }
  const plan = body.plan;
  if (plan !== "monthly" && plan !== "annual") return reply(400, { error: "Select a valid plan." });
  const field = (name: string) => typeof body[name] === "string" ? body[name].trim() : "";
  const signup = {
    church_name: field("churchName"),
    church_website: field("churchWebsite") || null,
    admin_first_name: field("adminFirstName"),
    admin_last_name: field("adminLastName"),
    admin_email: field("adminEmail"),
    admin_phone: field("adminPhone"),
  };
  if (!signup.church_name || !signup.admin_first_name || !signup.admin_last_name ||
      !signup.admin_phone || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(signup.admin_email) ||
      Object.values(signup).some(value => (value?.length ?? 0) > 512)) {
    return reply(400, { error: "Check the required church and administrator fields." });
  }

  try {
    const key = Deno.env.get("STRIPE_SECRET_KEY");
    if (!key?.startsWith("sk_live_") && !key?.startsWith("rk_live_")) throw new Error("Live Stripe key unavailable");
    const supabase = createClient(Deno.env.get("SUPABASE_URL")!, getSupabaseSecretKey());
    const { data, error } = await supabase.from("church_signup_requests").insert(signup).select("id").single();
    if (error || !data?.id) throw new Error("Could not save signup request");
    const fields = new URLSearchParams({
      mode: "subscription",
      "line_items[0][price]": prices[plan],
      "line_items[0][quantity]": "1",
      client_reference_id: data.id,
      customer_email: signup.admin_email,
      success_url: site + "?checkout=success",
      cancel_url: site + "?checkout=cancelled",
    });
    const stripeResponse = await fetch("https://api.stripe.com/v1/checkout/sessions", {
      method: "POST",
      headers: { Authorization: "Bearer " + key, "Content-Type": "application/x-www-form-urlencoded",
        "Idempotency-Key": "visitor-connect-" + data.id },
      body: fields,
    });
    if (!stripeResponse.ok) {
      const detail = await stripeResponse.json().catch(() => null);
      console.error("Stripe checkout rejected", stripeResponse.status, detail?.error?.code, detail?.error?.param);
      throw new Error("Could not start Stripe Checkout");
    }
    const session = await stripeResponse.json();
    if (typeof session.url !== "string" || new URL(session.url).origin !== "https://checkout.stripe.com") {
      throw new Error("Invalid Stripe Checkout URL");
    }
    return reply(200, { success: true, checkoutUrl: session.url });
  } catch (error) {
    console.error("Visitor Connect checkout:", error instanceof Error ? error.message : "Unknown error");
    return reply(502, { error: "Could not start secure checkout." });
  }
});
