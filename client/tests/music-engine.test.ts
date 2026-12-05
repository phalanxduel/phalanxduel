import { describe, expect, it, vi, afterEach } from 'vitest';
import { MusicEngine } from '../src/music-engine.js';

function createMockAudioContext() {
  const createNode = () => ({
    type: 'sine',
    frequency: { value: 0, linearRampToValueAtTime: vi.fn(), setValueAtTime: vi.fn() },
    Q: { value: 0 },
    gain: {
      value: 0,
      linearRampToValueAtTime: vi.fn(),
      setValueAtTime: vi.fn(),
      exponentialRampToValueAtTime: vi.fn(),
      setTargetAtTime: vi.fn(),
    },
    connect: vi.fn(),
    start: vi.fn(),
    stop: vi.fn(),
  });

  return vi.fn(function MockAudioContext() {
    return {
      state: 'running',
      currentTime: 0,
      destination: {},
      resume: vi.fn(),
      createGain: vi.fn(createNode),
      createOscillator: vi.fn(createNode),
      createBiquadFilter: vi.fn(createNode),
    };
  });
}

describe('MusicEngine', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('initializes audio nodes, toggles microtonal mode, and handles phase changes', () => {
    vi.stubGlobal('AudioContext', createMockAudioContext());
    const engine = new MusicEngine();
    engine.init();

    expect(engine.getIsEnabled()).toBe(true);
    expect(engine.getMicrotonalMode()).toBe(false);

    engine.setMicrotonalMode(true);
    expect(engine.getMicrotonalMode()).toBe(true);

    engine.setPhase('AttackPhase');
    engine.setPhase('CleanupPhase');
    engine.setPhase('gameOver');
    engine.playMicrotonalCue('cascade');
    engine.playMicrotonalCue('pass');

    expect(engine.toggleMute()).toBe(false);
    expect(engine.toggleMute()).toBe(true);
  });
});
