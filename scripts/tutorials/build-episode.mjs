/**
 * scripts/tutorials/build-episode.mjs
 *
 * Assembles a narrated, EBU R128 loudness-normalized YouTube MP4 + WebVTT captions
 * from `artifacts/tutorials/<ep-id>/footage.json` and `scripts/tutorials/narrations/<ep-id>.md`.
 *
 * Usage:
 *   pnpm tutorial:build ep-01-welcome-and-objective [--voice "Zoe (Premium)"]
 */

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';

const exec = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../..');

function formatVttTime(seconds) {
  const ms = Math.max(0, Math.round(seconds * 1000));
  const hrs = Math.floor(ms / 3_600_000);
  const mins = Math.floor((ms % 3_600_000) / 60_000);
  const secs = Math.floor((ms % 60_000) / 1000);
  const rem = ms % 1000;
  return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${String(rem).padStart(3, '0')}`;
}

function parseNarrationMd(markdown) {
  const pronunciation = {};
  let body = markdown;
  const fmMatch = markdown.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
  if (fmMatch) {
    body = fmMatch[2];
    const pronMatch = fmMatch[1].match(/pronunciation:\n((?:[ \t]+.+\n?)*)/);
    if (pronMatch) {
      for (const line of pronMatch[1].split('\n')) {
        const kv = line.match(/^\s+([^:]+):\s*(.+?)\s*$/);
        if (kv) pronunciation[kv[1].trim()] = kv[2].trim();
      }
    }
  }

  const cues = new Map();
  const parts = body.split(/<!--\s*cue:([a-z0-9-]+)\s*-->/i);
  for (let i = 1; i < parts.length; i += 2) {
    const id = parts[i].trim();
    const text = (parts[i + 1] ?? '').replace(/\s+/g, ' ').trim();
    if (id && text) cues.set(id, text);
  }
  return { pronunciation, cues };
}

function applyPronunciation(text, map) {
  let out = text;
  for (const [term, spoken] of Object.entries(map)) {
    const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(`\\b${escaped}\\b`, 'g'), spoken);
  }
  return out;
}

async function probeDuration(filePath) {
  const { stdout } = await exec('ffprobe', [
    '-v',
    'error',
    '-show_entries',
    'format=duration',
    '-of',
    'default=noprint_wrappers=1:nokey=1',
    filePath,
  ]);
  const parsed = Number.parseFloat(stdout.trim());
  return Number.isFinite(parsed) ? parsed : 0;
}

async function synthesizeSpeech(text, voice, outWavPath) {
  const aiffPath = `${outWavPath}.aiff`;
  try {
    await exec('say', ['-v', voice, '-o', aiffPath, text]);
  } catch {
    await exec('say', ['-o', aiffPath, text]);
  }
  await exec('ffmpeg', ['-y', '-i', aiffPath, '-ar', '48000', '-ac', '2', outWavPath]);
  await rm(aiffPath, { force: true });
}

async function main() {
  const argv = process.argv.slice(2).filter((a) => a !== '--');
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      voice: { type: 'string', default: process.env.PHALANX_TUTORIAL_VOICE ?? 'Zoe (Premium)' },
      'capture-dir': { type: 'string', default: 'artifacts/tutorials' },
      'output-dir': { type: 'string', default: 'output/video/rerecorded' },
      help: { type: 'boolean', default: false },
    },
  });

  const episodeId = positionals[0];
  if (values.help || !episodeId) {
    console.log('Usage: pnpm tutorial:build <episode-id> [--voice "Zoe (Premium)"]');
    process.exit(episodeId ? 0 : 1);
  }

  const artifactDir = resolve(repoRoot, values['capture-dir'], episodeId);
  const footagePath = join(artifactDir, 'footage.json');
  const narrationPath = resolve(here, 'narrations', `${episodeId}.md`);
  if (!existsSync(footagePath)) {
    throw new Error(`Missing ${footagePath} — run: pnpm tutorial:record ${episodeId}`);
  }
  if (!existsSync(narrationPath)) {
    throw new Error(`Missing narration file: ${narrationPath}`);
  }

  const footage = JSON.parse(await readFile(footagePath, 'utf8'));
  const { pronunciation, cues } = parseNarrationMd(await readFile(narrationPath, 'utf8'));
  const scenarioPath = resolve(here, 'scenarios', `${episodeId}.json`);
  const scenario = existsSync(scenarioPath) ? JSON.parse(await readFile(scenarioPath, 'utf8')) : {};
  const onScreenByCue = new Map(scenario.cues?.map(({ id, onScreen }) => [id, onScreen]));
  const workDir = join(artifactDir, 'build');
  const outDir = resolve(repoRoot, values['output-dir']);
  await rm(workDir, { recursive: true, force: true });
  await mkdir(workDir, { recursive: true });
  await mkdir(outDir, { recursive: true });

  const W = footage.outputResolution?.width ?? 1920;
  const H = footage.outputResolution?.height ?? 1080;
  const FPS = footage.fps ?? 30;
  const LEAD_SEC = 0.25;
  const TAIL_SEC = 0.45;

  const segPaths = [];
  const edit = [];
  const vttLines = ['WEBVTT', ''];
  let timeline = 0;

  for (let i = 0; i < footage.phases.length; i++) {
    const phase = footage.phases[i];
    const tag = String(i).padStart(2, '0');
    const rawText = cues.get(phase.phase);
    if (!rawText) throw new Error(`No narration for recorded cue ${phase.phase}`);
    const spoken = applyPronunciation(rawText, pronunciation);

    const wavPath = join(workDir, `speech-${tag}.wav`);
    await synthesizeSpeech(spoken, values.voice, wavPath);
    const speechSec = await probeDuration(wavPath);

    const clipStart = Math.max(0, (phase.startMs ?? 0) / 1000);
    const clipDur = Math.max(0.5, ((phase.endMs ?? phase.startMs + 2500) - phase.startMs) / 1000);
    const targetDur = Math.max(clipDur, LEAD_SEC + speechSec + TAIL_SEC);
    const padTail = Math.max(0, targetDur - clipDur + 0.1);

    const segPath = join(workDir, `seg-${tag}.mp4`);
    const base = `fps=${FPS},tpad=stop_mode=clone:stop_duration=${padTail.toFixed(2)}`;
    const focus = phase.focus;
    const crop = focus ? `crop=${focus.width}:${focus.height}:${focus.x}:${focus.y},` : '';
    // Preserve the desktop composition behind a sharp, cue-specific foreground.
    // Cap its height to leave space for captions and Shorts controls.
    const fit = `scale=${W - 96}:${Math.round(H * 0.61)}:force_original_aspect_ratio=decrease`;
    const place = 'overlay=(W-w)/2:(H-h)*0.42';
    const focusAt = Math.max(0, ((phase.resultMs ?? phase.startMs) - phase.startMs) / 1000);
    const useContext = Boolean(focus) && phase.framing !== 'focus' && focusAt > 0.4;
    const onScreen = onScreenByCue.get(phase.phase);
    let titleFilter = '';
    if (onScreen && footage.format === '9:16') {
      const titleFile = `title-${tag}.txt`;
      await writeFile(join(workDir, titleFile), onScreen);
      titleFilter =
        `,drawtext=font=Helvetica:textfile=${titleFile}:expansion=none:` +
        'fontsize=62:fontcolor=white:x=(w-tw)/2:y=142:box=1:boxborderw=20:boxcolor=0x111722';
    }
    const portrait = [
      `[0:v]${base},split=${useContext ? '3[background][foreground][wide]' : '2[background][foreground]'}`,
      `[background]scale=270:480:force_original_aspect_ratio=increase,crop=270:480,boxblur=15:2,eq=brightness=-0.22,scale=${W}:${H}[bg]`,
      `[foreground]${crop}${fit}[fg]`,
      ...(useContext
        ? [
            `[wide]${fit}[context]`,
            `[bg][context]${place}:enable='lt(t,${focusAt.toFixed(3)})'[framed]`,
            `[framed][fg]${place}:enable='gte(t,${focusAt.toFixed(3)})',setsar=1,format=yuv420p${titleFilter}`,
          ]
        : [`[bg][fg]${place},setsar=1,format=yuv420p${titleFilter}`]),
    ];
    const videoFilter =
      footage.format === '9:16'
        ? ['-filter_complex', portrait.join(';')]
        : [
            '-vf',
            [
              base,
              `scale=${W}:${H}:force_original_aspect_ratio=decrease`,
              `pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:color=#0b1020`,
              'setsar=1,format=yuv420p',
            ].join(','),
          ];
    const af = `adelay=${Math.round(LEAD_SEC * 1000)}|${Math.round(LEAD_SEC * 1000)},apad=whole_dur=${targetDur.toFixed(3)}`;

    await exec(
      'ffmpeg',
      [
        '-y',
        '-ss',
        clipStart.toFixed(3),
        '-t',
        clipDur.toFixed(3),
        '-i',
        footage.file,
        '-i',
        wavPath,
        ...videoFilter,
        '-af',
        af,
        '-t',
        targetDur.toFixed(3),
        '-c:v',
        'libx264',
        '-preset',
        'veryfast',
        '-crf',
        '20',
        '-pix_fmt',
        'yuv420p',
        '-g',
        String(FPS),
        '-bf',
        '0',
        '-video_track_timescale',
        '90000',
        '-x264-params',
        'repeat-headers=1',
        '-c:a',
        'aac',
        '-b:a',
        '192k',
        '-ar',
        '48000',
        '-ac',
        '2',
        segPath,
      ],
      { cwd: workDir },
    );

    segPaths.push(segPath);
    vttLines.push(
      String(i + 1),
      `${formatVttTime(timeline + LEAD_SEC)} --> ${formatVttTime(timeline + LEAD_SEC + speechSec)}`,
      rawText,
      '',
    );
    edit.push({
      cue: phase.phase,
      label: phase.label,
      startMs: Math.round(timeline * 1000),
      endMs: Math.round((timeline + targetDur) * 1000),
      source: { startMs: phase.startMs, resultMs: phase.resultMs, endMs: phase.endMs },
      focus: phase.focus,
    });
    timeline += targetDur;
  }

  const concatList = join(workDir, 'concat.txt');
  await writeFile(
    concatList,
    segPaths.map((p) => `file '${p.replace(/'/g, "'\\''")}'`).join('\n') + '\n',
  );

  const rawConcat = join(workDir, 'concat.mp4');
  await exec('ffmpeg', [
    '-y',
    '-f',
    'concat',
    '-safe',
    '0',
    '-i',
    concatList,
    '-c',
    'copy',
    rawConcat,
  ]);

  const finalMp4 = join(outDir, `${episodeId}.mp4`);
  const finalVtt = join(outDir, `${episodeId}.vtt`);
  const finalTxt = join(outDir, `${episodeId}.txt`);
  await exec('ffmpeg', [
    '-y',
    '-i',
    rawConcat,
    '-c:v',
    'libx264',
    '-preset',
    'veryfast',
    '-crf',
    '20',
    '-pix_fmt',
    'yuv420p',
    '-af',
    'loudnorm=I=-16:TP=-1.5:LRA=11',
    '-c:a',
    'aac',
    '-b:a',
    '192k',
    '-map_metadata',
    '-1',
    '-movflags',
    '+faststart',
    finalMp4,
  ]);
  await writeFile(finalVtt, vttLines.join('\n'));
  const transcriptLines = footage.phases.map((phase) => cues.get(phase.phase)).filter(Boolean);
  await writeFile(finalTxt, transcriptLines.join('\n\n') + '\n');

  await writeFile(join(outDir, `${episodeId}.edit.json`), JSON.stringify(edit, null, 2) + '\n');
  const finalDur = await probeDuration(finalMp4);
  console.log(
    `✅ Built ${episodeId}: ${finalMp4} (${W}x${H}, ${finalDur.toFixed(1)}s, ${footage.phases.length} captions -> ${finalVtt})`,
  );
}

await main();
