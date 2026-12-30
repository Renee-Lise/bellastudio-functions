# bellastudio-functions
Fonctions Supabase (projet Ti-Panier, ref wgzsophhtwmmmcynzjdw) : ai-chat, admin-stats, verify-subscription.
Un push sur main redéploie les 3 fonctions (voir .github/workflows/deploy.yml). Les réglages JWT sont dans supabase/config.toml.
Secrets (jamais dans le dépôt) : ANTHROPIC_API_KEY, KOFI_VERIFICATION_TOKEN, SUPABASE_SERVICE_ROLE_KEY. Modèle IA : variable ANTHROPIC_MODEL (défaut claude-sonnet-5-5).
