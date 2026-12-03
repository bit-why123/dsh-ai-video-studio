/**
 * 媒体落地 + FFmpeg 剪辑。
 *
 * 分工：provider 只管把 URL 或 base64 交回来，这个模块负责变成磁盘上的
 * 真实文件，并且用 FFmpeg 把「各镜头的视频」拼成「一条能发出去的片子」。
 *
 * 关键点（都是踩过的坑）：
 *   - 不同模型出的分辨率/帧率不一样，直接 concat 会花屏或音画不同步，
 *     所以每个片段先统一 scale+pad+fps+去音轨再拼。
 *   - concat demuxer 要求所有片段编码参数完全一致，因此先规整再拼。
 *   - 找不到 ffmpeg 时给出明确提示，不要假装成功。
 *
 * @module dsh-ai-video-studio/media
 */
import { createWriteStream } from 'node:fs';
import { mkdir, writeFile, readdir } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';

export class MediaError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'MediaError';
    this.code = code;
  }
}

/* ------------------------------------------------------------------ */
/* 下载 / 落盘                                                          */
/* ------------------------------------------------------------------ */

/**
 * 把 provider 返回的产物落成文件。支持三种形态：
 *   - { kind: 'url', url }            直接下载
 *   - { kind: 'buffer', buffer, mime } 已解码的二进制
 *   - 纯字符串                        当作 URL
 */
export async function materialize(item, targetFile, { signal, timeoutMs = 18e4 } = {}) {
  await mkdir(path.dirname(targetFile), { recursive: true });
  if (Buffer.isBuffer(item?.buffer)) {
    await writeFile(targetFile, item.buffer);
    return targetFile;
  }
  const url = typeof item === 'string' ? item : item?.url;
  if (!url) throw new MediaError('BAD_ITEM', `无法落盘，产物既没有 url 也没有 buffer：${JSON.stringify(item).slice(0, 200)}`);
  if (url.startsWith('file://')) {
    const { fileURLToPath } = await import('node:url');
    const { copyFile } = await import('node:fs/promises');
    await copyFile(fileURLToPath(url), targetFile);
    return targetFile;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('timeout')), timeoutMs);
  signal?.addEventListener('abort', () => controller.abort(signal.reason), { once: true });
  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) throw new MediaError('DOWNLOAD_FAILED', `下载失败 ${response.status}：${url.slice(0, 120)}`);
    if (!response.body) throw new MediaError('DOWNLOAD_FAILED', `下载没有响应体：${url.slice(0, 120)}`);
    await pipeline(Readable.fromWeb(response.body), createWriteStream(targetFile));
    return targetFile;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * WorkBuddy 工具返回的是 `workbuddy://<abs path>` 形式的引用。把这类引用
 * 还原成本地路径，好让上层当成普通文件处理。
 */
export function normalizeLocalRef(ref) {
  if (typeof ref !== 'string') return undefined;
  if (ref.startsWith('workbuddy://')) {
    const rest = ref.slice('workbuddy://'.length);
    return rest.startsWith('/') ? rest : `/${rest}`;
  }
  return undefined;
}

/** 从工具返回值里挖出所有文件引用（图或视频）。 */
export function extractRefs(value, seen = new Set()) {
  const out = [];
  const walk = (node) => {
    if (node === null || node === undefined) return;
    if (typeof node === 'string') {
      const local = normalizeLocalRef(node);
      if (local && !seen.has(local)) {
        seen.add(local);
        out.push(local);
      }
      return;
    }
    if (Array.isArray(node)) {
      for (const child of node) walk(child);
      return;
    }
    if (typeof node === 'object') {
      for (const child of Object.values(node)) walk(child);
    }
  };
  walk(value);
  return out;
}

/* ------------------------------------------------------------------ */
/* FFmpeg                                                              */
/* ------------------------------------------------------------------ */

let ffmpegProbe;

