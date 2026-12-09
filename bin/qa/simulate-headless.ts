#!/usr/bin/env tsx

import '../../scripts/instrument-cli.js';
import { createConnection } from 'node:net';
import { mkdir, writeFile, appendFile } from 'node:fs/promises';
import { join } from 'node:path';
import { SeverityNumber } from '@opentelemetry/api-logs';
import { beginQaRun } from './telemetry.js';
import { loadScenario, type GameScenario } from './scenario.js';
import { writeCanonicalRunEvidence } from './run-evidence.ts';

type ScreenshotMode = 'turn' | 'action' | 'phase';
type FailureReason = 'timeout' | 'stalled' | 'selector_error' | 'runtime_error';
type DamageMode = 'classic' | 'cumulative';
type PlayerType = 'human' | 'bot-random' | 'bot-heuristic';

interface CliOptions {
  baseUrl: string;
  seed?: number;
  batch: number;
  maxTurns: number;
  maxActionRetries: number;
  maxIdleMs: number;
  maxRuntimeMs: number;
  screenshotMode: ScreenshotMode;
  outDir: string;
  headed: boolean;
  mobile: boolean;
  damageModes: DamageMode[];
  startingLifepoints: number[];
  p1: PlayerType;
  p2: PlayerType;
  quickStart: boolean;
  scenarioPath?: string;
  viewerIndex: number | null;
}

interface RunEvent {
  at: string;
  type: 'action' | 'state' | 'result' | 'error';
  actor?: 'A' | 'B' | 'S';
  detail: string;
}

interface RunManifest {
  seed: number;
  startAt: string;
  endAt: string;
  durationMs: number;
  baseUrl: string;
  damageMode: DamageMode;
  startingLifepoints: number;
  status: 'success' | 'failure';
  failureReason?: FailureReason;
  failureMessage?: string;
  turnCount: number;
  actionCount: number;
  screenshotCount: number;
  screenshots: string[];
  outcomeText: string | null;
  winnerName?: string;
  victorySummaryText?: string;
  lifepointsText?: string;
  finalLifepoints?: Record<string, number>;
  screenshotMode: ScreenshotMode;
  p1: PlayerType;
  p2: PlayerType;
  viewerIndex: number | null;
  qaRunId?: string;
  matchId?: string;
}

interface PlaythroughScenario {
  damageMode: DamageMode;
  startingLifepoints: number;
  p1: PlayerType;
  p2: PlayerType;
  scenarioPath?: string;
  fileData?: GameScenario;
  viewerIndex: number | null;
}

interface BrowserOutcomeDetails {
  outcomeText: string | null;
  winnerName?: string;
  victorySummaryText?: string;
  lifepointsText?: string;
  finalLifepoints?: Record<string, number>;
}

type PageLike = {
  goto: (url: string, opts?: unknown) => Promise<unknown>;
  locator: (selector: string) => {
    click: () => Promise<void>;
    fill: (value: string) => Promise<void>;
    selectOption: (value: string) => Promise<void>;
    count: () => Promise<number>;
    allTextContents: () => Promise<string[]>;
    textContent: () => Promise<string | null>;
    isVisible: () => Promise<boolean>;
    dispatchEvent: (event: string) => Promise<void>;
    first: () => unknown;
    nth: (index: number) => unknown;
    waitFor: (opts?: {
      state?: 'attached' | 'detached' | 'visible' | 'hidden';
      timeout?: number;
    }) => Promise<void>;
  };
  waitForTimeout: (ms: number) => Promise<void>;
  screenshot: (opts: { path: string; fullPage: boolean }) => Promise<void>;
  on: (event: 'console' | 'dialog', cb: (arg: any) => void | Promise<void>) => void;
};

function showHelp(): void {
  console.log(`
PHALANX-QA-PLAYTHROUGH(1) - Automated Tactical Combat Simulator

NAME
    qa-playthrough - Run automated game simulations via Playwright

SYNOPSIS
    tsx bin/qa/simulate-headless.ts [OPTIONS]

DESCRIPTION
    Boots two browser instances, joins a match, and plays until victory or
    the turn limit is reached. Used for regression testing and balance analysis.

OPTIONS
    --base-url URL
        The target environment (default: http://127.0.0.1:5173).

    --seed NUMBER
        Inject a specific RNG seed for deterministic simulation.

    --batch NUMBER
        Number of games to run sequentially (default: 1).

    --damage-mode MODE
        Set one mode for all runs: classic or cumulative.

    --damage-modes LIST
        Comma-separated mode permutation set.
        Example: classic,cumulative

    --starting-lp NUMBER
        Set one starting LP for all runs.

    --starting-lps LIST
        Comma-separated starting LP permutation set.
        Example: 1,20,100,500

    --max-turns NUMBER
        Hard limit on turns before declaring a draw/stall (default: 140).

    --max-runtime-ms NUMBER
        Hard wall-clock limit per browser match (default: 120000; override with
        PHX_QA_MAX_RUNTIME_MS).

    --max-idle-ms NUMBER
        Time without a visible state/action transition before declaring a stall
        (default: 20000; override with PHX_QA_MAX_IDLE_MS).

    --screenshot-mode turn|action|phase
        When to capture visual artifacts (default: turn).

    --out-dir PATH
        Where to save logs and screenshots (default: artifacts/playthrough).

    --p1 human|bot-random|bot-heuristic
        Player 1 type (default: human). Bot types use engine AI.

    --p2 human|bot-random|bot-heuristic
        Player 2 type (default: human). Bot types use server-side AI.
        When both are bots, runs engine-only (no browser).

    --quick-start
        Pre-deploy cards and skip DeploymentPhase (default for auto modes).

    --no-quick-start
        Disable quick start even for auto modes.

    --scenario PATH
        Path to a generated scenario.json file to validate.
        Overrides seed, damage-modes, starting-lps, p1, and p2.

    --headed
        Run browsers in visible mode (default: headless).

    --mobile
        Use an iPhone-sized viewport for player and spectator contexts.

    --viewer-index NUMBER
        0 for P1, 1 for P2. Generates replay from that player's perspective.
        Omit to generate replay from a spectator's perspective (default: null).

    --help
        Display this manual page.

EXIT STATUS
    0   Success (game completed normally)
    1   Failure (browser crash or simulation stall)
`);
}

function withQaRunId(url: string, qaRunId: string, traceparent?: string): string {
  const nextUrl = new URL(url);
  nextUrl.searchParams.set('qaRunId', qaRunId);
  if (traceparent) nextUrl.searchParams.set('qaTraceparent', traceparent);
  nextUrl.searchParams.set('telemetry', 'on');
  return nextUrl.toString();
}

