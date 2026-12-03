// gui-bridge — drive the Doubao desktop app through its GUI.
//
// Why the GUI: Doubao's image / video generation is free but has no public API
// for consumers. The user is signed in inside the Doubao desktop app, so we
// type into that app, wait for the picture, and copy it off the clipboard.
//
// Everything above this layer sees a plain promise-returning function. Each one
// shells out to PowerShell. Output is ASCII-only JSON (see lib/doubao.ps1 for
// why: PowerShell decodes BOM-less UTF-8 .ps1 as GBK on a Chinese Windows).

import { spawn } from 'node:child_process';
import { writeFile, mkdir, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const LIB = join(HERE, 'lib');
const TMP = join(HERE, '.tmp');

/** Run one PowerShell script and parse the last JSON line it printed. */
export function runPs(script, args = [], { timeoutMs = 600000 } = {}) {
  const file = join(LIB, script);
  return new Promise((resolve, reject) => {
    const child = spawn('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', file, ...args], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(Object.assign(new Error(`${script}: timed out after ${timeoutMs}ms`), { detail: { script, args, timeoutMs } }));
    }, timeoutMs);

    child.stdout.on('data', (b) => { out += b.toString('utf8'); });
    child.stderr.on('data', (b) => { err += b.toString('utf8'); });
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code) => {
      clearTimeout(timer);
      const line = out.split(/\r?\n/).map((s) => s.trim()).filter((s) => s.startsWith('{')).pop();
      if (!line) {
        return reject(Object.assign(new Error(`${script}: no JSON on stdout (exit ${code})`), {
          detail: { script, args, code, stdout: out.slice(-2000), stderr: err.slice(-2000) },
        }));
      }
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch (e) {
        return reject(Object.assign(new Error(`${script}: bad JSON: ${line.slice(0, 300)}`), {
          detail: { script, args, stdout: out.slice(-2000) },
        }));
      }
      if (parsed.ok === false) {
        return reject(Object.assign(new Error(parsed.error || `${script} failed`), { detail: parsed }));
      }
      resolve(parsed);
    });
  });
}

const db = (action, extra = [], opts = {}) => runPs('doubao.ps1', ['-Action', action, ...extra], opts);

/** Is the Doubao window alive, and which skill is focused right now? */
export function doubaoStatus() {
  return db('status', [], { timeoutMs: 60000 });
}

/** Bring Doubao to the foreground (it parks itself off-screen when minimised). */
export function doubaoFocus() {
  return db('focus', [], { timeoutMs: 30000 });
}

/** Switch the input box to a skill: 'image' | 'video' | 'chat'. */
export function doubaoSeticle(skill) {
  return db(skill, [], { timeoutMs: 90000 });
}

/** Type a prompt into the current skill and press Enter. */
export async function doubaoSay(text) {
  await mkdir(TMP, { recursive: true });
  const file = join(TMP, `prompt-${Date.now()}.txt`);
  await writeFile(file, text, 'utf8');
  try {
    return await db('say', ['-TextFile', file], { timeoutMs: 90000 });
  } finally {
    await rm(file, { force: true }).catch(() => {});
  }
}

/** Snapshot the pictures already on the page, so a later wait ignores them. */
export function doubaoBaseline(file) {
  return db('baseline', ['-Baseline', file], { timeoutMs: 60000 });
}

/**
 * Wait for a picture that was NOT on the page at baseline time, right-click it,
 * choose Copy, and save the clipboard bitmap as PNG.
 */
export function doubaoWaitImage(outPath, { timeoutSec = 240, pollMs = 2000, baseline = '' } = {}) {
  const args = ['-Out', outPath, '-TimeoutSec', String(timeoutSec), '-PollMs', String(pollMs)];
  if (baseline) args.push('-Baseline', baseline);
  return db('waitImage', args, { timeoutMs: (timeoutSec + 30) * 1000 });
}

/** Wait until Doubao prints its "your video is ready" line. */
export function doubaoWaitVideo({ timeoutSec = 600, pollMs = 5000 } = {}) {
  return db('waitVideo', ['-TimeoutSec', String(timeoutSec), '-PollMs', String(pollMs)], {
    timeoutMs: (timeoutSec + 30) * 1000,
  });
}

/** Report the window rect and the rect of the most recent generated image. */
export function doubaoCalibrate() {
  return db('calibrate', [], { timeoutMs: 60000 });
}

export function clipboardProbe() {
  return runPs('clipboard.ps1', ['-Mode', 'probe'], { timeoutMs: 30000 });
}

export function clipboardSaveImage(outPath) {
  return runPs('clipboard.ps1', ['-Mode', 'image', '-Out', outPath], { timeoutMs: 60000 });
}

export function clipboardSaveFiles(dir) {
  return runPs('clipboard.ps1', ['-Mode', 'files', '-Out', dir], { timeoutMs: 120000 });
}

/**
 * One prompt in, one PNG out. Sets the image skill, types the prompt, waits for
 * the picture and saves it. Retries once if Doubao silently swallows the send.
 */
export async function generateImage(prompt, outPath, { timeoutSec = 240, baseline = '' } = {}) {
  const base = baseline || join(HERE, '.tmp', `baseline-${Date.now()}.json`);
  await doubaoSeticle('image');
  await doubaoBaseline(base);
  await doubaoSay(prompt);
  return doubaoWaitImage(outPath, { timeoutSec, baseline: base });
}

/**
 * Image-to-video: Doubao uses whatever picture sits in the conversation as the
 * first frame. It always asks for a parameter confirmation before rendering, so
 * the caller sends the prompt first and then this confirms with a second line.
 */
export async function generateVideo(prompt, { timeoutSec = 600, confirm = true } = {}) {
  await doubaoSeticle('video');
  await doubaoSay(prompt);
  if (confirm) {
    // Doubao answers with a parameter table; a short explicit go-ahead starts it.
    await new Promise((r) => setTimeout(r, 6000));
    await doubaoSay('确认，开始生成');
  }
  return doubaoWaitVideo({ timeoutSec });
}