/** 便携版 ffmpeg 的落地位置：插件数据目录，不污染系统 PATH。 */
export function localFFmpegPath() {
  const home = process.env.DSH_HOME ?? path.join(process.env.USERPROFILE ?? '', '.dsh');
  const name = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  return path.join(home, 'plugins-data', 'ai-video-studio', 'bin', name);
}

/** 探测 ffmpeg 是否可用。结果缓存，避免每帧都 spawn 一次。 */
export async function findFFmpeg() {
  if (ffmpegProbe !== undefined) return ffmpegProbe;
  const candidates = [
    process.env.FFMPEG_PATH,
    localFFmpegPath(),
    'ffmpeg'
  ].filter((v) => typeof v === 'string' && v !== '');
  for (const bin of candidates) {
    try {
      const out = await run(bin, ['-hide_banner', '-version']);
      if (/ffmpeg version/i.test(out)) {
        ffmpegProbe = bin;
        return bin;
      }
    } catch {
      /* 换下一个候选 */
    }
  }
  ffmpegProbe = undefined;
  return undefined;
}

/**
 * 按需下载便携版 ffmpeg（不装系统、不碰 PATH）。
 *
 * 默认来源 gyan.dev 的基础版 zip；解压只找 bin/ffmpeg.exe，取出来放到
 * plugins-data 下。整个过程不调用系统 ffmpeg，失败就报清楚原因。
 */
export async function downloadFFmpeg({ signal, url } = {}) {
  if (process.platform !== 'win32') {
    throw new MediaError('UNSUPPORTED_PLATFORM',
      `自动下载目前只支持 Windows。${process.platform} 上请用系统包管理器安装（macOS: brew install ffmpeg，Linux: apt install ffmpeg）。`);
  }
  const existing = await findFFmpeg();
  if (existing && existing !== 'ffmpeg') return { path: existing, downloaded: false };

  const target = localFFmpegPath();
  const dir = path.dirname(target);
  await mkdir(dir, { recursive: true });

  const src = url ?? 'https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip';
  const zipPath = path.join(dir, 'ffmpeg-release.zip');
  const response = await fetch(src, { signal, redirect: 'follow' });
  if (!response.ok) {
    throw new MediaError('DOWNLOAD_FAILED',
      `下载 ffmpeg 失败：HTTP ${response.status}。可以手动下载后解压，把 ffmpeg.exe 放到 ${target}，或在设置里填 ffmpegPath。`);
  }
  await pipeline(Readable.fromWeb(response.body), createWriteStream(zipPath));

  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const runQuiet = promisify(execFile);
  const ps = `Expand-Archive -LiteralPath '${zipPath.replace(/'/g, "''")}' -DestinationPath '${dir.replace(/'/g, "''")}' -Force`;
  try {
    await runQuiet('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true, timeout: 180000 });
  } catch (error) {
    throw new MediaError('UNZIP_FAILED', `解压 ffmpeg 失败：${error.message}。已下载的压缩包在 ${zipPath}`);
  }

  // 找到解出来的 bin\ffmpeg.exe，拷到目标位置
  const { cp, rm } = await import('node:fs/promises');
  const { readdir } = await import('node:fs/promises');
  const entries = await readdir(dir, { withFileTypes: true });
  let found;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const candidate = path.join(dir, entry.name, 'bin', 'ffmpeg.exe');
    try {
      await (await import('node:fs/promises')).access(candidate);
      found = candidate;
      break;
    } catch { /* 继续找 */ }
  }
  if (!found) {
    throw new MediaError('UNZIP_FAILED', `解压后没找到 bin\\ffmpeg.exe，目录在 ${dir}`);
  }
  await cp(found, target);
  await rm(zipPath, { force: true });
  ffmpegProbe = undefined;
  const ok = await findFFmpeg();
  if (!ok) throw new MediaError('FFMPEG_FAILED', `已下载到 ${target} 但跑不起来，请检查文件完整性`);
  return { path: target, downloaded: true, bytes: (await import('node:fs')).statSync(target).size };
}

