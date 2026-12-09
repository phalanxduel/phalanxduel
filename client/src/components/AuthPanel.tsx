import { useState, useEffect, useRef } from 'preact/hooks';
import { formatGamertag } from '@phalanxduel/shared';
import { setUser, setOperativeId, getState, type AuthUser } from '../state';
import { setToken, getToken } from '../auth';
import { getConnection } from '../app-connection';

interface AuthPanelProps {
  onClose: () => void;
}

type AuthView = 'login' | 'register' | 'recover' | 'recovery-codes';

export function AuthPanel({ onClose }: AuthPanelProps) {
  const hasPendingClaim =
    typeof sessionStorage !== 'undefined' &&
    Boolean(sessionStorage.getItem('phalanx_pending_claim'));
  const [view, setView] = useState<AuthView>(hasPendingClaim ? 'register' : 'login');
  const [identifier, setIdentifier] = useState('');
  const [email, setEmail] = useState('');
  const [showOptionalEmail, setShowOptionalEmail] = useState(false);
  const [password, setPassword] = useState('');
  const [recoveryCode, setRecoveryCode] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [recoveryCodes, setRecoveryCodes] = useState<string[]>([]);
  const [copiedCodes, setCopiedCodes] = useState(false);
  const [gamertag, setGamertag] = useState(getState().operativeId || '');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const dialogRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const firstInput = dialogRef.current?.querySelector('input, button') as HTMLElement | null;
    firstInput?.focus();
  }, [view]);

  const handleKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Escape' && view !== 'recovery-codes') onClose();
  };

  const applyAuthenticatedSession = (data: { token: string; user: AuthUser }) => {
    setToken(data.token);
    setUser(data.user);
    setOperativeId(formatGamertag(data.user.gamertag, data.user.suffix));
    const token = getToken();
    if (token) {
      const conn = getConnection();
      if (conn) {
        conn.send({ type: 'authenticate', token } as never);
      }
    }
  };

  const handleSubmit = async (e: Event) => {
    e.preventDefault();
    setLoading(true);
    setError(null);
    setNotice(null);

    const endpoint =
      view === 'login'
        ? '/api/auth/login'
        : view === 'register'
          ? '/api/auth/register'
          : '/api/auth/recover';

    const body =
      view === 'recover'
        ? { identifier, recoveryCode, newPassword }
        : view === 'login'
          ? { identifier, password }
          : {
              gamertag,
              password,
              ...(email.trim() ? { email: email.trim() } : {}),
            };

    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        credentials: 'include',
      });

      const data = (await res.json()) as {
        error?: string;
        token: string;
        user: AuthUser;
        recoveryCodes?: string[];
      };
      if (!res.ok) {
        setError(data.error ?? 'Something went wrong');
      } else if (view === 'recover') {
        setNotice('Password updated. Sign in with your new password.');
        setRecoveryCode('');
        setNewPassword('');
        setView('login');
      } else {
        applyAuthenticatedSession(data);
        if (view === 'register' && data.recoveryCodes && data.recoveryCodes.length > 0) {
          setRecoveryCodes(data.recoveryCodes);
          setCopiedCodes(false);
          setView('recovery-codes');
        } else {
          onClose();
        }
      }
    } catch {
      setError('Network error');
    } finally {
      setLoading(false);
    }
  };

  const copyRecoveryCodes = async () => {
    const text = [
      `Phalanx Duel Recovery Codes (${gamertag || 'Operative'})`,
      ...recoveryCodes,
    ].join('\n');
    try {
      await navigator.clipboard.writeText(text);
      setCopiedCodes(true);
    } catch {
      setCopiedCodes(false);
    }
  };

  const downloadRecoveryCodes = () => {
    const text = [
      `Phalanx Duel Single-Use Recovery Codes`,
      `Operative: ${gamertag || 'Operative'}`,
      ``,
      ...recoveryCodes,
      ``,
      `Each code can be used once to reset your password without email.`,
    ].join('\n');
    const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `phalanx-recovery-codes-${(gamertag || 'operative').toLowerCase()}.txt`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const title =
    view === 'login'
      ? 'LOGIN'
      : view === 'register'
        ? 'REGISTER'
        : view === 'recover'
          ? 'RECOVER_ACCESS'
          : 'SAVE_RECOVERY_CODES';

  return (
    <div
      class="auth-modal-backdrop"
      onClick={(e) => {
        if (
          view !== 'recovery-codes' &&
          (e.target as HTMLElement).classList.contains('auth-modal-backdrop')
        ) {
          onClose();
        }
      }}
    >
      <div
        class="auth-panel"
        data-component="AuthView"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        ref={dialogRef}
        onKeyDown={handleKeyDown}
      >
        <h3>{title}</h3>
        {notice && (
          <p role="status" data-testid="auth-notice">
            {notice}
          </p>
        )}
        {error && (
          <p class="auth-error" role="alert">
            {error}
          </p>
        )}

        {view === 'recovery-codes' ? (
          <>
            <p class="auth-recovery-hint">
              Save these single-use recovery codes in 1Password or a safe place. There is no email
              reset—each code can reset your password once.
            </p>
            <div class="auth-recovery-grid" data-testid="auth-recovery-codes">
              {recoveryCodes.map((code) => (
                <code key={code} class="auth-recovery-code" data-testid="auth-recovery-code-item">
                  {code}
                </code>
              ))}
            </div>
            <div class="auth-recovery-actions">
              <button
                type="button"
                class="btn btn-secondary"
                data-testid="auth-copy-recovery-btn"
                onClick={() => void copyRecoveryCodes()}
              >
                {copiedCodes ? 'COPIED' : 'COPY_FOR_1PASSWORD'}
              </button>
              <button
                type="button"
                class="btn btn-secondary"
                data-testid="auth-download-recovery-btn"
                onClick={downloadRecoveryCodes}
              >
                DOWNLOAD_TXT
              </button>
            </div>
            <button
              type="button"
              class="btn btn-primary"
              data-testid="auth-recovery-confirm-btn"
              onClick={onClose}
            >
              I_SAVED_MY_CODES
            </button>
          </>
        ) : (
          <form onSubmit={(e: Event) => void handleSubmit(e)}>
            {view === 'register' && (
              <div class="form-group">
                <label for="auth-gamertag">OPERATIVE_ID (Gamertag)</label>
                <input
                  id="auth-gamertag"
                  type="text"
                  data-testid="auth-gamertag-input"
                  data-input="gamertag"
                  placeholder="3-20 characters"
                  autocomplete="username"
                  value={gamertag}
                  onInput={(e) => {
                    const val = e.currentTarget.value;
                    setGamertag(val);
                    setOperativeId(val);
                  }}
                  required
                  minLength={3}
                  maxLength={20}
                  pattern="[a-zA-Z0-9 _\-]+"
                />
              </div>
            )}

            {(view === 'login' || view === 'recover') && (
              <div class="form-group">
                <label for="auth-identifier">Gamertag or Email</label>
                <input
                  id="auth-identifier"
                  type="text"
                  data-testid="auth-identifier-input"
                  data-input="identifier"
                  placeholder="Gamertag, Name#1, or Email"
                  autocomplete="username"
                  value={identifier}
                  onInput={(e) => {
                    setIdentifier(e.currentTarget.value);
                  }}
                  required
                />
              </div>
            )}

            {view === 'recover' && (
              <>
                <div class="form-group">
                  <label for="auth-recovery-code">Recovery Code</label>
                  <input
                    id="auth-recovery-code"
                    type="text"
                    data-testid="auth-recovery-code-input"
                    data-input="recoveryCode"
                    placeholder="XXXX-XXXX"
                    autocomplete="one-time-code"
                    value={recoveryCode}
                    onInput={(e) => {
                      setRecoveryCode(e.currentTarget.value);
                    }}
                    required
                    minLength={4}
                  />
                </div>
                <div class="form-group">
                  <label for="auth-new-password">New Password</label>
                  <input
                    id="auth-new-password"
                    type="password"
                    data-testid="auth-new-password-input"
                    data-input="newPassword"
                    placeholder="New Password (min 8 characters)"
                    autocomplete="new-password"
                    value={newPassword}
                    onInput={(e) => {
                      setNewPassword(e.currentTarget.value);
                    }}
                    required
                    minLength={8}
                  />
                </div>
              </>
            )}

            {view !== 'recover' && (
              <div class="form-group">
                <label for="auth-password">Password</label>
                <input
                  id="auth-password"
                  type="password"
                  data-testid="auth-password-input"
                  data-input="password"
                  placeholder="Password (min 8 characters)"
                  autocomplete={view === 'login' ? 'current-password' : 'new-password'}
                  value={password}
                  onInput={(e) => {
                    setPassword(e.currentTarget.value);
                  }}
                  required
                  minLength={8}
                />
              </div>
            )}

            {view === 'register' && (
              <div class="form-group">
                {!showOptionalEmail ? (
                  <button
                    type="button"
                    class="btn-text"
                    data-testid="auth-optional-email-toggle"
                    onClick={() => {
                      setShowOptionalEmail(true);
                    }}
                  >
                    + ADD_EMAIL_OPTIONAL
                  </button>
                ) : (
                  <>
                    <label for="auth-email">Email (Optional)</label>
                    <input
                      id="auth-email"
                      type="email"
                      data-testid="auth-email-input"
                      data-input="email"
                      placeholder="Optional email for notifications"
                      autocomplete="email"
                      value={email}
                      onInput={(e) => {
                        setEmail(e.currentTarget.value);
                      }}
                    />
                  </>
                )}
              </div>
            )}

            <button
              type="submit"
              class="btn btn-primary"
              data-testid="auth-submit-btn"
              data-action={view}
              disabled={loading}
            >
              {loading
                ? 'PROCESSING...'
                : view === 'login'
                  ? 'LOGIN'
                  : view === 'register'
                    ? 'REGISTER'
                    : 'RESET_PASSWORD'}
            </button>
          </form>
        )}

        {view !== 'recovery-codes' && (
          <div class="auth-extra-links">
            {view === 'login' && (
              <button
                type="button"
                class="btn-text"
                data-testid="auth-recover-link-btn"
                onClick={() => {
                  setView('recover');
                  setError(null);
                  setNotice(null);
                }}
              >
                USE_RECOVERY_CODE?
              </button>
            )}

            <button
              type="button"
              class="btn-text"
              data-testid="auth-toggle-mode-btn"
              onClick={() => {
                setView(view === 'register' ? 'login' : 'register');
                setError(null);
                setNotice(null);
              }}
            >
              {view === 'register'
                ? 'ALREADY_HAVE_AN_ACCOUNT? LOGIN'
                : "DON'T_HAVE_AN_ACCOUNT? REGISTER"}
            </button>

            {view === 'recover' && (
              <button
                type="button"
                class="btn-text"
                data-testid="auth-back-login-btn"
                onClick={() => {
                  setView('login');
                  setError(null);
                }}
              >
                BACK_TO_LOGIN
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
