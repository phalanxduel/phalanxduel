import { describe, expect, it, afterEach } from 'vitest';
import { initDebugMode } from '../src/debug.js';

describe('initDebugMode', () => {
  afterEach(() => {
    document.body.classList.remove('debug-ui');
  });

  it('toggles debug-ui class on Alt+D keydown', () => {
    initDebugMode();
    window.dispatchEvent(new KeyboardEvent('keydown', { altKey: true, code: 'KeyD' }));
    expect(document.body.classList.contains('debug-ui')).toBe(true);

    window.dispatchEvent(new KeyboardEvent('keydown', { altKey: true, code: 'KeyD' }));
    expect(document.body.classList.contains('debug-ui')).toBe(false);
  });
});
