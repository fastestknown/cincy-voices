import 'server-only';
import { createClient } from '@supabase/supabase-js';

export interface Lead {
  name: string;
  email: string;
  type: string;
  message: string | null;
}

// Connect form leads are personal data. Only this server code writes them, with
// the service role. The public key holds no rights on the table, which has row
// security on and no policies (supabase/migrations/*_protect_connect_leads.sql).
// Answers false instead of throwing, so the route can report the failure.
export async function saveLead(lead: Lead): Promise<boolean> {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) {
    console.error('connect: lead not saved, server credentials not configured');
    return false;
  }
  try {
    const db = createClient(url, key, {
      auth: { persistSession: false, autoRefreshToken: false },
      global: { fetch: (input, init) => fetch(input, { ...init, cache: 'no-store' }) },
    });
    const { error } = await db.from('cincy_voices_leads').insert(lead);
    if (!error) return true;
    // The code only: error details can echo the submitted row.
    console.error('connect: lead not saved', error.code || 'unknown');
  } catch {
    console.error('connect: lead not saved, request failed');
  }
  return false;
}