function parseArgs(argv: string[]): CliOptions | null {
  if (argv.includes('--help') || argv.includes('-h')) {
    showHelp();
    return null;
  }

  const configuredNumber = (name: string, fallback: number, minimum: number): number => {
    const value = Number(process.env[name]);
    return Number.isFinite(value) ? Math.max(minimum, Math.trunc(value)) : fallback;
  };

  const opts: CliOptions = {
    baseUrl: 'http://127.0.0.1:5173',
    batch: 1,
    maxTurns: 140,
    maxActionRetries: 6,
    maxIdleMs: configuredNumber('PHX_QA_MAX_IDLE_MS', 20000, 1000),
    maxRuntimeMs: configuredNumber('PHX_QA_MAX_RUNTIME_MS', 120000, 5000),
    screenshotMode: 'turn',
    outDir: 'artifacts/playthrough',
    headed: false,
    mobile: false,
    damageModes: ['classic'],
    startingLifepoints: [20],
    p1: 'human',
    p2: 'human',
    quickStart: false, // Will be set to true for auto modes below
    scenarioPath: undefined as string | undefined,
    viewerIndex: null,
  };

  const parseDamageModeList = (raw: string): DamageMode[] => {
    const modes = raw
      .split(',')
      .map((v) => v.trim())
      .filter(Boolean);
    if (modes.length === 0) {
      throw new Error('Invalid --damage-modes value: expected classic and/or cumulative.');
    }
    const parsed: DamageMode[] = [];
    for (const mode of modes) {
      if (mode === 'classic' || mode === 'cumulative') {
        if (!parsed.includes(mode)) parsed.push(mode);
      } else {
        throw new Error(`Invalid --damage-modes entry "${mode}": expected classic or cumulative.`);
      }
    }
    return parsed;
  };

  const parseStartingLpList = (raw: string): number[] => {
    const tokens = raw
      .split(',')
      .map((v) => v.trim())
      .filter(Boolean);
    if (tokens.length === 0) {
      throw new Error('Invalid --starting-lps value: expected comma-separated integers (1..500).');
    }
    const uniq: number[] = [];
    for (const token of tokens) {
      const n = Number(token);
      if (!Number.isInteger(n) || n < 1 || n > 500) {
        throw new Error(`Invalid --starting-lps entry "${token}": expected integer 1..500.`);
      }
      if (!uniq.includes(n)) uniq.push(n);
    }
    return uniq;
  };

  const requireValue = (flag: string, value: string | undefined): string => {
    if (!value || value.startsWith('--')) {
      throw new Error(`Missing value for ${flag}`);
    }
    return value;
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') continue;
    const v = argv[i + 1];
    switch (a) {
      case '--base-url':
        opts.baseUrl = requireValue(a, v);
        i++;
        break;
      case '--seed': {
        const n = Number(requireValue(a, v));
        if (!Number.isFinite(n)) throw new Error(`Invalid --seed value "${v}"`);
        opts.seed = n;
        i++;
        break;
      }
      case '--batch': {
        const n = Number(requireValue(a, v));
        if (!Number.isInteger(n) || n < 1) throw new Error(`Invalid --batch value "${v}"`);
        opts.batch = n;
        i++;
        break;
      }
      case '--damage-mode': {
        const mode = requireValue(a, v);
        if (mode !== 'classic' && mode !== 'cumulative') {
          throw new Error(`Invalid --damage-mode "${mode}": expected classic or cumulative.`);
        }
        opts.damageModes = [mode];
        i++;
        break;
      }
      case '--damage-modes':
        opts.damageModes = parseDamageModeList(requireValue(a, v));
        i++;
        break;
      case '--starting-lp': {
        const rawLp = requireValue(a, v);
        const n = Number(rawLp);
        if (!Number.isInteger(n) || n < 1 || n > 500) {
          throw new Error(`Invalid --starting-lp "${rawLp}": expected integer 1..500.`);
        }
        opts.startingLifepoints = [n];
        i++;
        break;
      }
      case '--starting-lps':
        opts.startingLifepoints = parseStartingLpList(requireValue(a, v));
        i++;
        break;
      case '--max-turns':
        opts.maxTurns = Math.max(1, Number(requireValue(a, v)));
        i++;
        break;
      case '--max-action-retries':
        opts.maxActionRetries = Math.max(1, Number(requireValue(a, v)));
        i++;
        break;
      case '--max-idle-ms':
        opts.maxIdleMs = Math.max(1000, Number(requireValue(a, v)));
        i++;
        break;
      case '--max-runtime-ms':
        opts.maxRuntimeMs = Math.max(5000, Number(requireValue(a, v)));
        i++;
        break;
      case '--screenshot-mode': {
        const mode = requireValue(a, v);
        if (mode !== 'turn' && mode !== 'action' && mode !== 'phase') {
          throw new Error(`Invalid --screenshot-mode "${mode}": expected turn, action, or phase.`);
        }
        opts.screenshotMode = mode;
        i++;
        break;
      }
      case '--out-dir':
        opts.outDir = requireValue(a, v);
        i++;
        break;
      case '--headed':
        opts.headed = true;
        break;
      case '--mobile':
        opts.mobile = true;
        break;
      case '--p1': {
        const pt = requireValue(a, v);
        if (!isPlayerType(pt)) throw new Error(`Invalid --p1 player type "${pt}".`);
        opts.p1 = pt;
        i++;
        break;
      }
      case '--p2': {
        const pt = requireValue(a, v);
        if (!isPlayerType(pt)) throw new Error(`Invalid --p2 player type "${pt}".`);
        opts.p2 = pt;
        i++;
        break;
      }
      case '--quick-start':
        opts.quickStart = true;
        break;
      case '--no-quick-start':
        opts.quickStart = false;
        break;
      case '--scenario':
        opts.scenarioPath = requireValue(a, v);
        i++;
        break;
      case '--viewer-index': {
        const n = Number(requireValue(a, v));
        if (!Number.isInteger(n) || n < 0) throw new Error(`Invalid --viewer-index "${v}".`);
        opts.viewerIndex = n;
        i++;
        break;
      }
      default:
        throw new Error(`Unknown option: ${a}. Run with --help for usage.`);
    }
  }

  // Default quickStart to true for auto (bot-vs-bot) modes
  const isAuto = opts.p1.startsWith('bot-') && opts.p2.startsWith('bot-');
  if (!argv.includes('--no-quick-start') && isAuto) {
    opts.quickStart = true;
  }

  return opts;
}

