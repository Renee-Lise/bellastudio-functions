// supabase/functions/ai-chat/index.ts
// Handles: chat, receipt analysis, recipe generation from pantry
// Deploy: supabase functions deploy ai-chat

import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });

  try {
    // ── Auth ──
    const auth = req.headers.get("Authorization");
    if (!auth) return json({ error: "Non authentifié" }, 401);

    const db = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_ANON_KEY")!,
      { global: { headers: { Authorization: auth } } }
    );

    const { data: { user } } = await db.auth.getUser();
    if (!user) return json({ error: "Non authentifié" }, 401);

    // ── Check premium for advanced features ──
    const { data: sub } = await db
      .from("subscriptions")
      .select("plan, status, admin_granted, current_period_end")
      .eq("user_id", user.id)
      .single();

    const isPremium = sub?.admin_granted ||
      (["premium_monthly","premium_annual"].includes(sub?.plan) &&
       sub?.status === "active" &&
       (!sub?.current_period_end || new Date(sub.current_period_end) > new Date()));

    const body = await req.json().catch(() => ({}));
    const { action, context } = body;
    const messages = cleanMessages(body.messages);

    // ── Route to correct handler ──
    if (action === "generate_recipes") {
      return await generateRecipes(db, user.id, context, isPremium);
    }

    if (action === "meal_plan_to_list") {
      return await mealPlanToList(db, user.id, body.meal_plan_id);
    }

    // Default: chat
    if (!messages.length) return json({ error: "Message vide" }, 400);
    return await chat(db, user.id, messages, isPremium);

  } catch (err) {
    console.error(err);
    return json({ error: "Erreur interne" }, 500);
  }
});

