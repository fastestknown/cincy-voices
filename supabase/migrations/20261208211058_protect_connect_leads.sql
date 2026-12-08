-- Connect form leads (personal data). Only the site's server saves them, with
-- the service role, which bypasses row security (lib/leads.ts). Row security on
-- with no policies, and no rights for the public API roles or the API login
-- role, keeps the public key away from the table entirely. The service role
-- keeps its existing rights. Apply through the Supabase MCP with the owner's
-- yes, never with db push.
alter table public.cincy_voices_leads enable row level security;
revoke all on public.cincy_voices_leads from public, anon, authenticated, authenticator;
