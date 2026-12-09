import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { h, render } from 'preact';
import { AuthPanel } from '../src/components/AuthPanel';

describe('AuthPanel', () => {
  let container: HTMLElement;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
  });

  afterEach(() => {
    render(null, container);
    container.remove();
  });

  it('renders login form by default with identifier and password inputs', () => {
    render(h(AuthPanel, { onClose: () => {} }), container);
    expect(container.querySelector('h3')?.textContent).toBe('LOGIN');
    expect(container.querySelector('[data-testid="auth-identifier-input"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="auth-password-input"]')).toBeTruthy();
    expect(container.querySelector('input[type="email"]')).toBeNull();
  });

  it('switches to email-optional register form', async () => {
    render(h(AuthPanel, { onClose: () => {} }), container);
    const toggleBtn = container.querySelector('[data-testid="auth-toggle-mode-btn"]')!;
    (toggleBtn as HTMLButtonElement).click();
    await new Promise((r) => setTimeout(r, 0));
    expect(container.querySelector('h3')?.textContent).toBe('REGISTER');
    expect(container.querySelector('[data-testid="auth-gamertag-input"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="auth-email-input"]')).toBeNull();
    expect(container.querySelector('[data-testid="auth-optional-email-toggle"]')).toBeTruthy();
  });

  it('shows recovery codes after email-less registration and closes on confirm', async () => {
    const onClose = vi.fn();
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({
          token: 'jwt-token',
          user: {
            id: 'u1',
            gamertag: 'Vanguard',
            suffix: 1,
            email: null,
            elo: 1000,
            emailNotifications: true,
            reminderNotifications: true,
          },
          recoveryCodes: ['ABCD-2345', 'EFGH-6789'],
        }),
    });

    render(h(AuthPanel, { onClose }), container);
    (container.querySelector('[data-testid="auth-toggle-mode-btn"]') as HTMLButtonElement).click();
    await new Promise((r) => setTimeout(r, 0));

    const gamertagInput = container.querySelector(
      '[data-testid="auth-gamertag-input"]',
    ) as HTMLInputElement;
    const passwordInput = container.querySelector(
      '[data-testid="auth-password-input"]',
    ) as HTMLInputElement;
    gamertagInput.value = 'Vanguard';
    gamertagInput.dispatchEvent(new Event('input', { bubbles: true }));
    passwordInput.value = 'password123';
    passwordInput.dispatchEvent(new Event('input', { bubbles: true }));

    container.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 20));

    expect(container.querySelector('h3')?.textContent).toBe('SAVE_RECOVERY_CODES');
    expect(container.querySelectorAll('[data-testid="auth-recovery-code-item"]')).toHaveLength(2);
    expect(onClose).not.toHaveBeenCalled();

    (
      container.querySelector('[data-testid="auth-recovery-confirm-btn"]') as HTMLButtonElement
    ).click();
    expect(onClose).toHaveBeenCalled();
  });

  it('has role="dialog" and aria-modal', () => {
    render(h(AuthPanel, { onClose: () => {} }), container);
    const dialog = container.querySelector('[role="dialog"]');
    expect(dialog).toBeTruthy();
    expect(dialog?.getAttribute('aria-modal')).toBe('true');
  });

  it('calls onClose when Escape is pressed', () => {
    const onClose = vi.fn();
    render(h(AuthPanel, { onClose }), container);
    const dialog = container.querySelector('[role="dialog"]')!;
    dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(onClose).toHaveBeenCalled();
  });

  it('calls onClose when backdrop is clicked', () => {
    const onClose = vi.fn();
    render(h(AuthPanel, { onClose }), container);
    const backdrop = container.querySelector('.auth-modal-backdrop')!;
    (backdrop as HTMLElement).click();
    expect(onClose).toHaveBeenCalled();
  });

  it('displays error message on failed login', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: false,
      json: () => Promise.resolve({ error: 'Invalid credentials' }),
    });

    render(h(AuthPanel, { onClose: () => {} }), container);
    const idInput = container.querySelector(
      '[data-testid="auth-identifier-input"]',
    ) as HTMLInputElement;
    const passwordInput = container.querySelector('input[type="password"]') as HTMLInputElement;
    idInput.value = 'Vanguard';
    idInput.dispatchEvent(new Event('input', { bubbles: true }));
    passwordInput.value = 'password123';
    passwordInput.dispatchEvent(new Event('input', { bubbles: true }));

    const form = container.querySelector('form')!;
    form.dispatchEvent(new Event('submit', { bubbles: true }));

    await new Promise((r) => setTimeout(r, 50));
    expect(container.querySelector('.auth-error')?.textContent).toBe('Invalid credentials');
  });
});
