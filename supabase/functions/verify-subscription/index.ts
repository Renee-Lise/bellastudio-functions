// supabase/functions/verify-subscription/index.ts
// Handles Ko-fi webhooks + subscription status check
// Deploy: supabase functions deploy verify-subscription

import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });

  const url = new URL(req.url);

  // ── Ko-fi Webhook (POST /verify-subscription?action=kofi_webhook) ──
  if (url.searchParams.get("action") === "kofi_webhook") {
    return handleKofiWebhook(req);
  }

  // ── Get subscription status (authenticated) ──
  if (req.method === "GET") {
    return getSubscriptionStatus(req);
  }

  return new Response("Not found", { status: 404 });
});

// ── KO-FI WEBHOOK ──
// Configure this URL in Ko-fi: Dashboard → Settings → API → Webhook URL
// URL: https://wgzsophhtwmmmcynzjdw.supabase.co/functions/v1/verify-subscription?action=kofi_webhook
async function handleKofiWebhook(req: Request) {
  try {
    const body = await req.text();
    const params = new URLSearchParams(body);
    const dataStr = params.get("data");
    if (!dataStr) return new Response("No data", { status: 400 });

    const data = JSON.parse(dataStr);

    // Vérification du jeton Ko-fi : REFUS si le secret n'est pas configuré ou si le jeton est faux
    const expectedToken = Deno.env.get("KOFI_VERIFICATION_TOKEN");
    if (!expectedToken) {
      console.error("KOFI_VERIFICATION_TOKEN non configuré : webhook refusé");
      return new Response("Webhook not configured", { status: 503 });
    }
    if (!safeEqual(String(data.verification_token ?? ""), expectedToken)) {
      console.error("Invalid Ko-fi verification token");
      return new Response("Unauthorized", { status: 401 });
    }

    // Use service role for webhook (server-side only)
    const db = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
    );

    const { type, email, amount, currency, message, tier_name, is_subscription_payment, kofi_transaction_id } = data;

    // Find user by email (table profiles : fiable au-delà de 50 comptes, contrairement à listUsers())
    const cleanEmail = String(email ?? "").trim().toLowerCase();
    if (!cleanEmail) return new Response("OK - no email", { status: 200 });
    const { data: profile } = await db.from("profiles").select("id,email").eq("email", cleanEmail).maybeSingle();
    const user = profile ? { id: profile.id } : null;

    if (!user) {
      console.log("Ko-fi payment from unknown email");
      return new Response("OK - user not found", { status: 200 });
    }

    // Idempotence : un même événement reçu deux fois ne crée qu'une seule attribution
    if (kofi_transaction_id) {
      const { data: existing } = await db.from("subscriptions").select("metadata").eq("user_id", user.id).maybeSingle();
      if (existing?.metadata?.kofi_transaction_id === kofi_transaction_id) {
        return new Response("OK - duplicate ignored", { status: 200 });
      }
    }

    // Determine plan from tier name or amount
    let plan = "premium_monthly";
    if (tier_name?.toLowerCase().includes("annual") || tier_name?.toLowerCase().includes("annuel")) {
      plan = "premium_annual";
    }

    // Calculate period end
    const now = new Date();
    const periodEnd = new Date(now);
    if (plan === "premium_annual") {
      periodEnd.setFullYear(periodEnd.getFullYear() + 1);
    } else {
      periodEnd.setMonth(periodEnd.getMonth() + 1);
    }

    if (type === "Subscription" || is_subscription_payment) {
      await db.from("subscriptions").upsert({
        user_id: user.id,
        provider: "kofi",
        provider_customer_id: cleanEmail,
        provider_subscription_id: kofi_transaction_id || cleanEmail,
        status: "active",
        plan,
        current_period_start: now.toISOString(),
        current_period_end: periodEnd.toISOString(),
        metadata: { tier_name, amount, currency, kofi_transaction_id },
        updated_at: now.toISOString(),
      }, { onConflict: "user_id" });

      console.log(`Premium activated — plan: ${plan}`);
    } else if (type === "Cancellation" || type === "subscription_cancelled") {
      await db.from("subscriptions").update({
        status: "canceled",
        canceled_at: now.toISOString(),
        updated_at: now.toISOString(),
      }).eq("user_id", user.id);

      console.log("Premium canceled");
    }

    return new Response("OK", { status: 200 });

  } catch (err) {
    console.error("Ko-fi webhook error:", err);
    return new Response("Error", { status: 500 });
  }
}

// ── GET SUBSCRIPTION STATUS (authenticated user) ──
async function getSubscriptionStatus(req: Request) {
  try {
    const auth = req.headers.get("Authorization");
    if (!auth) return new Response(JSON.stringify({ error: "Non authentifié" }), { status: 401, headers: CORS });

    const db = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_ANON_KEY")!,
      { global: { headers: { Authorization: auth } } }
    );

    const { data: { user } } = await db.auth.getUser();
    if (!user) return new Response(JSON.stringify({ error: "Non authentifié" }), { status: 401, headers: CORS });

    const { data: sub } = await db
      .from("subscriptions")
      .select("*")
      .eq("user_id", user.id)
      .single();

    const isPremium = sub?.admin_granted ||
      (["premium_monthly","premium_annual"].includes(sub?.plan) &&
       sub?.status === "active" &&
       (!sub?.current_period_end || new Date(sub.current_period_end) > new Date()));

    return new Response(
      JSON.stringify({ subscription: sub, is_premium: isPremium }),
      { headers: { ...CORS, "Content-Type": "application/json" } }
    );

  } catch (err) {
    return new Response(JSON.stringify({ error: "Erreur interne" }), { status: 500, headers: CORS });
  }
}

// Comparaison à temps constant (évite de deviner le jeton par mesure du temps de réponse)
function safeEqual(a: string, b: string): boolean {
  const ea = new TextEncoder().encode(a), eb = new TextEncoder().encode(b);
  let diff = ea.length ^ eb.length;
  for (let i = 0; i < Math.max(ea.length, eb.length); i++) diff |= (ea[i] ?? 0) ^ (eb[i] ?? 0);
  return diff === 0;
}