function isPlayerType(v: string): v is PlayerType {
  return v === 'human' || v === 'bot-random' || v === 'bot-heuristic';
}

function tsSlug(d: Date): string {
  return d.toISOString().replace(/[:.]/g, '-');
}

function parseTurn(turnText: string | null): number {
  if (!turnText) return 0;
  // Handles "T3"
  const m = turnText.match(/T(\d+)/);
  return m ? Number(m[1]) : 0;
}

function parsePhase(phaseText: string | null): string {
  if (!phaseText) return 'unknown';
  // phase-indicator now contains only the label (e.g. "Combat", "Deployment")
  return phaseText.trim() || 'unknown';
}

function pickRandomIndex(len: number): number {
  return Math.floor(Math.random() * len);
}

async function chooseRandomClickable(page: PageLike, selector: string): Promise<boolean> {
  const loc = page.locator(selector);
  const count = await loc.count();
  if (count === 0) {
    console.log(`[BOT] No elements for selector: ${selector}`);
    return false;
  }
  const idx = pickRandomIndex(count);
  console.log(`[BOT] Clicking ${selector} (index ${idx}/${count})`);
  await (loc.nth(idx) as { click: () => Promise<void> }).click();
  return true;
}

async function waitForLobbyReady(page: PageLike): Promise<void> {
  await page.locator('[data-testid="lobby-name-input"]').waitFor({
    state: 'visible',
    timeout: 30_000,
  });
  await page.locator('.lobby-status-card--ready').waitFor({
    state: 'visible',
    timeout: 30_000,
  });
}

async function gotoWithRetry(page: PageLike, url: string, attempts = 6): Promise<void> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const response = (await page.goto(url, {
        waitUntil: 'domcontentloaded',
        timeout: 30_000,
      })) as { status?: () => number } | undefined;
      const status = response?.status?.();
      if (status === undefined || status < 500) return;
      lastError = new Error(`HTTP ${status}`);
    } catch (error) {
      lastError = error;
    }
    await page.waitForTimeout(Math.min(1000 * 2 ** (attempt - 1), 8000));
  }
  throw lastError instanceof Error ? lastError : new Error(`unable to load ${url}`);
}

function parseWinnerName(outcomeText: string | null): string | undefined {
  if (!outcomeText) return undefined;
  const cleaned = outcomeText.trim();
  const winner = cleaned.match(/^(.*?)\s+Wins!?$/i);
  if (winner?.[1]) return winner[1].trim();
  if (/^You Win!?$/i.test(cleaned)) return 'You';
  return undefined;
}

function parseFinalLifepoints(
  lifepointsText: string | undefined,
): Record<string, number> | undefined {
  if (!lifepointsText) return undefined;

  const finalLifepoints: Record<string, number> = {};
  const namedPattern = /([^|:]+):\s*(-?\d+)\s*LP/g;
  let match: RegExpExecArray | null;
  while ((match = namedPattern.exec(lifepointsText))) {
    const name = match[1]?.trim();
    const value = Number(match[2]);
    if (name && Number.isFinite(value)) {
      finalLifepoints[name] = value;
    }
  }

  const perspectivePattern = /\b(Your|Opponent)\s+LP:\s*(-?\d+)/gi;
  while ((match = perspectivePattern.exec(lifepointsText))) {
    const name = match[1]?.trim();
    const value = Number(match[2]);
    if (name && Number.isFinite(value)) {
      finalLifepoints[name] = value;
    }
  }

  return Object.keys(finalLifepoints).length > 0 ? finalLifepoints : undefined;
}

async function readBrowserOutcome(page: PageLike): Promise<BrowserOutcomeDetails> {
  const outcomeText =
    (
      await page
        .locator('[data-testid="game-over-result"]')
        .textContent()
        .catch(() => null)
    )?.trim() || null;
  const summaries = (
    await page
      .locator('.lp-summary')
      .allTextContents()
      .catch(() => [])
  )
    .map((text) => text.trim())
    .filter(Boolean);
  const lifepointsText = summaries.find((text) =>
    /(?:\b(?:Your|Opponent)\s+LP:\s*-?\d+)|(?::\s*-?\d+\s*LP\b)/i.test(text),
  );
  const victorySummaryText = summaries.find((text) => text !== lifepointsText);

  return {
    outcomeText,
    winnerName: parseWinnerName(outcomeText),
    victorySummaryText,
    lifepointsText,
    finalLifepoints: parseFinalLifepoints(lifepointsText),
  };
}

