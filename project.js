/**
 * 制片工程：一个剧本一个目录，磁盘即状态。
 *
 * 为什么不用内存态：生图生视频动辄几分钟、还要花积分。进程崩了、会话换了、
 * 用户明天再来，都必须能从磁盘接着跑，而不是重头再烧一遍钱。所以每一镜的
 * 状态（分镜 → 首帧图 → 视频 → 配音）都落成文件，`studio_status` 只读磁盘。
 *
 * 目录结构：
 *   <workspace>/.ai-video/<slug>/
 *     project.json        工程状态（本文件是唯一真相）
 *     script.md           用户原始剧本
 *     storyboard.md       优化后的分镜表（人读）
 *     shots/s01.png       首帧图
 *     shots/s01.mp4       该镜视频
 *     voice/s01.mp3       该镜配音
 *     clips/s01.mp4       规整后（统一分辨率/帧率/去音轨）的片段
 *     out/film.mp4        成片
 *
 * @module dsh-ai-video-studio/project
 */
import { mkdir, readFile, writeFile, rename, readdir, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';

export const SCHEMA_VERSION = 1;

export function slugify(input) {
  const base = String(input ?? '')
    .toLowerCase()
    .replace(/[^\p{Letter}\p{Number}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return base === '' ? `project-${Date.now().toString(36)}` : base;
}

export function projectRoot(workspace, slug) {
  return path.join(workspace, '.ai-video', slug);
}

export async function resolveProject(workspace, slug) {
  const root = projectRoot(workspace, slug);
  const file = path.join(root, 'project.json');
  if (!existsSync(file)) {
    const available = await listProjects(workspace);
    const hint = available.length === 0 ? '当前没有任何工程' : `现有工程：${available.join(', ')}`;
    throw new Error(`找不到工程 "${slug}"（${hint}）。用 studio_start 新建，或 studio_status 查看列表。`);
  }
  const raw = await readFile(file, 'utf8');
  const project = JSON.parse(raw);
  project.__root = root;
  project.__file = file;
  return project;
}

export async function listProjects(workspace) {
  const base = path.join(workspace, '.ai-video');
  if (!existsSync(base)) return [];
  const entries = await readdir(base, { withFileTypes: true });
  return entries.filter((e) => e.isDirectory()).map((e) => e.name);
}

export async function saveProject(project) {
  const { __root: root, __file: file, ...data } = project;
  data.updatedAt = new Date().toISOString();
  await mkdir(root, { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(data, null, 2), 'utf8');
  await rename(tmp, file); // 原子替换：中途崩了也不会留下半个 JSON
  return data;
}

export function newProject({ slug, root, script, style, aspect, targetSeconds, voice, provider }) {
  const now = new Date().toISOString();
  return {
    schemaVersion: SCHEMA_VERSION,
    slug,
    createdAt: now,
    updatedAt: now,
    script,
    style: style ?? '',
    aspect: aspect ?? '16:9',
    targetSeconds: targetSeconds ?? 0,
    voice: voice ?? { mode: 'tts-local', voiceId: '' },
    provider: provider ?? 'auto',
    stage: 'script', // script → storyboard → images → videos → voice → assembly → done
    shots: [],
    bgm: undefined,
    outputs: {},
    spend: [], // 每次花钱都记一笔：{ at, provider, kind, model, unit, qty, note }
    __root: root
  };
}

/** 生成一镜的骨架。 */
export function newShot(index, { intent = '', onScreen = '', copy = '', seconds = 5 } = {}) {
  const id = `s${String(index).padStart(2, '0')}`;
  return {
    id,
    index,
    intent,
    onScreen,
    copy,
    seconds,
    // 每步的产物与状态分开存：image/video/voice 各自可以独立重跑，不互相牵连。
    image: { status: 'pending', prompt: '', path: '', provider: '', model: '' },
    video: { status: 'pending', prompt: '', path: '', provider: '', model: '', mode: '' },
    voice: { status: 'pending', text: '', path: '', mode: '' },
    notes: []
  };
}

export function relPath(root, abs) {
  return abs === undefined || abs === '' ? '' : path.relative(root, abs).split(path.sep).join('/');
}

export function absPath(root, rel) {
  return rel === undefined || rel === '' ? '' : path.resolve(root, rel);
}

/** 工程整体进度，用于 studio_status 的摘要行。 */
export function summarize(project) {
  const count = (pick) => project.shots.filter((s) => pick(s)).length;
  const total = project.shots.length;
  const has = (rel) => rel !== undefined && rel !== '' && existsSync(absPath(project.__root ?? projectRoot(project.workspace ?? '.', project.slug), rel));
  return {
    total,
    imaged: count((s) => s.image.status === 'done'),
    videoed: count((s) => s.video.status === 'done'),
    voiced: count((s) => s.voice.status === 'done'),
    missingFiles: total === 0 ? [] : project.shots
      .filter((s) => s.video.status === 'done' && !has(s.video.path))
      .map((s) => s.id),
    stage: project.stage
  };
}

export async function ensureDirs(root) {
  for (const dir of ['shots', 'voice', 'clips', 'out', 'bgm']) {
    await mkdir(path.join(root, dir), { recursive: true });
  }
}

export async function fileSize(file) {
  try {
    return (await stat(file)).size;
  } catch {
    return 0;
  }
}
