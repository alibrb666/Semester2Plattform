import { createClient } from '@supabase/supabase-js';

const supabaseUrl = import.meta.env.VITE_SUPABASE_URL;
const supabaseKey = import.meta.env.VITE_SUPABASE_ANON_KEY;

/**
 * Only the public anon key may ever be shipped to the browser. A service_role key
 * bypasses RLS; refuse to start with one (its JWT payload carries role=service_role,
 * new-style secret keys start with "sb_secret_").
 */
export function isPrivilegedKey(key) {
  const k = String(key || '');
  if (k.startsWith('sb_secret_')) return true;
  const parts = k.split('.');
  if (parts.length !== 3) return false;
  try {
    const json = JSON.parse(atob(parts[1].replace(/-/g, '+').replace(/_/g, '/')));
    return json?.role === 'service_role';
  } catch {
    return false;
  }
}

function unavailable() {
  const error = new Error('Supabase ist nicht konfiguriert.');
  const res = Promise.resolve({ data: null, error });
  const query = new Proxy({}, {
    get: (_, prop) => (prop === 'then' ? res.then.bind(res) : () => query)
  });
  return {
    from: () => query,
    storage: { from: () => ({ upload: () => res, createSignedUrl: () => res }) },
    auth: {
      getSession: async () => ({ data: { session: null }, error: null }),
      getUser: async () => ({ data: { user: null }, error }),
      onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }),
      signInWithPassword: () => res,
      signUp: () => res,
      signOut: async () => ({ error: null }),
      resetPasswordForEmail: () => res,
      updateUser: () => res
    }
  };
}

let supabase;
let configError = null;
if (!supabaseUrl || !supabaseKey) {
  configError = 'VITE_SUPABASE_URL / VITE_SUPABASE_ANON_KEY fehlen.';
} else if (isPrivilegedKey(supabaseKey)) {
  configError = 'Privilegierter Supabase-Key im Frontend erkannt – Start verweigert.';
}

if (configError) {
  console.error(`[Supabase] ${configError}`);
  supabase = unavailable();
} else {
  supabase = createClient(supabaseUrl, supabaseKey, {
    auth: {
      flowType: 'pkce',
      persistSession: true,
      autoRefreshToken: true,
      detectSessionInUrl: true
    }
  });
}

export { supabase };
export const isSupabaseFallback = !!configError;
export const supabaseConfigError = configError;
export const supabaseUrlForCsp = supabaseUrl || '';