async function runOne(
  baseSeed: number,
  opts: CliOptions,
  scenario: PlaythroughScenario,
): Promise<RunManifest> {
  let playwright: {
    chromium: { launch: (opts: { headless: boolean }) => Promise<unknown> };
  };
  try {
    playwright = (await import('playwright')) as typeof playwright;
  } catch {
    throw new Error('Missing dependency: playwright. Install with `pnpm add -D playwright`.');
  }

  const start = new Date();
  const runDir = join(
    opts.outDir,
    `${tsSlug(start)}_${baseSeed}_${scenario.damageMode}_lp${scenario.startingLifepoints}`,
  );
  const shotsDir = join(runDir, 'screenshots');
  await mkdir(shotsDir, { recursive: true });
  const qaRun = beginQaRun({
    tool: 'simulate-headless',
    runId: `headless-${tsSlug(start)}-${baseSeed}`,
    baseUrl: opts.baseUrl,
    seed: baseSeed,
    damageMode: scenario.damageMode,
    startingLifepoints: scenario.startingLifepoints,
    p1: scenario.p1,
    p2: scenario.p2,
    headed: opts.headed,
    scenarioPath: scenario.scenarioPath,
  });
  const qaRunId = qaRun.runId;
  let boundMatchId: string | undefined;

  const events: RunEvent[] = [];
  const logEvent = async (e: RunEvent) => {
    events.push(e);
    await appendFile(join(runDir, 'events.ndjson'), `${JSON.stringify(e)}\n`);
  };

  const browser = await playwright.chromium.launch({ headless: !opts.headed });
  const contextOptions = opts.mobile
    ? { viewport: { width: 390, height: 844 }, isMobile: true }
    : {};
  const contextA = await (browser as { newContext: (o?: unknown) => Promise<unknown> }).newContext(
    contextOptions,
  );
  const contextB = await (browser as { newContext: (o?: unknown) => Promise<unknown> }).newContext(
    contextOptions,
  );
  const contextS = await (browser as { newContext: (o?: unknown) => Promise<unknown> }).newContext(
    contextOptions,
  );

  const pageA = await (contextA as { newPage: () => Promise<PageLike> }).newPage();
  const pageB = await (contextB as { newPage: () => Promise<PageLike> }).newPage();
  const pageS = await (contextS as { newPage: () => Promise<PageLike> }).newPage();
  let activePage: PageLike | null = null;

  const consoleErrors: string[] = [];
  for (const [actor, p] of [
    ['A', pageA],
    ['B', pageB],
    ['S', pageS],
  ] as const) {
    p.on('console', (msg) => {
      const text = `[${actor}] [${msg.type()}] ${msg.text()} (${msg.location().url})`;
      // Guest playthroughs intentionally probe the session endpoint before
      // signing in; keep that expected 401 out of the failure aggregate.
      if (msg.type() === 'error' && /401 \(Unauthorized\).*\/api\/auth\/me/.test(text)) {
        return;
      }
      consoleErrors.push(text);
      if (msg.type() === 'error') {
        console.error(text);
      }
    });
    p.on('dialog', async (dialog) => {
      // Auto-accept any confirmation dialogs (forfeit, lethal pass)
      await (dialog as { accept: () => Promise<void> }).accept();
    });
  }

  let shotCount = 0;
  const screenshotFiles: string[] = [];
  const screenshot = async (label: string, pageOverride?: PageLike) => {
    const currentPage = pageOverride ?? activePage ?? pageS;
    const phaseText = await currentPage
      .locator('[data-testid="phase-indicator"]')
      .textContent()
      .catch(() => null);
    const turnText = await currentPage
      .locator('.phx-match-meta span')
      .first()
      .textContent()
      .catch(() => null);
    const turn = parseTurn(turnText);
    const phase = parsePhase(phaseText).replace(/\s+/g, '-').toLowerCase();
    const file = `t${String(turn).padStart(4, '0')}_${phase}_${String(++shotCount).padStart(4, '0')}_${label}.png`;
    const relativePath = join('screenshots', file);
    await currentPage.screenshot({
      path: join(runDir, relativePath),
      fullPage: true,
    });
    screenshotFiles.push(relativePath);
  };

  let actionCount = 0;
  let lastTurn = -1;
  let lastPhase = '';
  let lastActionCount = -1;
  let lastProgressAt = Date.now();
  let failureReason: FailureReason | undefined;
  let failureMessage: string | undefined;
  let outcomeText: string | null = null;
  let winnerName: string | undefined;
  let victorySummaryText: string | undefined;
  let lifepointsText: string | undefined;
  let finalLifepoints: Record<string, number> | undefined;

  try {
    await logEvent({
      at: new Date().toISOString(),
      type: 'state',
      detail: `start seed=${baseSeed}`,
    });

    const isSP =
      (scenario.p1 === 'human' && scenario.p2 !== 'human') ||
      (scenario.p1 !== 'human' && scenario.p2 !== 'human');

    const isRemote = !opts.baseUrl.includes('localhost') && !opts.baseUrl.includes('127.0.0.1');
    const urlWithSeed = isRemote ? opts.baseUrl : `${opts.baseUrl}/?seed=${baseSeed}`;

    await gotoWithRetry(pageA, withQaRunId(urlWithSeed, qaRunId, qaRun.traceparent));
    await waitForLobbyReady(pageA);
    await pageA.locator('[data-testid="lobby-name-input"]').fill('Bot A');

    // Ensure advanced options are open if we need to set damage mode or LP
    const advToggle = pageA.locator('[data-testid="advanced-options-toggle"]');
    const advPanel = pageA.locator('[data-testid="advanced-options-panel"]');
    if ((await advToggle.isVisible()) && !(await advPanel.isVisible())) {
      await advToggle.click();
      await advPanel.waitFor({ state: 'visible' });
    }

    await pageA.locator('[data-testid="lobby-damage-mode"]').selectOption(scenario.damageMode);
    await pageA
      .locator('[data-testid="lobby-starting-lp"]')
      .fill(String(scenario.startingLifepoints));
    await pageA.locator('[data-testid="lobby-starting-lp"]').dispatchEvent('change');

    await pageA.locator('[data-testid="lobby-name-input"]').fill('Bot A');
    await pageA.waitForTimeout(2000); // Allow React state to settle

    if (isSP) {
      // Single-player: click "Play vs Bot" button — server-side bot handles P2
      const botTestId =
        scenario.p2 === 'bot-heuristic' ? 'lobby-bot-btn-med' : 'lobby-bot-btn-easy';
      const btn = pageA.locator(`[data-testid="${botTestId}"]`);
      await btn.waitFor({ state: 'visible' });
      console.log(`[SIM] Clicking ${botTestId}...`);
      await btn.click({ force: true, delay: 100 });
      await pageA.waitForTimeout(2000);
      await screenshot('after-bot-click');
      console.log(`[SIM] Screenshot taken: after-bot-click`);
    } else {
      // PvP: create match, then have second browser join
      await pageA.locator('[data-testid="lobby-create-btn"]').click({ force: true });
      await pageA
        .locator('[data-testid="waiting-match-id"]')
        .waitFor({ state: 'visible', timeout: 20000 });
      const matchId = (
        await pageA.locator('[data-testid="waiting-match-id"]').textContent()
      )?.trim();
      if (!matchId) {
        throw new Error('match id not found on waiting screen');
      }
      boundMatchId = matchId;
      qaRun.bindMatch(matchId);

      await gotoWithRetry(pageB, withQaRunId(opts.baseUrl, qaRunId, qaRun.traceparent));
      await waitForLobbyReady(pageB);
      await pageB.locator('[data-testid="lobby-name-input"]').fill('Bot B');
      await pageB.locator('[data-testid="lobby-join-input"]').fill(matchId);
      await pageB.locator('[data-testid="lobby-join-btn"]').click();

      await gotoWithRetry(
        pageS,
        withQaRunId(`${opts.baseUrl}/?watch=${matchId}`, qaRunId, qaRun.traceparent),
      );
    }
    const observerPage = isSP ? pageA : pageS;
    await observerPage
      .locator('[data-testid="game-layout"]')
      .waitFor({ state: 'visible', timeout: 30000 });
    await screenshot('start');

    while (true) {
      if (Date.now() - start.getTime() > opts.maxRuntimeMs) {
        failureReason = 'timeout';
        failureMessage = `wall-clock limit exceeded (${opts.maxRuntimeMs}ms)`;
        break;
      }
      if (
        await observerPage
          .locator('[data-testid="game-over"]')
          .isVisible()
          .catch(() => false)
      ) {
        await observerPage
          .locator('[data-testid="game-over-result"]')
          .waitFor({ state: 'visible', timeout: 5000 })
          .catch(() => {});
        const outcome = await readBrowserOutcome(observerPage);
        outcomeText = outcome.outcomeText;
        winnerName = outcome.winnerName;
        victorySummaryText = outcome.victorySummaryText;
        lifepointsText = outcome.lifepointsText;
        finalLifepoints = outcome.finalLifepoints;
        await screenshot('game-over', observerPage);
        break;
      }

      const currentPage = activePage ?? observerPage;
      const phaseText = await currentPage.locator('[data-testid="phase-indicator"]').textContent();
      const turnText = await currentPage
        .locator('.phx-match-meta span')
        .first()
        .textContent()
        .catch(() => null);
      const turn = parseTurn(turnText);
      const phase = parsePhase(phaseText);

      // A terminal phase can arrive before the game-over panel becomes
      // visible. Treat it as a completed run and never ask the action loop to
      // find a playable control in a terminated board.
      if (/TERMINATED|GAMEOVER/i.test(phase)) {
        await observerPage
          .locator('[data-testid="game-over-result"]')
          .waitFor({ state: 'visible', timeout: 5000 })
          .catch(() => {});
        const outcome = await readBrowserOutcome(observerPage);
        outcomeText = outcome.outcomeText;
        winnerName = outcome.winnerName;
        victorySummaryText = outcome.victorySummaryText;
        lifepointsText = outcome.lifepointsText;
        finalLifepoints = outcome.finalLifepoints;
        await screenshot('game-over', observerPage);
        break;
      }

      if (turn > opts.maxTurns) {
        failureReason = 'timeout';
        failureMessage = `max turns exceeded (${opts.maxTurns})`;
        break;
      }

      if (turn !== lastTurn || phase !== lastPhase || actionCount !== lastActionCount) {
        lastTurn = turn;
        lastPhase = phase;
        lastActionCount = actionCount;
        lastProgressAt = Date.now();
        qaRun.annotate('qa.phase', { 'game.phase': phase, 'game.turn': turn });
        await logEvent({
          at: new Date().toISOString(),
          type: 'state',
          detail: `turn=${turn} phase=${phase} actions=${actionCount}`,
        });
        if (opts.screenshotMode === 'turn' || opts.screenshotMode === 'phase') {
          await screenshot('state-change');
        }
      } else if (Date.now() - lastProgressAt > opts.maxIdleMs) {
        failureReason = 'stalled';
        const diagnostics = await Promise.all(
          (
            [
              ['A', pageA],
              ['B', pageB],
              ['S', pageS],
            ] as const
          ).map(async ([actor, page]) => {
            const turnIndicator = await page
              .locator('[data-testid="turn-indicator"]')
              .textContent()
              .catch(() => '');
            const actionButtons = await page
              .locator('button:not([disabled])')
              .count()
              .catch(() => 0);
            return `${actor}{turn=${(turnIndicator ?? '').trim() || 'unknown'},buttons=${actionButtons}}`;
          }),
        );
        failureMessage = `no visible progress for ${opts.maxIdleMs}ms (${diagnostics.join(' ')})`;
        await logEvent({
          at: new Date().toISOString(),
          type: 'error',
          detail: `stalled diagnostics ${failureMessage}`,
        });
        qaRun.recordPattern(
          'stalled_run',
          { 'game.phase': phase, 'game.turn': turn },
          SeverityNumber.WARN,
          'WARN',
        );
        break;
      }

      if (isSP) {
        // SP mode: only P1 (pageA) takes actions; server bot handles P2
        const turnA = await pageA
          .locator('[data-testid="turn-indicator"]')
          .textContent()
          .catch(() => '');
        const isDeployment = phase === 'DeploymentPhase';
        activePage = /your.turn|reinforce/i.test(turnA ?? '') ? pageA : null;
      } else {
        // PvP mode: check both players
        const turnA = await pageA
          .locator('[data-testid="turn-indicator"]')
          .textContent()
          .catch(() => '');
        const turnB = await pageB
          .locator('[data-testid="turn-indicator"]')
          .textContent()
          .catch(() => '');
        activePage = /your.turn|reinforce/i.test(turnA ?? '')
          ? pageA
          : /your.turn|reinforce/i.test(turnB ?? '')
            ? pageB
            : null;
      }

      if (!activePage) {
        if (Date.now() - lastProgressAt > opts.maxIdleMs) {
          failureReason = 'stalled';
          const turnA = await pageA
            .locator('[data-testid="turn-indicator"]')
            .textContent()
            .catch(() => '');
          const turnB = await pageB
            .locator('[data-testid="turn-indicator"]')
            .textContent()
            .catch(() => '');
          failureMessage =
            `no active player for ${opts.maxIdleMs}ms ` +
            `(A=${(turnA ?? '').trim() || 'unknown'} B=${(turnB ?? '').trim() || 'unknown'})`;
          await logEvent({
            at: new Date().toISOString(),
            type: 'error',
            detail: `stalled diagnostics ${failureMessage}`,
          });
          break;
        }
        await observerPage.waitForTimeout(100);
        continue;
      }

      const targetAction = scenario.fileData?.actions[actionCount] ?? null;
      let success = false;
      let retryCount = 0;
      const maxRetries = opts.maxActionRetries || 6;
      const actionDeadline = Date.now() + Math.min(opts.maxIdleMs, 15_000);

      while (!success && retryCount < maxRetries) {
        if (Date.now() >= actionDeadline) break;
        // 1. Check for UI Error Banners (Action Rejection or Disconnect)
        const errorBanner = await activePage.$('.error-banner');
        if (errorBanner) {
          const errorMsg = await errorBanner.innerText();
          console.log(`[sim] UI ERROR DETECTED: ${errorMsg}`);
          // Auto-clear transient errors
          await activePage.click('.error-close').catch(() => {});
          await activePage.waitForTimeout(1000);

          if (errorMsg.includes('Not connected')) {
            console.log('[sim] Connection lost. Waiting for auto-reconnect...');
            await activePage.waitForTimeout(3000);
            retryCount++;
            continue;
          }
        }

        // Re-poll phase from the DOM to avoid race conditions (server state changed since loop start)
        const currentPhase =
          (await activePage
            .locator('[data-testid="game-layout"]')
            .getAttribute('data-phase')
            .catch(() => phase)) || phase;

        if (targetAction) {
          // Drive the specific action from the scenario file
          if (targetAction.type === 'pass' || targetAction.type === 'system:init') {
            success = await activePage
              .locator('[data-testid="combat-pass-btn"], [data-testid="combat-skip-reinforce-btn"]')
              .click()
              .then(() => true)
              .catch(() => false);
            if (!success) {
              // Sometimes it's init phase, which doesn't really have a pass btn, just wait
              success = true;
            }
          } else if (targetAction.type === 'deploy') {
            await activePage
              .locator(`[data-cardid="${targetAction.cardId}"]`)
              .click()
              .catch(() => {});
            success = await activePage
              .locator(
                `[data-testid^="player-cell-"][data-testid$="-c${targetAction.column}"].valid-target`,
              )
              .click()
              .then(() => true)
              .catch(() => false);
          } else if (targetAction.type === 'attack') {
            await activePage
              .locator(`[data-testid="player-cell-r0-c${targetAction.attackingColumn}"]`)
              .click()
              .catch(() => {});
            success = await activePage
              .locator(
                `[data-testid="opp-cell-r0-c${targetAction.defendingColumn}"].valid-target, [data-testid="opp-cell-r1-c${targetAction.defendingColumn}"].valid-target`,
              )
              .click()
              .then(() => true)
              .catch(() => false);
          }
        } else if (/DEPLOYMENT/i.test(currentPhase)) {
          const pickedCard = await chooseRandomClickable(
            activePage,
            '[data-testid^="hand-card-"].playable',
          );
          if (pickedCard) {
            success = await chooseRandomClickable(
              activePage,
              '[data-testid="player-battlefield"] .bf-cell.valid-target',
            );
          }
        } else if (/COMBAT|AttackPhase/i.test(currentPhase)) {
          const pickedAttacker = await chooseRandomClickable(
            activePage,
            '[data-testid^="player-cell-r0-"].attack-playable',
          );
          if (pickedAttacker) {
            success = await chooseRandomClickable(
              activePage,
              '[data-testid="opponent-battlefield"] .bf-cell.valid-target',
            );
            if (!success) {
              // Try clicking the pass/skip button if no valid targets exist but we thought we could attack
              success = await activePage
                .locator(
                  '[data-testid="combat-pass-btn"], [data-testid="combat-skip-reinforce-btn"]',
                )
                .click()
                .then(() => true)
                .catch(() => false);
            }
          }
        } else if (/Reinforce/i.test(currentPhase)) {
          const pickedCard = await chooseRandomClickable(
            activePage,
            '[data-testid^="hand-card-"].reinforce-playable',
          );
          if (pickedCard) {
            // After selecting card, click the reinforcement column target cell
            success = await chooseRandomClickable(
              activePage,
              '.bf-cell.reinforce-col.valid-target',
            );
          }
        }

        if (!success) {
          retryCount++;
          if (retryCount < maxRetries) {
            await activePage.waitForTimeout(500);
          }
        }
      }

      if (success) {
        // Allow UI to catch up with server state after a successful action
        await activePage.waitForTimeout(800);
      } else {
        // If we are just waiting for a turn, don't fail yet
        const turnIndicator = await activePage
          .locator('[data-testid="turn-indicator"]')
          .textContent()
          .catch(() => '');
        const isWaiting = /opponent thinking/i.test(turnIndicator);

        if (isWaiting) {
          await observerPage.waitForTimeout(500);
          continue;
        }

        failureReason = 'selector_error';
        failureMessage = `failed action in phase=${phase} after ${maxRetries} retries`;
        break;
      }

      actionCount++;
      qaRun.annotate('qa.action', {
        'game.phase': phase,
        'game.turn': turn,
      });
      await logEvent({
        at: new Date().toISOString(),
        type: 'action',
        detail: `turn=${turn} phase=${phase}`,
      });
      if (opts.screenshotMode === 'action') {
        await screenshot('action');
      }
      await pageS.waitForTimeout(80);
    }
  } catch (err) {
    failureReason = failureReason ?? 'runtime_error';
    failureMessage = failureMessage ?? (err instanceof Error ? err.message : String(err));
    qaRun.recordPattern(
      'runtime_error',
      { 'qa.failure_message': failureMessage },
      SeverityNumber.ERROR,
      'ERROR',
    );
    await logEvent({ at: new Date().toISOString(), type: 'error', detail: failureMessage });
  } finally {
    if (failureReason) {
      await screenshot('failure-final').catch(() => undefined);
      await writeFile(join(runDir, 'console-errors.log'), `${consoleErrors.join('\n')}\n`);
    }
    let stateHistory: unknown[] = [];
    try {
      const targetPage = pageS ? pageS : pageA;
      stateHistory = await targetPage.evaluate(
        () => (window as Window & { stateHistory?: unknown[] }).stateHistory || [],
      );
    } catch (err) {
      console.error('Failed to retrieve stateHistory:', err);
    }
    if (stateHistory.length > 0) {
      await writeFile(
        join(runDir, 'replay_frames.json'),
        `${JSON.stringify(stateHistory, null, 2)}\n`,
      );
    }
    await (browser as { close: () => Promise<void> }).close();
  }

  const end = new Date();
  const manifest: RunManifest = {
    seed: baseSeed,
    startAt: start.toISOString(),
    endAt: end.toISOString(),
    durationMs: end.getTime() - start.getTime(),
    baseUrl: opts.baseUrl,
    damageMode: scenario.damageMode,
    startingLifepoints: scenario.startingLifepoints,
    status: failureReason ? 'failure' : 'success',
    failureReason,
    failureMessage,
    turnCount: lastTurn < 0 ? 0 : lastTurn,
    actionCount,
    screenshotCount: shotCount,
    screenshots: screenshotFiles,
    outcomeText,
    winnerName,
    victorySummaryText,
    lifepointsText,
    finalLifepoints,
    screenshotMode: opts.screenshotMode,
    p1: scenario.p1,
    p2: scenario.p2,
    qaRunId,
    matchId: boundMatchId,
  };
  await writeFile(join(runDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  await writeCanonicalRunEvidence(runDir, manifest, events);
  qaRun.finish({
    status: manifest.status,
    durationMs: manifest.durationMs,
    turnCount: manifest.turnCount,
    actionCount: manifest.actionCount,
    failureReason: manifest.failureReason,
    failureMessage: manifest.failureMessage,
    outcomeText: manifest.outcomeText,
  });
  return manifest;
}

/**
 * Bot-vs-Bot: pure engine loop, no browser needed.
 * Imports the engine directly and alternates computeBotAction calls.
 */
async function runBotVsBot(
  baseSeed: number,
  opts: CliOptions,
  scenario: PlaythroughScenario,
): Promise<RunManifest> {
  const { createInitialState, applyAction, computeBotAction } =
    await import('../../engine/src/index.js');
  const { computeStateHash } = await import('../../shared/src/hash.js');
  const { projectGameState } = await import('../../server/src/utils/projection.js');

  const start = new Date();
  const runDir = join(
    opts.outDir,
    `${tsSlug(start)}_${baseSeed}_${scenario.damageMode}_lp${scenario.startingLifepoints}_auto`,
  );
  await mkdir(runDir, { recursive: true });

  const events: RunEvent[] = [];
  const logEvent = async (e: RunEvent) => {
    events.push(e);
    await appendFile(join(runDir, 'events.ndjson'), `${JSON.stringify(e)}\n`);
  };

  const autoMatchId = `qa-auto-${baseSeed}`;
  const qaRun = beginQaRun({
    tool: 'simulate-headless',
    runId: `headless-auto-${tsSlug(start)}-${baseSeed}`,
    baseUrl: opts.baseUrl,
    seed: baseSeed,
    damageMode: scenario.damageMode,
    startingLifepoints: scenario.startingLifepoints,
    p1: scenario.p1,
    p2: scenario.p2,
    scenarioPath: scenario.scenarioPath,
  });
  const qaRunId = qaRun.runId;
  qaRun.bindMatch(autoMatchId);

  const p1Strategy = scenario.p1 === 'bot-heuristic' ? 'heuristic' : 'random';
  const p2Strategy = scenario.p2 === 'bot-heuristic' ? 'heuristic' : 'random';

  const applyOptions = {
    hashFn: (s: unknown) => computeStateHash(s),
    allowSystemInit: true,
  };

  const initialState = createInitialState({
    matchId: autoMatchId,
    players: [
      { id: 'bot-p1', name: `Bot-${p1Strategy}` },
      { id: 'bot-p2', name: `Bot-${p2Strategy}` },
    ],
    rngSeed: baseSeed,
    gameOptions: {
      damageMode: scenario.damageMode,
      startingLifepoints: scenario.startingLifepoints,
      classicDeployment: true,
      quickStart: opts.quickStart,
    },
  });

  await logEvent({
    at: new Date().toISOString(),
    type: 'state',
    detail: `start seed=${baseSeed}`,
  });

  // Transition from StartTurn to first actionable phase via system:init
  let state = applyAction(
    initialState,
    {
      type: 'system:init',
      timestamp: new Date().toISOString(),
    },
    applyOptions,
  );

  let actionCount = 0;
  let failureReason: FailureReason | undefined;
  let failureMessage: string | undefined;
  let outcomeText: string | null = null;
  let winnerName: string | undefined;
  let victorySummaryText: string | undefined;
  let lifepointsText: string | undefined;
  let finalLifepoints: Record<string, number> | undefined;

  const replayFrames = [];
  replayFrames.push(projectGameState(state, opts.viewerIndex).state);

  try {
    while (state.phase !== 'gameOver') {
      if (state.turnNumber > opts.maxTurns) {
        failureReason = 'timeout';
        failureMessage = `max turns exceeded (${opts.maxTurns})`;
        qaRun.recordPattern(
          'timeout',
          { 'game.turn': state.turnNumber },
          SeverityNumber.WARN,
          'WARN',
        );
        break;
      }

      const activeIdx = state.activePlayerIndex as 0 | 1;
      const strategy = activeIdx === 0 ? p1Strategy : p2Strategy;
      const turnSeed = baseSeed + state.turnNumber + activeIdx;
      const action = computeBotAction(state, activeIdx, {
        strategy: strategy as 'random' | 'heuristic',
        seed: turnSeed,
      });

      const scenarioActions = scenario.fileData?.actions ?? null;
      if (scenarioActions && actionCount < scenarioActions.length) {
        const expected = scenarioActions[actionCount]!;
        if (expected.type !== action.type) {
          throw new Error(
            `Scenario divergence at action ${actionCount}: expected ${expected.type}, got ${action.type}`,
          );
        }
      }

      state = applyAction(state, action, applyOptions);
      replayFrames.push(projectGameState(state, opts.viewerIndex).state);
      actionCount++;
      qaRun.annotate('qa.action', {
        'action.type': action.type,
        'game.turn': state.turnNumber,
      });
      await logEvent({
        at: new Date().toISOString(),
        type: 'action',
        detail: `turn=${state.turnNumber} phase=${state.phase} type=${action.type}`,
      });
    }

    if (state.phase === 'gameOver') {
      const outcome = state.outcome as { winnerIndex?: number; victoryType?: string } | undefined;
      winnerName =
        outcome?.winnerIndex !== undefined
          ? (state.players[outcome.winnerIndex]?.player.name ?? `Player ${outcome.winnerIndex + 1}`)
          : undefined;
      outcomeText =
        outcome?.winnerIndex !== undefined
          ? `Player ${outcome.winnerIndex + 1} wins (${outcome.victoryType})`
          : 'Draw';
      victorySummaryText =
        outcome?.winnerIndex !== undefined
          ? `${outcome.victoryType} on turn ${state.outcome?.turnNumber ?? state.turnNumber}`
          : undefined;
      lifepointsText = state.players
        .map((player) => `${player.player.name}: ${player.lifepoints} LP`)
        .join(' | ');
      finalLifepoints = Object.fromEntries(
        state.players.map((player) => [player.player.name, player.lifepoints]),
      );

      const expectedHash = scenario.fileData?.finalStateHash ?? null;
      const lastTx = state.transactionLog?.at(-1) as { stateHashAfter?: string } | undefined;
      if (expectedHash && lastTx?.stateHashAfter && lastTx.stateHashAfter !== expectedHash) {
        failureReason = 'runtime_error';
        failureMessage = `Hash mismatch! expected ${expectedHash}, got ${lastTx.stateHashAfter}`;
        outcomeText = 'Hash Mismatch';
      }
    }
  } catch (err) {
    failureReason = 'runtime_error';
    failureMessage = err instanceof Error ? err.message : String(err);
    qaRun.recordPattern(
      'runtime_error',
      { 'qa.failure_message': failureMessage },
      SeverityNumber.ERROR,
      'ERROR',
    );
    await logEvent({ at: new Date().toISOString(), type: 'error', detail: failureMessage });
  }

  const end = new Date();
  const manifest: RunManifest = {
    seed: baseSeed,
    startAt: start.toISOString(),
    endAt: end.toISOString(),
    durationMs: end.getTime() - start.getTime(),
    baseUrl: opts.baseUrl,
    damageMode: scenario.damageMode,
    startingLifepoints: scenario.startingLifepoints,
    status: failureReason ? 'failure' : 'success',
    failureReason,
    failureMessage,
    turnCount: state.turnNumber,
    actionCount,
    screenshotCount: 0,
    screenshots: [],
    outcomeText,
    winnerName,
    victorySummaryText,
    lifepointsText,
    finalLifepoints,
    screenshotMode: opts.screenshotMode,
    p1: scenario.p1,
    p2: scenario.p2,
    qaRunId,
    matchId: autoMatchId,
  };
  await writeFile(join(runDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  await writeFile(join(runDir, 'replay_frames.json'), `${JSON.stringify(replayFrames, null, 2)}\n`);
  await writeCanonicalRunEvidence(runDir, manifest, events);
  qaRun.finish({
    status: manifest.status,
    durationMs: manifest.durationMs,
    turnCount: manifest.turnCount,
    actionCount: manifest.actionCount,
    failureReason: manifest.failureReason,
    failureMessage: manifest.failureMessage,
    outcomeText: manifest.outcomeText,
  });
  return manifest;
}

async function checkPortReachable(url: string): Promise<void> {
  const parsed = new URL(url);
  const host = parsed.hostname;
  const port = Number(parsed.port) || (parsed.protocol === 'https:' ? 443 : 80);

  return new Promise((resolve, reject) => {
    const socket = createConnection({ host, port }, () => {
      socket.destroy();
      resolve();
    });
    socket.setTimeout(3000);
    socket.on('timeout', () => {
      socket.destroy();
      reject(
        new Error(
          `Port ${port} on ${host} is not reachable (timeout).\n` +
            `Is the dev server running? Try: pnpm dev:server`,
        ),
      );
    });
    socket.on('error', (err: NodeJS.ErrnoException) => {
      socket.destroy();
      if (err.code === 'ECONNREFUSED') {
        reject(
          new Error(
            `Port ${port} on ${host} is not listening (ECONNREFUSED).\n` +
              `Is the dev server running? Try: pnpm dev:server`,
          ),
        );
      } else {
        reject(new Error(`Cannot reach ${host}:${port} — ${err.message}`));
      }
    });
  });
}

async function main() {
  try {
    const opts = parseArgs(process.argv.slice(2));
    if (!opts) return;

    const isAllAuto = opts.p1 !== 'human' && opts.p2 !== 'human';
    if (!isAllAuto) {
      await checkPortReachable(opts.baseUrl);
    }

    const seedStart = opts.seed ?? Math.floor(Date.now() % Number.MAX_SAFE_INTEGER);
    const scenarios: PlaythroughScenario[] = [];

    if (opts.scenarioPath) {
      const data = await loadScenario(opts.scenarioPath);
      scenarios.push({
        damageMode: data.damageMode,
        startingLifepoints: data.startingLifepoints,
        p1: data.p1,
        p2: data.p2,
        scenarioPath: opts.scenarioPath,
        fileData: data,
      });
      opts.batch = 1;
      opts.seed = data.seed;
      opts.damageModes = [data.damageMode];
      opts.startingLifepoints = [data.startingLifepoints];
    } else {
      for (const damageMode of opts.damageModes) {
        for (const startingLifepoints of opts.startingLifepoints) {
          scenarios.push({ damageMode, startingLifepoints, p1: opts.p1, p2: opts.p2 });
        }
      }
    }

    await mkdir(opts.outDir, { recursive: true });
    const manifests: RunManifest[] = [];
    let seedOffset = 0;

    for (const scenario of scenarios) {
      const modeLabel =
        scenario.p1 !== 'human' && scenario.p2 !== 'human'
          ? `auto(${scenario.p1}×${scenario.p2})`
          : scenario.p2 !== 'human'
            ? `sp(${scenario.p2})`
            : 'pvp';
      console.log(
        `Scenario start: ${modeLabel} mode=${scenario.damageMode} startingLP=${scenario.startingLifepoints} runs=${opts.batch}`,
      );
      for (let i = 0; i < opts.batch; i++) {
        const seed = seedStart + seedOffset;
        seedOffset++;
        const isAuto = scenario.p1 !== 'human' && scenario.p2 !== 'human' && !opts.headed;
        const manifest = isAuto
          ? await runBotVsBot(seed, opts, scenario)
          : await runOne(seed, opts, scenario);
        manifests.push(manifest);
        const status = manifest.status === 'success' ? 'PASS' : 'FAIL';
        console.log(
          `[${status}] ${modeLabel} mode=${manifest.damageMode} lp=${manifest.startingLifepoints} seed=${manifest.seed} turns=${manifest.turnCount} actions=${manifest.actionCount} duration=${manifest.durationMs}ms`,
        );
        if (manifest.failureReason) {
          console.log(`  reason=${manifest.failureReason} msg=${manifest.failureMessage ?? ''}`);
        }
      }
    }

    const success = manifests.filter((m) => m.status === 'success').length;
    const failedRuns = manifests
      .filter((m) => m.status === 'failure')
      .map(
        (m) =>
          `p1=${m.p1},p2=${m.p2},mode=${m.damageMode},lp=${m.startingLifepoints},seed=${m.seed}`,
      );
    const avgTurns = manifests.length
      ? Math.round(manifests.reduce((sum, m) => sum + m.turnCount, 0) / manifests.length)
      : 0;
    const avgActions = manifests.length
      ? Math.round(manifests.reduce((sum, m) => sum + m.actionCount, 0) / manifests.length)
      : 0;
    console.log(`Summary: ${success}/${manifests.length} succeeded, avgTurns=${avgTurns}`);
    console.log(`Summary: scenarios=${scenarios.length}, avgActions=${avgActions}`);
    for (const scenario of scenarios) {
      const scenarioRuns = manifests.filter(
        (m) =>
          m.damageMode === scenario.damageMode &&
          m.startingLifepoints === scenario.startingLifepoints,
      );
      const scenarioSuccess = scenarioRuns.filter((m) => m.status === 'success').length;
      const scenarioAvgTurns = scenarioRuns.length
        ? Math.round(scenarioRuns.reduce((sum, m) => sum + m.turnCount, 0) / scenarioRuns.length)
        : 0;
      console.log(
        `Scenario summary: mode=${scenario.damageMode} lp=${scenario.startingLifepoints} success=${scenarioSuccess}/${scenarioRuns.length} avgTurns=${scenarioAvgTurns}`,
      );
    }
    if (failedRuns.length > 0) {
      console.log(`Failed runs: ${failedRuns.join(' | ')}`);
      process.exitCode = 1;
    }
  } catch (err) {
    console.error('FATAL ERROR in simulation script:', err);
    process.exit(1);
  }
}

void main();
