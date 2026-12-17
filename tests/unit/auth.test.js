import { describe, it, expect, vi, beforeEach } from 'vitest';

const authMock = {
  session: null,
  getSession: vi.fn(async () => ({ data: { session: authMock.session } })),
  signOut: vi.fn(async () => ({ error: null })),
  signInWithPassword: vi.fn(),
  signUp: vi.fn(),
  resetPasswordForEmail: vi.fn(async () => ({ error: null })),
  updateUser: vi.fn(async () => ({ error: null })),
  onAuthStateChange: vi.fn()
};
vi.mock('../../js/supabase.js', () => ({
  supabase: { auth: authMock },
  isSupabaseFallback: false,
  supabaseConfigError: null
}));

const { Auth, passwordProblem, validateEmail, authErrorKey, clearLegacyAuthKeys } = await import('../../js/auth.js');
const { isPrivilegedKey } = await vi.importActual('../../js/supabase.js');

beforeEach(() => {
  localStorage.clear();
  authMock.session = null;
  Object.values(authMock).forEach(f => typeof f?.mockClear === 'function' && f.mockClear());
});

describe('auth helpers', () => {
  it('enforces the password policy', () => {
    expect(passwordProblem('short1')).toBe('passwordTooShort');
    expect(passwordProblem('onlyletterslong')).toBe('passwordWeak');
    expect(passwordProblem('1234567890')).toBe('passwordWeak');
    expect(passwordProblem('x'.repeat(73) + '1')).toBe('passwordTooLong');
    expect(passwordProblem('Lernplattform2026')).toBeNull();
  });

  it('validates e-mail addresses', () => {
    expect(validateEmail('a@b.de')).toBe(true);
    expect(validateEmail('Ali')).toBe(false);
    expect(validateEmail('a@b')).toBe(false);
  });

  it('maps Supabase errors to generic messages', () => {
    expect(authErrorKey({ code: 'invalid_credentials' })).toBe('authInvalidCredentials');
    expect(authErrorKey({ status: 429 })).toBe('authRateLimited');
    expect(authErrorKey({ code: 'user_already_exists' })).toBe('authSignupFailed');
    expect(authErrorKey({ message: 'Database error saving new user' })).toBe('authGeneric');
  });

  it('detects privileged Supabase keys', () => {
    const jwt = role => `x.${Buffer.from(JSON.stringify({ role })).toString('base64url')}.y`;
    expect(isPrivilegedKey(jwt('service_role'))).toBe(true);
    expect(isPrivilegedKey(jwt('anon'))).toBe(false);
    expect(isPrivilegedKey('sb_secret_abc')).toBe(true);
    expect(isPrivilegedKey('sb_publishable_abc')).toBe(false);
  });
});

describe('Auth', () => {
  it('has no username/PIN/anonymous login any more', () => {
    for (const m of ['signInWithUsername', 'unlockProfile', 'setProfilePin', 'getOrCreateUser', 'listProfiles', 'syncProfilesFromCloud']) {
      expect(Auth[m], m).toBeUndefined();
    }
  });

  it('ignores the manipulable legacy localStorage identity', async () => {
    localStorage.setItem('learn.user_id', 'ddb71b69-0000-4000-8000-000000000000');
    localStorage.setItem('learn.auth_mode', 'username');
    localStorage.setItem('learn.username', 'Ali');
    expect(await Auth.getUser()).toBeNull();
  });

  it('discards anonymous sessions of the old app', async () => {
    authMock.session = { user: { id: 'anon-1', is_anonymous: true } };
    expect(await Auth.getSession()).toBeNull();
    expect(authMock.signOut).toHaveBeenCalledWith({ scope: 'local' });
  });

  it('returns the real Supabase user id', async () => {
    authMock.session = { user: { id: 'u-1', is_anonymous: false } };
    expect((await Auth.getUser()).id).toBe('u-1');
  });

  it('signIn uses e-mail + password and removes legacy identity keys (data is kept)', async () => {
    localStorage.setItem('learn.user_id', 'legacy');
    localStorage.setItem('learn.profiles', '[{"pinHash":"x"}]');
    localStorage.setItem('learn.v1:legacy', '{"sessions":[]}');
    authMock.signInWithPassword.mockResolvedValue({ data: { user: { id: 'u-1' } }, error: null });
    const user = await Auth.signIn(' a@b.de ', 'pw');
    expect(user.id).toBe('u-1');
    expect(authMock.signInWithPassword).toHaveBeenCalledWith({ email: 'a@b.de', password: 'pw' });
    expect(localStorage.getItem('learn.user_id')).toBeNull();
    expect(localStorage.getItem('learn.profiles')).toBeNull();
    expect(localStorage.getItem('learn.v1:legacy')).not.toBeNull();
  });

  it('signIn surfaces a generic error key on bad credentials', async () => {
    authMock.signInWithPassword.mockResolvedValue({ data: {}, error: { code: 'invalid_credentials', message: 'Invalid login credentials' } });
    await expect(Auth.signIn('a@b.de', 'x')).rejects.toMatchObject({ i18nKey: 'authInvalidCredentials' });
  });

  it('signUp validates the password before calling Supabase', async () => {
    await expect(Auth.signUp('a@b.de', 'short', 'A')).rejects.toMatchObject({ i18nKey: 'passwordTooShort' });
    expect(authMock.signUp).not.toHaveBeenCalled();
  });

  it('signUp reports pending e-mail confirmation when no session is returned', async () => {
    authMock.signUp.mockResolvedValue({ data: { user: { id: 'u-2' }, session: null }, error: null });
    const r = await Auth.signUp('a@b.de', 'Lernplattform2026', 'Ali');
    expect(r).toEqual({ user: null, needsConfirmation: true });
    expect(authMock.signUp.mock.calls[0][0].options.data).toEqual({ name: 'Ali' });
  });

  it('password reset does not reveal whether an account exists', async () => {
    authMock.resetPasswordForEmail.mockResolvedValue({ error: { code: 'user_not_found', status: 400 } });
    await expect(Auth.requestPasswordReset('nobody@example.org')).resolves.toBeUndefined();
    expect(authMock.resetPasswordForEmail.mock.calls[0][1].redirectTo).toMatch(/#reset-password$/);
  });

  it('signOut supports local and global scope', async () => {
    await Auth.signOut('global');
    expect(authMock.signOut).toHaveBeenCalledWith({ scope: 'global' });
  });

  it('clearLegacyAuthKeys never touches application data', () => {
    localStorage.setItem('learn.v1:abc', '{}');
    localStorage.setItem('learn.sync_queue', '[]');
    clearLegacyAuthKeys();
    expect(localStorage.getItem('learn.v1:abc')).toBe('{}');
    expect(localStorage.getItem('learn.sync_queue')).toBe('[]');
  });
});