// Nettoyage des messages reçus du navigateur : rôles autorisés, taille et nombre limités
function cleanMessages(raw: any): { role: string; content: string }[] {
  if (!Array.isArray(raw)) return [];
  const out = raw
    .filter((m: any) => m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string" && m.content.trim())
    .slice(-20)
    .map((m: any) => ({ role: m.role, content: m.content.slice(0, 4000) }));
  while (out.length && out[0].role !== "user") out.shift();   // l'API exige de commencer par un message "user"
  return out;
}

// ── CHAT ──
async function chat(db: any, userId: string, messages: any[], isPremium: boolean) {
  const [{ data: lists }, { data: pantry }, { data: prefs }] = await Promise.all([
    db.from("shopping_lists").select("title,status").eq("user_id", userId).eq("status","active").limit(5),
    db.from("pantry_items").select("name,quantity,unit").eq("user_id", userId).gt("quantity", 0).limit(20),
    db.from("user_preferences").select("currency,preferred_store,language").eq("user_id", userId).single(),
  ]);

  const ctx = [
    `Listes actives : ${(lists||[]).map((l:any) => l.title).join(", ") || "aucune"}`,
    `Garde-manger : ${(pantry||[]).map((p:any) => p.name).slice(0,15).join(", ") || "vide"}`,
    prefs?.preferred_store ? `Magasin préféré : ${prefs.preferred_store}` : "",
    `Plan : ${isPremium ? "Premium" : "Gratuit"}`,
  ].filter(Boolean).join("\n");

  const text = await callAnthropic(
    `Tu es Bellaïa, l'assistante intelligente de Bella'Studio Marché. 
Tu aides à gérer courses, recettes, placard et budget.
Tu parles français, anglais et créole antillais. Tu réponds toujours dans la langue de l'utilisateur.
Tu es chaleureuse, précise et élégante.
Contexte : ${ctx}`,
    messages
  );

  return json({ text });
}

// ── GENERATE RECIPES FROM PANTRY ──
async function generateRecipes(db: any, userId: string, context: string, isPremium: boolean) {
  context = typeof context === "string" ? context : "";
  const [{ data: pantry }, { data: bought }] = await Promise.all([
    db.from("pantry_items").select("name,quantity,unit,expiration_date,location_id").eq("user_id", userId).gt("quantity", 0),
    db.from("shopping_items").select("name,category").eq("user_id", userId).eq("checked", true).order("updated_at",{ascending:false}).limit(30),
  ]);

  const maxRecipes = isPremium ? 5 : 3;
  const pantryList = (pantry||[]).map((i:any) =>
    `- ${i.name}: ${i.quantity}${i.unit ? " "+i.unit : ""}${i.expiration_date ? " (péremption: "+i.expiration_date+")" : ""}`
  ).join("\n") || "Garde-manger vide";

  const boughtList = [...new Set((bought||[]).map((i:any) => i.name))].slice(0,15).join(", ") || "aucun";

  const prompt = `Tu es Bellaïa, cheffe cuisinière de Bella'Studio.
Garde-manger :
${pantryList}

Récemment acheté : ${boughtList}
${context ? "\nPrécision : " + String(context).slice(0, 500) : ""}

Génère exactement ${maxRecipes} recettes. Réponds UNIQUEMENT en JSON valide :
{
  "recipes": [
    {
      "title": "...",
      "type": "repas|dessert|cocktail|mocktail",
      "description": "...",
      "prep_time": "15 min",
      "cook_time": "30 min",
      "difficulty": "Facile|Moyen|Difficile",
      "servings": 4,
      "estimated_cost": 8.50,
      "available_ingredients": [{"name":"...","qty":"...","available":true}],
      "missing_ingredients": [{"name":"...","qty":"...","estimated_price":1.50}],
      "instructions": ["Étape 1...", "Étape 2..."],
      "tags": ["antillais","rapide"]
    }
  ]
}`;

  const text = await callAnthropic("Réponds uniquement en JSON valide.", [
    { role: "user", content: prompt }
  ]);

  let parsed: any;
  try { parsed = JSON.parse(text); }
  catch { const m = text.match(/\{[\s\S]*\}/); parsed = m ? JSON.parse(m[0]) : { recipes: [] }; }

  return json({ ...parsed, is_premium: isPremium });
}

// ── MEAL PLAN → SHOPPING LIST ──
async function mealPlanToList(db: any, userId: string, mealPlanId: string) {
  // Load meal plan entries with recipes
  const { data: entries } = await db
    .from("meal_plan_entries")
    .select("*, recipes(title, ingredients, servings)")
    .eq("meal_plan_id", mealPlanId)
    .eq("user_id", userId);

  if (!entries?.length) return json({ error: "Aucune entrée dans ce menu" }, 400);

  // Aggregate ingredients
  const ingredientsMap: Record<string, any> = {};
  for (const entry of entries) {
    if (!entry.recipes?.ingredients) continue;
    const ratio = (entry.servings || 4) / (entry.recipes.servings || 4);
    for (const ingr of entry.recipes.ingredients) {
      const key = ingr.name.toLowerCase();
      if (!ingredientsMap[key]) {
        ingredientsMap[key] = { name: ingr.name, qty: 0, unit: ingr.unit || "" };
      }
      const num = parseFloat(ingr.qty) || 1;
      ingredientsMap[key].qty += num * ratio;
    }
  }

  const { data: plan } = await db.from("meal_plans").select("title,start_date,end_date").eq("id", mealPlanId).single();

  // Create shopping list
  const { data: newList } = await db
    .from("shopping_lists")
    .insert({
      user_id: userId,
      title: `🍽 ${plan?.title || "Menu"} — Courses`,
      status: "active",
      notes: `Généré automatiquement depuis le menu du ${plan?.start_date} au ${plan?.end_date}`,
    })
    .select()
    .single();

  if (!newList) return json({ error: "Erreur création liste" }, 500);

  // Insert items
  const items = Object.values(ingredientsMap).map((ingr: any) => ({
    list_id: newList.id,
    user_id: userId,
    name: ingr.name,
    quantity: Math.ceil(ingr.qty * 10) / 10,
    unit: ingr.unit || null,
    checked: false,
  }));

  await db.from("shopping_items").insert(items);

  return json({ list_id: newList.id, items_count: items.length, list_title: newList.title });
}

// ── HELPERS ──
async function callAnthropic(system: string, messages: any[]): Promise<string> {
  const key = Deno.env.get("ANTHROPIC_API_KEY");
  if (!key) throw new Error("Clé Anthropic manquante");

  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01" },
    body: JSON.stringify({ model: Deno.env.get("ANTHROPIC_MODEL") || "claude-sonnet-5-5", max_tokens: 1500, system, messages }),
  });

  if (!res.ok) throw new Error(`Anthropic ${res.status}`);
  const data = await res.json();
  return data.content?.[0]?.text || "";
}

function json(data: any, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...CORS, "Content-Type": "application/json" },
  });
}