function run(bin, args, { cwd, signal, stdin } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { cwd, windowsHide: true, stdio: [stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const onAbort = () => child.kill();
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout?.on('data', (d) => { stdout += d.toString(); });
    child.stderr?.on('data', (d) => { stderr += d.toString(); });
    if (stdin !== undefined) {
      child.stdin.end(stdin);
    }
    child.on('error', (error) => {
      signal?.removeEventListener('abort', onAbort);
      reject(new MediaError('FFMPEG_MISSING', `无法启动 ${bin}：${error.message}`));
    });
    child.on('close', (code) => {
      signal?.removeEventListener('abort', onAbort);
      if (code === 0) return resolve(stdout);
      reject(new MediaError('FFMPEG_FAILED', `${bin} 退出码 ${code}\n${stderr.trim().split('\n').slice(-12).join('\n')}`));
    });
  });
}

/** 读视频时长（秒），失败返回 undefined。 */
export async function probeDuration(file, signal) {
  const ffmpeg = await findFFmpeg();
  if (!ffmpeg) return undefined;
  try {
    const out = await run(ffmpeg, ['-hide_banner', '-i', file, '-f', 'null', '-'], { signal });
    return parseDurationFromStderr(out);
  } catch (error) {
    // ffmpeg 用 -f null 时退出码通常为 0；如果非 0，从错误文本里再抽一次。
    return parseDurationFromStderr(error.message);
  }
}

function parseDurationFromStderr(text) {
  const m = /Duration:\s*(\d+):(\d+):(\d+)\.(\d+)/.exec(text);
  if (!m) return undefined;
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(`0.${m[4]}`);
}

/**
 * 把任意一个视频片段规整成「统一尺寸 / 统一帧率 / 无音轨」的中间件，
 * 这样 concat 才不会因为参数不一致而失败或花屏。
 */
