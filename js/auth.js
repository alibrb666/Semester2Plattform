/**
 * Authentication – Supabase Auth with e-mail + password only (ADR 0001).
 *
 * The Supabase user id (auth.uid()) is the ONLY identity used by the app: local
 * storage keys, sync, RLS and storage paths all use it. There is no PIN, no
 * username-derived id and no anonymous sign-in any more. Legacy local data is
 * never adopted automatically (see js/legacyData.js).
 */
import { supabase, isSupabaseFallback, supabaseConfigError } from './supabase.js';

export const MIN_PASSWORD_LENGTH = 10;

// Keys of the removed username/PIN login. They are deleted on every successful
// login so that no client-side identity can be injected any more. Application
// data (learn.v1:<id>) is NOT touched.
const LEGACY_AUTH_KEYS = ['learn.user_id', 'learn.auth_mode', 'learn.username', 'learn.profiles', 'learn.blocked_profile_ids'];

export function validateEmail(email) {
  const v = String(email || '').trim();
  return v.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);
}

/** Returns an i18n key describing the problem, or null if the password is acceptable. */
export function passwordProblem(password) {
  const pw = String(password || '');
  if (pw.length < MIN_PASSWORD_LENGTH) return 'passwordTooShort';
  if (pw.length > 72) return 'passwordTooLong';           // bcrypt limit used by Supabase Auth
  if (!/[A-Za-zÄÖÜäöüß]/.test(pw) || !/[0-9]/.test(pw)) return 'passwordWeak';
  return null;
}

/** Maps Supabase Auth errors to user-facing i18n keys without leaking details. */
export function authErrorKey(error) {
  const code = error?.code || '';
  const msg = String(error?.message || '').toLowerCase();
  if (code === 'invalid_credentials' || msg.includes('invalid login')) return 'authInvalidCredentials';
  if (code === 'email_not_confirmed' || msg.includes('not confirmed')) return 'authEmailNotConfirmed';
  if (code === 'user_already_exists' || msg.includes('already registered')) return 'authSignupFailed';
  if (code === 'weak_password') return 'passwordWeak';
  if (code === 'over_request_rate_limit' || code === 'over_email_send_rate_limit' || error?.status === 429) return 'authRateLimited';
  if (msg.includes('fetch') || msg.includes('network')) return 'authNetwork';
  return 'authGeneric';
}

function isUsableUser(user) {
  return !!user?.id && !user.is_anonymous;
}

export function clearLegacyAuthKeys(storage = globalThis.localStorage) {
  try { LEGACY_AUTH_KEYS.forEach(k => storage.removeItem(k)); } catch (_) {}
}

export const Auth = {
  configError() {
    return isSupabaseFallback ? supabaseConfigError : null;
  },

  /**
   * Current session from supabase-js storage (works offline; tokens are refreshed
   * automatically when online). Anonymous sessions from the old app are discarded.
   */
  async getSession() {
    const { data } = await supabase.auth.getSession();
    const session = data?.session || null;
    if (session && !isUsableUser(session.user)) {
      await supabase.auth.signOut({ scope: 'local' });
      return null;
    }
    return session;
  },

  async getUser() {
    return (await this.getSession())?.user || null;
  },

  async signIn(email, password) {
    const { data, error } = await supabase.auth.signInWithPassword({
      email: String(email || '').trim(),
      password: String(password || '')
    });
    if (error) throw Object.assign(new Error(authErrorKey(error)), { i18nKey: authErrorKey(error) });
    if (!isUsableUser(data?.user)) throw Object.assign(new Error('authGeneric'), { i18nKey: 'authGeneric' });
    clearLegacyAuthKeys();
    return data.user;
  },

  /** @returns {{ user: object|null, needsConfirmation: boolean }} */
  async signUp(email, password, name) {
    const problem = passwordProblem(password);
    if (problem) throw Object.assign(new Error(problem), { i18nKey: problem });
    const { data, error } = await supabase.auth.signUp({
      email: String(email || '').trim(),
      password: String(password),
      options: {
        data: { name: String(name || '').trim().slice(0, 80) },
        emailRedirectTo: `${location.origin}${location.pathname}`
      }
    });
    if (error) throw Object.assign(new Error(authErrorKey(error)), { i18nKey: authErrorKey(error) });
    // With e-mail confirmation enabled Supabase returns no session (and, to prevent
    // account enumeration, an obfuscated user for existing addresses).
    const needsConfirmation = !data?.session;
    if (!needsConfirmation) clearLegacyAuthKeys();
    return { user: data?.session ? data.user : null, needsConfirmation };
  },

  /** Always resolves the same way, whether the address exists or not (no enumeration). */
  async requestPasswordReset(email) {
    const { error } = await supabase.auth.resetPasswordForEmail(String(email || '').trim(), {
      redirectTo: `${location.origin}${location.pathname}#reset-password`
    });
    if (error && authErrorKey(error) === 'authRateLimited') {
      throw Object.assign(new Error('authRateLimited'), { i18nKey: 'authRateLimited' });
    }
  },

  async updatePassword(password) {
    const problem = passwordProblem(password);
    if (problem) throw Object.assign(new Error(problem), { i18nKey: problem });
    const { error } = await supabase.auth.updateUser({ password: String(password) });
    if (error) throw Object.assign(new Error(authErrorKey(error)), { i18nKey: authErrorKey(error) });
  },

  /** scope 'local' ends this device's session, 'global' all sessions of the user. */
  async signOut(scope = 'local') {
    await supabase.auth.signOut({ scope });
    clearLegacyAuthKeys();
  },

  onAuthStateChange(cb) {
    return supabase.auth.onAuthStateChange((event, session) => cb(event, session));
  }
};
