import { useState, useEffect, useRef } from 'preact/hooks';
import { formatGamertag } from '@phalanxduel/shared';
import { setUser, setOperativeId, getState, type AuthUser } from '../state';
import { setToken, getToken } from '../auth';
import { getConnection } from '../app-connection';
import {
  getOrCreateLocalIdentity,
  importIdentityFromString,
  loadLocalIdentity,
  requestAndSignChallenge,
} from '../identity-key';

interface AuthPanelProps {
  onClose: () => void;
}

type AuthView = 'login' | 'register' | 'recover' | 'recovery-codes' | 'key-auth';

interface KeyAuthViewProps {
  gamertag: string;
  importSeedInput: string;
  loading: boolean;
  onGamertagChange: (val: string) => void;
  onSeedChange: (val: string) => void;
  onAction: (mode: 'login' | 'register' | 'promote') => void;
}

function KeyAuthView({
  gamertag,
  importSeedInput,
  loading,
  onGamertagChange,
  onSeedChange,
  onAction,
}: KeyAuthViewProps) {
  const localKey = loadLocalIdentity();
  return (
    <div class="auth-key-flow" data-testid="auth-key-panel">
      <p class="auth-recovery-hint">
        Passwordless Ed25519 identity works on plain HTTP LAN and promotes directly to Main with
        cryptographic proof.
        {localKey ? ` Local key fingerprint: ${localKey.keyFingerprint}` : ''}
      </p>
      <div class="form-group">
        <label for="auth-key-gamertag">OPERATIVE_ID (for new key or LAN promotion)</label>
        <input
          id="auth-key-gamertag"
          type="text"
          data-testid="auth-key-gamertag-input"
          placeholder="3-20 characters"
          value={gamertag}
          onInput={(e) => {
            onGamertagChange(e.currentTarget.value);
          }}
        />
      </div>
      <div class="form-group">
        <label for="auth-import-seed">Import / Promote LAN Seed (optional phx_id_…)</label>
        <input
          id="auth-import-seed"
          type="password"
          data-testid="auth-import-seed-input"
          placeholder="phx_id_... (leave blank to use this browser's key)"
          value={importSeedInput}
          onInput={(e) => {
            onSeedChange(e.currentTarget.value);
          }}
        />
      </div>
      <div class="auth-recovery-actions">
        <button
          type="button"
          class="btn btn-primary"
          data-testid="auth-key-login-btn"
          disabled={loading}
          onClick={() => {
            onAction('login');
          }}
        >
          {loading ? 'SIGNING...' : 'SIGN_IN_WITH_KEY'}
        </button>
        <button
          type="button"
          class="btn btn-secondary"
          data-testid="auth-key-register-btn"
          disabled={loading || gamertag.trim().length < 3}
          onClick={() => {
            onAction('register');
          }}
        >
          CREATE_KEY_ACCOUNT
        </button>
      </div>
      <button
        type="button"
        class="btn btn-secondary"
        data-testid="auth-promote-lan-btn"
        disabled={loading || gamertag.trim().length < 3}
        onClick={() => {
          onAction('promote');
        }}
      >
        PROMOTE_LAN_TO_MAIN
      </button>
    </div>
  );
}

const VIEW_TITLES: Record<AuthView, string> = {
  login: 'LOGIN',
  register: 'REGISTER',
  recover: 'RECOVER_ACCESS',
  'key-auth': 'ED25519_IDENTITY',
  'recovery-codes': 'SAVE_RECOVERY_CODES',
};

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
  const [identitySeedOutput, setIdentitySeedOutput] = useState<string | null>(null);
  const [importSeedInput, setImportSeedInput] = useState('');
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

  const handleKeyFlow = async (mode: 'login' | 'register' | 'promote') => {
    setLoading(true);
    setError(null);
    setNotice(null);
    try {
      const identity =
        mode === 'promote' && importSeedInput.trim()
          ? importIdentityFromString(importSeedInput)
          : getOrCreateLocalIdentity();
      if (!identity) {
        setError('Invalid phx_id_ identity key format or checksum');
        return;
      }

      const purpose =
        mode === 'login' ? 'key_login' : mode === 'promote' ? 'promote_lan' : 'key_register';
      const { challengeId, signatureHex, publicKeyHex } = await requestAndSignChallenge(
        purpose,
        identity,
      );

      const endpoint =
        mode === 'login'
          ? '/api/auth/key/login'
          : mode === 'promote'
            ? '/api/auth/promote-lan'
            : '/api/auth/key/register';

      const payload =
        mode === 'login'
          ? { publicKey: publicKeyHex, signature: signatureHex, challengeId }
          : {
              gamertag: gamertag.trim(),
              publicKey: publicKeyHex,
              signature: signatureHex,
              challengeId,
              label: mode === 'promote' ? 'LAN Promoted' : 'Browser',
            };

      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        credentials: 'include',
      });
      const data = (await res.json()) as {
        error?: string;
        token: string;
        user: AuthUser;
        recoveryCodes?: string[];
      };
      if (!res.ok) {
        setError(data.error ?? 'Key authentication failed');
        return;
      }

      applyAuthenticatedSession(data);
      if (mode !== 'login' && data.recoveryCodes && data.recoveryCodes.length > 0) {
        setIdentitySeedOutput(identity.seedEncoded);
        setRecoveryCodes(data.recoveryCodes);
        setCopiedCodes(false);
        setView('recovery-codes');
      } else {
        onClose();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Key authentication error');
    } finally {
      setLoading(false);
    }
  };

  const copyRecoveryCodes = async () => {
    const text = [
      `Phalanx Duel Identity Backup (${gamertag || 'Operative'})`,
      ...(identitySeedOutput ? [`Identity Key (Ed25519): ${identitySeedOutput}`, ''] : []),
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

  const title = VIEW_TITLES[view];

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
              Save these credentials in 1Password or a safe place. There is no email reset—each
              recovery code works once, and your Ed25519 key unlocks LAN-to-Main promotion.
            </p>
            {identitySeedOutput && (
              <div class="form-group">
                <label>Portable Ed25519 Identity Key (phx_id)</label>
                <code class="auth-recovery-code" data-testid="auth-identity-seed-output">
                  {identitySeedOutput}
                </code>
              </div>
            )}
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
        ) : view === 'key-auth' ? (
          <KeyAuthView
            gamertag={gamertag}
            importSeedInput={importSeedInput}
            loading={loading}
            onGamertagChange={(val) => {
              setGamertag(val);
              setOperativeId(val);
            }}
            onSeedChange={setImportSeedInput}
            onAction={(mode) => void handleKeyFlow(mode)}
          />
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

            {(view === 'login' || view === 'register') && (
              <button
                type="button"
                class="btn-text"
                data-testid="auth-key-mode-btn"
                onClick={() => {
                  setView('key-auth');
                  setError(null);
                  setNotice(null);
                }}
              >
                USE_ED25519_KEY / PROMOTE_LAN
              </button>
            )}

            {(view === 'recover' || view === 'key-auth') && (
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