export async function normalizeClip(src, dst, { width, height, fps = 30, maxSeconds, signal } = {}) {
  const ffmpeg = await findFFmpeg();
  if (!ffmpeg) throw new MediaError('FFMPEG_MISSING', '找不到 ffmpeg，请安装后设置 FFMPEG_PATH，或改用 dsh 自带 motion 环境。');
  const filter = [
    `scale=${width}:${height}:force_original_aspect_ratio=decrease`,
    `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=black`,
    `fps=${fps}`,
    'setsar=1'
  ].join(',');
  const args = ['-hide_banner', '-y', '-i', src, '-an', '-vf', filter, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p'];
  if (maxSeconds) args.push('-t', String(maxSeconds));
  args.push(dst);
  await mkdir(path.dirname(dst), { recursive: true });
  await run(ffmpeg, args, { signal });
  return dst;
}

/**
 * 拼接若干已规整的片段。用 concat demuxer + 复制流，速度最快；
 * 片段参数已统一，所以不需要重编码。
 */
export async function concatClips(files, dst, { signal } = {}) {
  const ffmpeg = await findFFmpeg();
  if (!ffmpeg) throw new MediaError('FFMPEG_MISSING', '找不到 ffmpeg');
  if (files.length === 0) throw new MediaError('NO_INPUT', '没有可拼接的片段');
  const listFile = `${dst}.concat.txt`;
  const body = files.map((f) => `file '${f.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`).join('\n');
  await writeFile(listFile, body, 'utf8');
  await run(ffmpeg, ['-hide_banner', '-y', '-f', 'concat', '-safe', '0', '-i', listFile, '-c', 'copy', dst], { signal });
  return dst;
}

/**
 * 混合背景音乐：把 BGM 降到背景音量、按成片时长循环/裁剪，与主音轨（配音）
 * 混流。`duck` 打开时用 sidechaincompress 让 BGM 在人声出现时自动让路。
 */
export async function mixBGM(videoFile, bgmFile, dst, { bgmGainDb = -18, duck = true, durationSeconds, signal } = {}) {
  const ffmpeg = await findFFmpeg();
  if (!ffmpeg) throw new MediaError('FFMPEG_MISSING', '找不到 ffmpeg');
  const dur = durationSeconds ? ['-t', String(durationSeconds)] : [];
  if (duck) {
    // [0:a] 是视频自带的人声/配音轨，[1:a] 是 BGM。
    const filter = [
      `[1:a]volume=${bgmGainDb}dB,aloop=loop=-1:size=2e9[bgm]`,
      `[bgm][0:a]sidechaincompress=threshold=0.05:ratio=8:attack=5:release=400[bg]`,
      `[0:a][bg]amix=inputs=2:duration=first:dropout_transition=2[aout]`
    ].join(';');
    await run(ffmpeg, ['-hide_banner', '-y', '-i', videoFile, '-i', bgmFile, '-filter_complex', filter, '-map', '0:v', '-map', '[aout]', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', ...dur, dst], { signal });
  } else {
    const filter = `[1:a]volume=${bgmGainDb}dB,aloop=loop=-1:size=2e9[bgm];[0:a][bgm]amix=inputs=2:duration=first:dropout_transition=2[aout]`;
    await run(ffmpeg, ['-hide_banner', '-y', '-i', videoFile, '-i', bgmFile, '-filter_complex', filter, '-map', '0:v', '-map', '[aout]', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', ...dur, dst], { signal });
  }
  return dst;
}

/** 把逐镜配音按时间轴拼成一条音轨。每镜前面补 silence，保证对位。 */
export async function buildVoiceTrack(entries, dst, { signal } = {}) {
  const ffmpeg = await findFFmpeg();
  if (!ffmpeg) throw new MediaError('FFMPEG_MISSING', '找不到 ffmpeg');
  if (entries.length === 0) throw new MediaError('NO_INPUT', '没有配音片段');
  const inputs = [];
  const filters = [];
  entries.forEach((entry, i) => {
    inputs.push('-i', entry.file);
    filters.push(`[${i}:a]aresample=48000,adelay=${Math.round(entry.startMs)}|${Math.round(entry.startMs)}[a${i}]`);
  });
  const mixIn = entries.map((_, i) => `[a${i}]`).join('');
  filters.push(`${mixIn}amix=inputs=${entries.length}:duration=longest:normalize=0[aout]`);
  await run(ffmpeg, ['-hide_banner', '-y', ...inputs, '-filter_complex', filters.join(';'), '-map', '[aout]', '-c:a', 'aac', '-b:a', '192k', dst], { signal });
  return dst;
}

/** 把配音音轨合到无音轨的成片里。 */
export async function muxAudio(videoFile, audioFile, dst, { signal } = {}) {
  const ffmpeg = await findFFmpeg();
  if (!ffmpeg) throw new MediaError('FFMPEG_MISSING', '找不到 ffmpeg');
  await run(ffmpeg, ['-hide_banner', '-y', '-i', videoFile, '-i', audioFile, '-map', '0:v', '-map', '1:a', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-shortest', dst], { signal });
  return dst;
}

/** 导出 SRT 字幕。 */
export async function writeSRT(entries, file) {
  const pad = (n, w = 2) => String(Math.floor(n)).padStart(w, '0');
  const stamp = (ms) => {
    const h = Math.floor(ms / 3600000);
    const m = Math.floor((ms % 3600000) / 60000);
    const s = Math.floor((ms % 60000) / 1000);
    return `${pad(h)}:${pad(m)}:${pad(s)},${String(Math.floor(ms % 1000)).padStart(3, '0')}`;
  };
  const body = entries
    .filter((e) => e.text)
    .map((e, i) => `${i + 1}\n${stamp(e.startMs)} --> ${stamp(e.endMs)}\n${e.text}\n`)
    .join('\n');
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, body, 'utf8');
  return file;
}

export async function listFiles(dir) {
  try {
    return await readdir(dir);
  } catch {
    return [];
  }
}
