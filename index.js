/**
 * dsh-ai-video-studio — 一句话剧本进，成品视频出。
 *
 * 把四家后端的生图 / 生视频能力（豆包·火山方舟、通义千问·百炼、即梦·火山
 * 引擎视觉、WorkBuddy 复用已登录账号）、FFmpeg 剪辑、BGM 混音与配音串成一条
 * **可断点续跑**的制片流水线。每一镜的状态都落在磁盘上，任何一步失败都能单独
 * 重跑，不会把已经付过钱的部分重头再烧一遍。
 *
 * 工具面（全部带 `studio_` 前缀）：
 *   studio_start      建工程，把剧本写进磁盘
 *   studio_storyboard 写回优化后的分镜表（由模型自己产出，插件负责校验与落盘）
 *   studio_image      按镜生首帧图（可批量）
 *   studio_video      按镜生视频（图生视频 / 文生视频）
 *   studio_voice      配音：本地 TTS / 云端 TTS / 用户自录音轨
 *   studio_assemble   规整 + 拼接 + 混 BGM + 贴配音 + 出 SRT
 *   studio_status     读磁盘看进度、报价、缺什么
 *
 * 设计取舍：
 *   - **磁盘即状态**。生视频是分钟级、花钱的操作，不能活在内存里。
 *   - **免费额度优先**。`auto` 后端顺序把「有免费额度的官方 API」排在
 *     「按积分扣费的 WorkBuddy」前面，并在真正开跑前把价格念一遍。
 *   - **不做隐式重试**。请求已经发出去的失败一律按「可能已扣费」处理，
 *     重试前必须重新报价并取得用户同意——悄悄重试等于偷偷扣钱。
 *
 * @module dsh-ai-video-studio
 */

import path from 'node:path';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import {
  PROVIDERS,
  PROVIDER_IDS,
  StudioError,
  providerOf,
  resolveCandidates
} from './providers.js';
import {
  absPath,
  ensureDirs,
  listProjects,
  newProject,
  newShot,
  projectRoot,
  relPath,
  resolveProject,
  saveProject,
  slugify,
  summarize
} from './project.js';
import {
  buildVoiceTrack,
  concatClips,
  downloadFFmpeg,
  extractRefs,
  findFFmpeg,
  localFFmpegPath,
  materialize,
  mixBGM,
  muxAudio,
  normalizeClip,
  writeSRT,
  MediaError
} from './media.js';

const execFileAsync = promisify(execFile);

/** 工具名前缀。宿主不允许 `run_code`，这里全部显式命名。 */
const TOOL = {
  start: 'studio_start',
  storyboard: 'studio_storyboard',
  image: 'studio_image',
  video: 'studio_video',
  voice: 'studio_voice',
  assemble: 'studio_assemble',
  status: 'studio_status'
};

/** 宽高比 → 生图尺寸（各后端都认的字面量）。 */
const SIZE_BY_ASPECT = {
  '16:9': '1280x720',
  '9:16': '720x1280',
  '1:1': '1024x1024',
  '4:3': '1024x768',
  '3:4': '768x1024',
  '21:9': '1280x548'
};

/** 成片尺寸：生视频出来最高 720p，统一到 720 这一档最稳。 */
function canvasOf(aspect) {
  switch (aspect) {
    case '9:16': return { width: 720, height: 1280 };
    case '1:1': return { width: 720, height: 720 };
    case '4:3': return { width: 960, height: 720 };
    case '3:4': return { width: 720, height: 960 };
    default: return { width: 1280, height: 720 };
  }
}

/* ------------------------------------------------------------------ */
/* 插件本体                                                             */
/* ------------------------------------------------------------------ */

export const name = 'dsh-ai-video-studio';

export const inject = ['tools'];

/**
 * 配置 schema。手写成普通对象（不依赖 schemastery）也能被宿主接受；
 * 这里用 `z` 只是为了在设置页里显示友好标签。拿不到 schemastery 时降级成
 * 纯 JSON Schema 描述，功能不受影响。
 */
export let Config;

let ConfigURLCache;

try {
  const { pathToFileURL } = await import('node:url');
  // 插件装进 profile 后裸 specifier 能解析；直接跑工作区源码时解析不到，退回
  // DSH 自带的副本。注意入口是 lib/index.mjs（lib/index.js 不存在，指错了会
  // 掉进 catch，Config 退化成裸 JSON Schema，宿主再调 .validate 就炸）。
  const dshHome = process.env.DSH_HOME ?? path.join(process.env.USERPROFILE ?? '', '.dsh');
  const candidates = [
    'file:///C:/Users/13892/.dsh/profiles/desktop/node_modules/@deepseek-ai/schemastery/lib/index.mjs',
    pathToFileURL(path.join(dshHome, 'profiles', 'desktop', 'node_modules',
      '@deepseek-ai', 'schemastery', 'lib', 'index.mjs')).href
  ];
  let mod;
  try {
    mod = await import('@deepseek-ai/schemastery');
  } catch {
    for (const url of candidates) {
      try { mod = await import(url); break } catch { /* 下一候选 */ }
    }
  }
  const z = mod?.default ?? mod;
  if (typeof z?.object !== 'function') throw new Error('schemastery shape unexpected');
  ConfigURLCache = undefined;
  // z.object(...) 返回的可调用 schema 实例，校验入口是 standard-schema 的
  // `['~standard'].validate()`（顶层没有 .validate）；`new Shape()` 得到的是普通
  // 配置对象，不是 schema。宿主调用 `Config.validate()` 时会回落成
  // `Config['~standard'].validate`，所以这里直接导出 Schema 本尊。
  Config = z.object({
    doubaoApiKey: z.string().description('豆包 / 火山方舟 API Key（ARK_API_KEY）').default(''),
    doubaoBaseUrl: z.string().description('方舟 Base URL，留空用官方默认').default(''),
    qianwenApiKey: z.string().description('通义千问 / 百炼 DashScope API Key（sk- 开头）').default(''),
    qianwenBaseUrl: z.string().description('DashScope Base URL，留空用官方默认').default(''),
    jimengAccessKeyId: z.string().description('即梦（火山引擎视觉）AccessKey ID').default(''),
    jimengSecretAccessKey: z.string().description('即梦（火山引擎视觉）Secret Access Key').default(''),
    jimengRegion: z.string().description('即梦地域，默认 cn-north-1').default('cn-north-1'),
    jimengBaseUrl: z.string().description('即梦 Base URL，留空用官方默认').default(''),
    defaultAspect: z.string().description('默认画幅（16:9 / 9:16 / 1:1 / 4:3 / 3:4）').default('16:9'),
    defaultSeconds: z.number().description('每镜默认秒数').default(5),
    ffmpegPath: z.string().description('ffmpeg 可执行文件路径，留空走 PATH').default(''),
    workspace: z.string().description('工程根目录，留空用当前工作目录').default('')
  });
  // 兼容壳：宿主不同版本对 Config 的用法有三种（Config.validate(x) / Config['~standard']
  // .validate(x) / Config.default()），schemastery 原生只给第三种 + 第二种，第一种要自己补。
  // 不补就会出现 "Cannot read properties of undefined (reading 'validate')"。
  if (typeof Config.validate !== 'function') {
    Object.defineProperty(Config, 'validate', {
      configurable: true,
      value(input) {
        const result = Config['~standard'].validate(input ?? {});
        if (result.issues) {
          const error = new Error(result.issues[0]?.message ?? '配置校验失败');
          error.issues = result.issues;
          throw error;
        }
        return result.value;
      }
    });
  }
} catch {
  Config = {
    type: 'object',
    additionalProperties: false,
    properties: {
      doubaoApiKey: { type: 'string', title: '豆包 / 火山方舟 API Key', default: '' },
      doubaoBaseUrl: { type: 'string', title: '方舟 Base URL', default: '' },
      qianwenApiKey: { type: 'string', title: '通义千问 / 百炼 API Key', default: '' },
      qianwenBaseUrl: { type: 'string', title: 'DashScope Base URL', default: '' },
      jimengAccessKeyId: { type: 'string', title: '即梦 AccessKey ID', default: '' },
      jimengSecretAccessKey: { type: 'string', title: '即梦 Secret Access Key', default: '' },
      jimengRegion: { type: 'string', title: '即梦地域', default: 'cn-north-1' },
      jimengBaseUrl: { type: 'string', title: '即梦 Base URL', default: '' },
      defaultAspect: { type: 'string', title: '默认画幅', default: '16:9' },
      defaultSeconds: { type: 'number', title: '每镜默认秒数', default: 5 },
      ffmpegPath: { type: 'string', title: 'ffmpeg 路径', default: '' },
      workspace: { type: 'string', title: '工程根目录', default: '' }
    }
  };
}

/** cordis 服务句柄：优先 ctx.get(name)，退回属性访问（兼容旧内核）。 */
function serviceOf(ctx, name) {
  try {
    const viaGet = ctx.get?.(name);
    if (viaGet) return viaGet;
  } catch {
    /* ctx.get 在某些作用域会抛，退回属性访问 */
  }
  return ctx[name];
}

export function apply(ctx, config = {}) {
  if (config.ffmpegPath) process.env.FFMPEG_PATH = config.ffmpegPath;
  const runtime = createRuntime(ctx, config);
  const tools = serviceOf(ctx, 'tools');
  const logger = serviceOf(ctx, 'logger');
  const registered = [];

  if (!tools || typeof tools.register !== 'function') {
    logger?.warn?.('dsh-ai-video-studio: tools 服务不可用，跳过工具注册');
    return;
  }

  for (const definition of buildTools(runtime)) {
    try {
      registered.push(tools.register(definition));
    } catch (error) {
      logger?.warn?.(`dsh-ai-video-studio: 注册 ${definition.name} 失败：${error?.message ?? error}`);
    }
  }

  logger?.info?.(`dsh-ai-video-studio 已挂载 ${registered.length} 个工具：${registered.map((r) => r?.name ?? TOOL.assemble).join(', ')}`);
}

/* ------------------------------------------------------------------ */
/* 运行时：把 ctx / config 收成一个可被各工具共享的小对象                */
/* ------------------------------------------------------------------ */

function createRuntime(ctx, config) {
  return {
    ctx,
    config,
    /** 工程根目录：配置优先，其次进程 cwd。 */
    workspace() {
      const configured = config.workspace?.trim();
      return configured && configured !== '' ? path.resolve(configured) : process.cwd();
    },
    /** 工具服务句柄，供 WorkBuddy 后端转发调用。 */
    toolsApi() {
      return serviceOf(ctx, 'tools');
    },
    logger: serviceOf(ctx, 'logger')
  };
}

/* ------------------------------------------------------------------ */
/* 通用小工具                                                           */
/* ------------------------------------------------------------------ */

/**
 * 返回值形状。宿主认的是 `{ value: { text } }` —— 不是 MCP 那套
 * `{ content: [{type:'text'}] }`。用错会被判成
 * "missing required property value.text"。
 * `isError` 走宿主自己的字段，别塞进 value 里（output.schema 会拦下多余键）。
 */
function ok(text, extra = {}) {
  return { value: { text, ...extra } };
}

function textSchema(extra = {}) {
  return { type: 'object', additionalProperties: false, properties: { text: { type: 'string' }, ...extra }, required: ['text'] };
}

/** 统一的失败包装：把 StudioError / MediaError 的 code 一起吐出来。 */
function fail(error) {
  const code = error?.code ?? 'ERROR';
  const billable = error?.billable === true;
  const message = error?.message ?? String(error);
  const lines = [`【失败】${code}：${message}`];
  if (billable) lines.push('注意：这次请求可能已经扣过钱了。重试前请确认还要继续。');
  return { value: { text: lines.join('\n') }, isError: true };
}

function secondsOf(shot) {
  return Number.isFinite(shot.seconds) && shot.seconds > 0 ? shot.seconds : 5;
}

/** 从 provider 返回里取第一条可用产物，落盘到 target。 */
async function saveFirst(item, target, { signal } = {}) {
  const list = item.images ?? item.videos ?? (item.urls ? item.urls.map((url) => ({ kind: 'url', url })) : []);
  const first = list[0];
  if (!first) throw new StudioError('EMPTY_RESULT', '后端没有返回任何文件');
  await materialize(first, target, { signal });
  return target;
}

/* ------------------------------------------------------------------ */
/* 工具定义                                                             */
/* ------------------------------------------------------------------ */

function buildTools(runtime) {
  return [
    studioStart(runtime),
    studioStoryboard(runtime),
    studioImage(runtime),
    studioVideo(runtime),
    studioVoice(runtime),
    studioAssemble(runtime),
    studioStatus(runtime)
  ];
}

/* ---- studio_start ------------------------------------------------- */

function studioStart(runtime) {
  return {
    name: TOOL.start,
    description:
      '新建一个制片工程：把剧本写到磁盘（<工程>/.ai-video/<slug>/），返回工程名与下一步该做什么。之后所有生图生视频都记在这个工程下，可以随时中断、明天再来接着跑。只写文件，不调用任何模型、不花钱。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        script: { type: 'string', description: '用户提交的剧本或创意，原样存盘，不需要先改写' },
        slug: { type: 'string', description: '工程短名（作为目录名）。不填则从剧本前几个字自动生成' },
        aspect: { type: 'string', enum: ['16:9', '9:16', '1:1', '4:3', '3:4'], description: '画幅，默认跟插件设置走 16:9' },
        target_seconds: { type: 'number', description: '期望成片总时长（秒）。只用于估算分镜数量，不强制' },
        style: { type: 'string', description: '视觉风格描述，会拼进每镜的生图提示词（如「水墨、留白」「赛博霓虹、雨夜」）' },
        provider: { type: 'string', enum: ['auto', ...PROVIDER_IDS], description: '默认用哪个后端。auto = 按可用性和免费额度自动选' }
      },
      required: ['script']
    },
    output: { schema: textSchema(), render: (_args, value) => value.text },
    async execute({ script, slug, aspect, target_seconds, style, provider }) {
      try {
        if (typeof script !== 'string' || script.trim() === '') {
          throw new StudioError('BAD_ARGS', 'script 不能为空');
        }
        const workspace = runtime.workspace();
        const base = slugify(slug ?? script);
        // 撞名就加后缀，绝不覆盖别人正在做的工程。
        let name = base;
        let dir = projectRoot(workspace, name);
        let n = 2;
        while (existsSync(path.join(dir, 'project.json'))) {
          name = `${base}-${n++}`;
          dir = projectRoot(workspace, name);
        }
        await ensureDirs(dir);
        // newProject 是纯函数，返回的对象里没有 __root / __file，这里补上再存。
        const project = newProject({
          slug: name,
          root: dir,
          script,
          style,
          aspect: aspect ?? runtime.config.defaultAspect ?? '16:9',
          targetSeconds: target_seconds ?? 0,
          provider: provider ?? 'auto'
        });
        project.__root = dir;
        project.__file = path.join(dir, 'project.json');
        const saved = await saveProject(project);
        await writeFile(path.join(dir, 'script.md'), script, 'utf8');

        const skipped = [];
        for (const p of PROVIDERS) {
          try {
            p.configured(runtime);
          } catch (error) {
            skipped.push(`- ${p.label}：${error.message}`);
          }
        }
        const text = [
          `工程已建：**${name}**`,
          `目录：${dir}`,
          `画幅 ${saved.aspect}，默认后端 ${saved.provider}。`,
          '',
          '可用后端：',
          ...[PROVIDERS.filter((p) => !skipped.some((s) => s.includes(p.label))).map((p) => `- ${p.label}：${p.priceNote}`)],
          ...(skipped.length ? ['未就绪：', ...skipped] : []),
          '',
          '下一步：把剧本拆成分镜，然后用 studio_storyboard 写回来。每一镜给：id、intent（这一镜要做什么）、on_screen（画面上出现什么）、copy（字幕）、seconds。'
        ].join('\n');
        return ok(text);
      } catch (error) {
        return fail(error);
      }
    }
  };
}

/* ---- studio_storyboard -------------------------------------------- */

function studioStoryboard(runtime) {
  return {
    name: TOOL.storyboard,
    description:
      '把优化后的分镜表写进工程。这是模型自己的产出（拆分镜、写画面描述、算时长），本工具只负责校验并落盘成 storyboard.md + project.json。重复调用会覆盖分镜但保留已经生成好的图/视频（按 shot id 对齐）。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        project: { type: 'string', description: '工程短名' },
        shots: {
          type: 'array',
          description: '分镜数组，按播放顺序',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              id: { type: 'string', description: '镜号，如 s01。不填按顺序自动编号' },
              intent: { type: 'string', description: '这一镜要做什么（叙事目的），给自己看' },
              on_screen: { type: 'string', description: '画面上出现什么：主体、动作、镜头、光。这句会进生图提示词' },
              copy: { type: 'string', description: '屏幕上要加的字幕/字幕稿，也用于配音' },
              seconds: { type: 'number', description: '这一镜多长（秒），生视频按这个提' },
              image_prompt: { type: 'string', description: '（可选）首帧图的完整提示词。不填则由 on_screen + 风格自动拼' },
              video_prompt: { type: 'string', description: '（可选）这一镜的运动描述，默认复用 on_screen' }
            },
            required: ['on_screen']
          }
        }
      },
      required: ['project', 'shots']
    },
    output: { schema: textSchema(), render: (_args, value) => value.text },
    async execute({ project: slug, shots }) {
      try {
        if (!Array.isArray(shots) || shots.length === 0) throw new StudioError('BAD_ARGS', 'shots 不能为空');
        const project = await resolveProject(runtime.workspace(), slug);
        const style = project.style ? `${project.style}。` : '';
        const previous = new Map(project.shots.map((s) => [s.id, s]));
        project.shots = shots.map((input, i) => {
          const id = input.id ?? `s${String(i + 1).padStart(2, '0')}`;
          const base = previous.get(id) ?? newShot(i + 1, {});
          return {
            ...base,
            id,
            index: i + 1,
            intent: input.intent ?? base.intent ?? '',
            onScreen: input.on_screen ?? base.onScreen ?? '',
            copy: input.copy ?? base.copy ?? '',
            seconds: input.seconds ?? secondsOf(base),
            image: {
              ...base.image,
              prompt: input.image_prompt ?? `${style}${input.on_screen ?? ''}`
            },
            video: {
              ...base.video,
              prompt: input.video_prompt ?? input.on_screen ?? ''
            },
            voice: { ...base.voice, text: input.copy ?? base.voice.text ?? '' }
          };
        });
        project.stage = 'storyboard';
        const total = project.shots.reduce((sum, s) => sum + secondsOf(s), 0);
        await saveProject(project);

        const table = [
          '| 镜 | 秒 | 画面 | 字幕 |',
          '| --- | --- | --- | --- |',
          ...project.shots.map((s) => `| ${s.id} | ${secondsOf(s)} | ${s.onScreen.replace(/\|/g, '/')} | ${s.copy.replace(/\|/g, '/')} |`)
        ].join('\n');
        await writeFile(path.join(project.__root, 'storyboard.md'), `# ${project.slug}\n\n${table}\n`, 'utf8');

        return ok([
          `分镜已写入：${project.shots.length} 镜，合计约 ${total} 秒。`,
          '',
          table,
          '',
          '下一步：`studio_image` 生首帧图。建议先只跑第一镜看一眼风格对不对，再批量跑完——图不对，视频一定更不对。'
        ].join('\n'));
      } catch (error) {
        return fail(error);
      }
    }
  };
}

/* ---- studio_image -------------------------------------------------- */

function studioImage(runtime) {
  return {
    name: TOOL.image,
    description:
      '按镜生首帧图。一次可以只跑一镜（先看风格），也可以 `shots: ["all"]` 批量跑。图落在 <工程>/shots/<镜号>.png，已存在的默认跳过（`overwrite: true` 才重画，重画会再花钱）。不传 provider 时按「官方 API 优先、WorkBuddy 兜底」的顺序自动选。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        project: { type: 'string', description: '工程短名' },
        shots: { type: 'array', items: { type: 'string' }, description: '要生成的镜号数组，如 ["s01","s02"]；"all" 表示全部' },
        provider: { type: 'string', enum: ['auto', ...PROVIDER_IDS], description: '指定后端，默认按工程设置' },
        model: { type: 'string', description: '指定模型 id，一般不用填' },
        size: { type: 'string', description: '出图尺寸，如 1280x720；不填按画幅自动算' },
        overwrite: { type: 'boolean', description: '已存在的图是否重画（会再扣一次费），默认 false' }
      },
      required: ['project']
    },
    output: { schema: textSchema(), render: (_args, value) => value.text },
    async execute({ project: slug, shots, provider, model, size, overwrite }) {
      try {
        const project = await resolveProject(runtime.workspace(), slug);
        const targets = selectShots(project, shots);
        const wanted = provider ?? project.provider;
        const { candidates, skipped } = resolveCandidates(runtime, 'image', wanted === 'auto' ? undefined : wanted);
        if (candidates.length === 0) {
          throw new StudioError('NO_PROVIDER', `没有可用的生图后端：\n${skipped.map((s) => `- ${s.id}：${s.reason}`).join('\n')}`);
        }
        const resolvedSize = size ?? SIZE_BY_ASPECT[project.aspect] ?? '1280x720';
        const lines = [];
        let spent = 0;
        let failed = 0;

        for (const shot of targets) {
          const file = path.join(project.__root, 'shots', `${shot.id}.png`);
          if (shot.image.status === 'done' && existsSync(file) && overwrite !== true) {
            lines.push(`- ${shot.id}：已有图，跳过（要重画传 overwrite: true）`);
            continue;
          }
          const prompt = shot.image.prompt || `${project.style ? `${project.style}。` : ''}${shot.onScreen}`;
          let lastError;
          for (const { provider: backend, credential } of candidates) {
            try {
              const result = await backend.generateImage(runtime, credential, { prompt, size: resolvedSize, model, images: undefined }, undefined);
              await saveFirst(result, file);
              shot.image.status = 'done';
              shot.image.path = relPath(project.__root, file);
              shot.image.provider = backend.id;
              shot.image.model = result.model ?? model ?? '';
              shot.image.prompt = prompt;
              lines.push(`- ${shot.id}：✅ ${backend.label}${result.model ? ` / ${result.model}` : ''} → ${shot.image.path}`);
              spent += 1;
              lastError = undefined;
              break;
            } catch (error) {
              lastError = error;
              lines.push(`- ${shot.id}：${backend.label} 失败（${error.code ?? 'ERROR'}）${error.billable ? '（可能已扣费）' : ''}`);
              if (error.code === 'NOT_CONFIGURED' || error.code === 'AUTH' || error.code === 'RATE_LIMIT' || error.code === 'OUT_OF_CREDIT') continue;
              break; // 参数错、超时这类别再换后端，同一个坑会踩第二遍
            }
          }
          if (lastError) {
            shot.image.status = 'failed';
            shot.image.error = lastError.message;
            failed += 1;
          }
        }

        if (spent > 0 && project.shots.some((s) => s.image.status === 'done')) project.stage = 'images';
        await saveProject(project);
        return ok([
          `生图完毕：成功 ${spent}，失败 ${failed}，跳过 ${targets.length - spent - failed}。`,
          '',
          ...lines,
          '',
          failed > 0 ? '有失败镜。看图后再决定：换个后端重跑失败的那几镜即可，成功的不会重画。' : '下一步：`studio_video` 把这些图做成视频。同样建议先跑一镜看运动对不对。'
        ].join('\n'));
      } catch (error) {
        return fail(error);
      }
    }
  };
}

/* ---- studio_video -------------------------------------------------- */

function studioVideo(runtime) {
  return {
    name: TOOL.video,
    description:
      '把首帧图做成视频（该镜已有图就走图生视频，没有就走文生视频）。视频落在 <工程>/shots/<镜号>.mp4。这是最贵的一步：一次只跑一镜看效果，确认后再 `shots: ["all"]` 批量。已存在的默认跳过。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        project: { type: 'string', description: '工程短名' },
        shots: { type: 'array', items: { type: 'string' }, description: '镜号数组；"all" 表示全部未完成的' },
        provider: { type: 'string', enum: ['auto', ...PROVIDER_IDS], description: '指定后端' },
        model: { type: 'string', description: '指定模型 id' },
        resolution: { type: 'string', description: '如 720p；不填用后端默认' },
        seconds: { type: 'number', description: '覆盖这一镜的秒数（部分后端只支持固定档位）' },
        negative_prompt: { type: 'string', description: '不想要什么' },
        overwrite: { type: 'boolean', description: '已有视频是否重做（会再扣费），默认 false' }
      },
      required: ['project']
    },
    output: { schema: textSchema(), render: (_args, value) => value.text },
    async execute({ project: slug, shots, provider, model, resolution, seconds, negative_prompt, overwrite }) {
      try {
        const project = await resolveProject(runtime.workspace(), slug);
        const targets = selectShots(project, shots);
        const wanted = provider ?? project.provider;
        const { candidates, skipped } = resolveCandidates(runtime, 'video', wanted === 'auto' ? undefined : wanted);
        if (candidates.length === 0) {
          throw new StudioError('NO_PROVIDER', `没有可用的生视频后端：\n${skipped.map((s) => `- ${s.id}：${s.reason}`).join('\n')}`);
        }
        const lines = [];
        let spent = 0;
        let failed = 0;

        for (const shot of targets) {
          const file = path.join(project.__root, 'shots', `${shot.id}.mp4`);
          if (shot.video.status === 'done' && existsSync(file) && overwrite !== true) {
            lines.push(`- ${shot.id}：已有视频，跳过`);
            continue;
          }
          const imageRel = shot.image.status === 'done' ? shot.image.path : '';
          const imageAbs = imageRel ? absPath(project.__root, imageRel) : undefined;
          const images = imageAbs && existsSync(imageAbs) ? [imageAbs] : undefined;
          const prompt = shot.video.prompt || shot.onScreen;
          let lastError;

          for (const { provider: backend, credential } of candidates) {
            try {
              const submission = await backend.submitVideo(runtime, credential, {
                prompt,
                images,
                model,
                seconds: seconds ?? secondsOf(shot),
                resolution,
                aspectRatio: project.aspect,
                negativePrompt: negative_prompt
              }, undefined);

              let urls;
              if (submission.inline) {
                // WorkBuddy 这类同步工具：结果里已经是本地文件了。
                const refs = extractRefs(submission.inline);
                const local = refs.find((p) => /\.(mp4|webm|mov)$/i.test(p));
                if (!local) throw new StudioError('EMPTY_RESULT', 'WorkBuddy 没有返回视频文件', { billable: true });
                await materialize({ kind: 'url', url: `file://${local}` }, file);
                urls = [local];
              } else {
                const polled = await backend.pollVideo(runtime, submission.credential ?? credential, submission.taskId, undefined);
                urls = polled.urls;
                await saveFirst({ urls }, file);
              }
              shot.video.status = 'done';
              shot.video.path = relPath(project.__root, file);
              shot.video.provider = backend.id;
              shot.video.model = submission.model ?? model ?? '';
              shot.video.mode = images ? 'image-to-video' : 'text-to-video';
              shot.video.prompt = prompt;
              lines.push(`- ${shot.id}：✅ ${backend.label}（${shot.video.mode}${shot.video.model ? ` / ${shot.video.model}` : ''}，${seconds ?? secondsOf(shot)} 秒）`);
              spent += 1;
              lastError = undefined;
              break;
            } catch (error) {
              lastError = error;
              lines.push(`- ${shot.id}：${backend.label} 失败（${error.code ?? 'ERROR'}）${error.billable ? '（可能已扣费）' : ''}`);
              if (error.code === 'NOT_CONFIGURED' || error.code === 'AUTH' || error.code === 'RATE_LIMIT' || error.code === 'OUT_OF_CREDIT') continue;
              break;
            }
          }
          if (lastError) {
            shot.video.status = 'failed';
            shot.video.error = lastError.message;
            failed += 1;
          }
        }

        if (spent > 0) project.stage = 'videos';
        await saveProject(project);
        return ok([
          `生视频完毕：成功 ${spent}，失败 ${failed}，跳过 ${targets.length - spent - failed}。`,
          '',
          ...lines,
          '',
          failed > 0 ? '有失败镜。视频失败通常没法直接重试（任务已建、钱已花），建议先看一眼是不是提示词太抽象或秒数不被该模型支持。' : '下一步：配音（`studio_voice`）然后合成（`studio_assemble`）。'
        ].join('\n'));
      } catch (error) {
        return fail(error);
      }
    }
  };
}

/* ---- studio_voice -------------------------------------------------- */

function studioVoice(runtime) {
  return {
    name: TOOL.voice,
    description:
      '给每一镜配旁白，三种模式任选：local = 本机 TTS（免费，优先），cloud = 云端 TTS（更自然，按量计费），user = 用户自己录好的音频（给 audio_dir 或逐镜文件路径，插件只负责对齐与出字幕）。产物落在 <工程>/voice/<镜号>.mp3。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        project: { type: 'string', description: '工程短名' },
        mode: { type: 'string', enum: ['local', 'cloud', 'user'], description: '配音来源，默认 local' },
        voice_id: { type: 'string', description: '音色 id。local 走系统 TTS，cloud 走配置的云端音色' },
        rate: { type: 'string', description: '语速，如 +8%（默认原速）' },
        audio_dir: { type: 'string', description: 'mode=user 时，放 <镜号>.mp3/.wav 的目录' },
        shots: { type: 'array', items: { type: 'string' }, description: '只处理这几镜；"all" 或省略表示全部' }
      },
      required: ['project']
    },
    output: { schema: textSchema(), render: (_args, value) => value.text },
    async execute({ project: slug, mode, voice_id, rate, audio_dir, shots }) {
      try {
        const project = await resolveProject(runtime.workspace(), slug);
        const targets = selectShots(project, shots);
        const how = mode ?? project.voice?.mode ?? 'local';
        const lines = [];
        let done = 0;

        for (const shot of targets) {
          const text = shot.voice.text || shot.copy;
          if (how === 'user') {
            if (!audio_dir) throw new StudioError('BAD_ARGS', 'mode=user 需要给 audio_dir');
            const dir = path.resolve(runtime.workspace(), audio_dir);
            const found = ['mp3', 'wav', 'm4a', 'aac'].map((ext) => path.join(dir, `${shot.id}.${ext}`)).find((p) => existsSync(p));
            if (!found) {
              lines.push(`- ${shot.id}：缺录音（期望 ${dir}/${shot.id}.mp3）`);
              continue;
            }
            shot.voice.path = relPath(project.__root, found);
            shot.voice.status = 'done';
            shot.voice.mode = 'user';
            lines.push(`- ${shot.id}：✅ 用你的录音 ${path.basename(found)}`);
            done += 1;
            continue;
          }
          if (!text) {
            lines.push(`- ${shot.id}：这一镜没有字幕稿，跳过`);
            continue;
          }
          const out = path.join(project.__root, 'voice', `${shot.id}.wav`);
          try {
            await synthesize(runtime, how, { text, out, voiceId: voice_id, rate });
            shot.voice.status = 'done';
            shot.voice.path = relPath(project.__root, out);
            shot.voice.mode = how;
            shot.voice.text = text;
            lines.push(`- ${shot.id}：✅ ${how} 配音（${text.slice(0, 18)}${text.length > 18 ? '…' : ''}）`);
            done += 1;
          } catch (error) {
            shot.voice.status = 'failed';
            shot.voice.error = error.message;
            lines.push(`- ${shot.id}：❌ ${error.message}`);
          }
        }

        project.voice = { ...(project.voice ?? {}), mode: how, voiceId: voice_id ?? project.voice?.voiceId ?? '' };
        if (done > 0) project.stage = 'voice';
        await saveProject(project);
        return ok([
          `配音完成 ${done} 镜。`,
          '',
          ...lines,
          '',
          how === 'local' && done === 0 ? '本机 TTS 不可用的话（Windows 需装 SAPI 中文语音包），可以改成 mode=cloud，或 mode=user 用自己录的音。' : '下一步：`studio_assemble` 合成成片。'
        ].join('\n'));
      } catch (error) {
        return fail(error);
      }
    }
  };
}

/* ---- studio_assemble ----------------------------------------------- */

function studioAssemble(runtime) {
  return {
    name: TOOL.assemble,
    description:
      '合成成片：逐镜规整（统一分辨率/帧率/去音轨）→ 拼接 → 混背景音乐 → 贴配音 → 出 SRT 字幕。产物在 <工程>/out/film.mp4。需要本机有 ffmpeg（找不到会明确报错，不会假装成功）。BGM 可以从 <工程>/bgm/ 里自动挑第一个音频文件。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        project: { type: 'string', description: '工程短名' },
        bgm: { type: 'string', description: '背景音乐文件路径（相对工程目录或绝对路径）；不给就从 bgm/ 目录里找' },
        bgm_gain_db: { type: 'number', description: 'BGM 音量（dB，负数变小），默认 -18' },
        duck: { type: 'boolean', description: '人声出现时 BGM 自动让路，默认 true' },
        fps: { type: 'number', description: '成片帧率，默认 30' },
        width: { type: 'number', description: '成片宽度，默认按画幅算' },
        height: { type: 'number', description: '成片高度，默认按画幅算' },
        burn_subtitles: { type: 'boolean', description: '把字幕烧进画面，默认 false（只出 .srt 文件）' }
      },
      required: ['project']
    },
    output: { schema: textSchema(), render: (_args, value) => value.text },
    async execute({ project: slug, bgm, bgm_gain_db, duck, fps, width, height, burn_subtitles }) {
      try {
        const project = await resolveProject(runtime.workspace(), slug);
        const ffmpeg = await findFFmpeg();
        if (!ffmpeg) {
          throw new MediaError('FFMPEG_MISSING',
            '本机没有 ffmpeg，拼接/混音/字幕都用不了。两条路：\n'
            + '  1) 让插件自己下便携版（不装系统、不碰 PATH）：让 AI 调 studio_status 时带 install_ffmpeg: true，或手动执行\n'
            + '     winget install --id Gyan.FFmpeg -e\n'
            + '  2) 手动下载解压后，把 ffmpeg.exe 的绝对路径填进插件设置的 ffmpegPath\n'
            + '下载页：https://www.gyan.dev/ffmpeg/builds/（选 ffmpeg-release-essentials.zip）\n'
            + `便携版会被放到：${localFFmpegPath()}`);
        }

        const ready = project.shots.filter((s) => s.video.status === 'done' && existsSync(absPath(project.__root, s.video.path)));
        if (ready.length === 0) throw new MediaError('NOTHING_TO_ASSEMBLE', '还没有任何一镜的生视频产物，先跑 studio_video');
        const missing = project.shots.filter((s) => s.video.status !== 'done').map((s) => s.id);

        const canvas = canvasOf(project.aspect);
        const w = width ?? canvas.width;
        const h = height ?? canvas.height;
        const frameRate = fps ?? 30;
        const clipsDir = path.join(project.__root, 'clips');
        await mkdir(clipsDir, { recursive: true });

        const normalized = [];
        const timeline = [];
        let cursor = 0;
        for (const shot of ready) {
          const src = absPath(project.__root, shot.video.path);
          const dst = path.join(clipsDir, `${shot.id}.mp4`);
          await normalizeClip(src, dst, { width: w, height: h, fps: frameRate, maxSeconds: secondsOf(shot) + 1 });
          normalized.push(dst);
          timeline.push({
            id: shot.id,
            startMs: cursor,
            endMs: cursor + secondsOf(shot) * 1000,
            text: shot.copy || shot.voice.text || ''
          });
          cursor += secondsOf(shot) * 1000;
        }

        const outDir = path.join(project.__root, 'out');
        await mkdir(outDir, { recursive: true });
        const silent = path.join(outDir, 'film-silent.mp4');
        await concatClips(normalized, silent);

        // 配音：有就拼一条音轨贴上去，没有就保留原声（这里片段已去音轨，等于静音）。
        const voiced = ready
          .filter((s) => s.voice.status === 'done' && existsSync(absPath(project.__root, s.voice.path)))
          .map((s) => ({
            file: absPath(project.__root, s.voice.path),
            startMs: timeline.find((t) => t.id === s.id)?.startMs ?? 0
          }));
        let staged = silent;
        if (voiced.length > 0) {
          const voiceTrack = path.join(outDir, 'voice-track.m4a');
          await buildVoiceTrack(voiced, voiceTrack);
          const withVoice = path.join(outDir, 'film-voice.mp4');
          await muxAudio(silent, voiceTrack, withVoice);
          staged = withVoice;
        }

        const bgmFile = bgm ?? await pickBGM(project.__root);
        const film = path.join(outDir, 'film.mp4');
        if (bgmFile) {
          const resolved = path.isAbsolute(bgmFile) ? bgmFile : path.resolve(project.__root, bgmFile);
          if (!existsSync(resolved)) throw new MediaError('BGM_MISSING', `背景音乐不存在：${resolved}`);
          if (voiced.length > 0) {
            await mixBGM(staged, resolved, film, { bgmGainDb: bgm_gain_db ?? -18, duck: duck !== false, durationSeconds: cursor / 1000 });
          } else {
            // 没有人声轨时做不了 sidechain，直接降音量混一层。
            await mixBGMWithoutVoice(staged, resolved, film, { bgmGainDb: bgm_gain_db ?? -18, durationSeconds: cursor / 1000 });
          }
        } else {
          const { copyFile } = await import('node:fs/promises');
          await copyFile(staged, film);
        }

        const srt = await writeSRT(timeline, path.join(outDir, 'film.srt'));

        project.outputs = {
          film: relPath(project.__root, film),
          srt: relPath(project.__root, srt),
          seconds: Math.round(cursor / 1000),
          resolution: `${w}x${h}`,
          shots: ready.length
        };
        project.stage = 'done';
        await saveProject(project);

        return ok([
          `成片已出：${film}`,
          `时长约 ${Math.round(cursor / 1000)} 秒，${w}x${h} @ ${frameRate}fps，共 ${ready.length} 镜。`,
          bgmFile ? `背景音乐：${path.basename(bgmFile)}（${bgm_gain_db ?? -18}dB${duck !== false ? '，人声出现时自动让路' : ''}）` : '没有背景音乐（把音频丢进 bgm/ 目录再跑一次合成即可）',
          `字幕：${srt}`,
          burn_subtitles ? '（burn_subtitles 已开：建议手动用 ffmpeg 的 subtitles 滤镜烧一次，跨平台路径转义差异大，这里不硬编码）' : '',
          missing.length ? `\n注意：${missing.join('、')} 还没有视频，没进这条片子。` : '',
          '',
          '想微调（换 BGM、改音量、改分辨率）直接再跑一次 studio_assemble，不会重新生图生视频。'
        ].filter(Boolean).join('\n'));
      } catch (error) {
        return fail(error);
      }
    }
  };
}

/* ---- studio_status -------------------------------------------------- */

/**
 * 装 ffmpeg 并把结果讲清楚。失败不抛，直接返回一段可读的话——
 * 这本来就是个「要不要我帮你装」的开关，报错比读不懂更糟。
 */
async function installFFmpegReport() {
  const already = await findFFmpeg();
  if (already) {
    return `ffmpeg 已经有了：${already}（无需下载）`;
  }
  const lines = [`开始下载便携版 ffmpeg → ${localFFmpegPath()}`, '（Windows 基础版，约 80MB，只解出 ffmpeg.exe，不装系统、不改 PATH）', ''];
  try {
    const result = await downloadFFmpeg({});
    lines.push('✅ 装好了');
    lines.push(`路径：${result.path}`);
    if (result.bytes) lines.push(`大小：${(result.bytes / 1048576).toFixed(1)} MB`);
    lines.push('', '现在 studio_assemble 可以拼接、混 BGM、贴配音了。');
  } catch (error) {
    lines.push(`❌ 没装成：${error.message}`);
    lines.push('', '手动两步：');
    lines.push('  1) 打开 https://www.gyan.dev/ffmpeg/builds/ 下 ffmpeg-release-essentials.zip');
    lines.push(`  2) 解压后把 bin\\ffmpeg.exe 拷到 ${localFFmpegPath()}`);
    lines.push('或直接用 winget：winget install --id Gyan.FFmpeg -e');
  }
  return lines.join('\n');
}

function studioStatus(runtime) {
  return {
    name: TOOL.status,
    description:
      '看一眼工程现在的进度：每一镜到哪一步了、缺什么、下一句该说什么。不传 project 就列出所有工程。纯读磁盘，不调用模型、不花钱。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        project: { type: 'string', description: '工程短名；不填则列出全部工程' },
        install_ffmpeg: {
          type: 'boolean',
          description: '本机没有 ffmpeg 时，下载便携版到这个插件自己的目录（Windows，约 80MB，不装系统、不改 PATH）。只在确实缺 ffmpeg 时才需要。'
        }
      }
    },
    output: { schema: textSchema(), render: (_args, value) => value.text },
    async execute({ project: slug, install_ffmpeg }) {
      try {
        const workspace = runtime.workspace();
        if (install_ffmpeg === true) {
          return ok(await installFFmpegReport());
        }
        if (!slug) {
          const all = await listProjects(workspace);
          if (all.length === 0) return ok('还没有任何工程。用 studio_start 起一个。');
          return ok(['现有工程：', ...all.map((s) => `- ${s}`), '', '某个工程的详情：studio_status { project: "<名字>" }'].join('\n'));
        }
        const project = await resolveProject(workspace, slug);
        const stats = summarize({ ...project, workspace });
        const ffmpeg = await findFFmpeg();
        const lines = [
          `工程 **${project.slug}** — 阶段 ${project.stage}`,
          `画幅 ${project.aspect}，${project.shots.length} 镜，共约 ${project.shots.reduce((n, s) => n + secondsOf(s), 0)} 秒。`,
          `进度：图 ${stats.imaged}/${stats.total}，视频 ${stats.videoed}/${stats.total}，配音 ${stats.voiced}/${stats.total}。`,
          `ffmpeg：${ffmpeg ? '✅ ' + ffmpeg : '❌ 未找到（合成会失败）'}`,
          ''
        ];
        if (project.shots.length > 0) {
          lines.push('| 镜 | 秒 | 图 | 视频 | 配音 |');
          lines.push('| --- | --- | --- | --- | --- |');
          const mark = (s) => (s === 'done' ? '✅' : s === 'failed' ? '❌' : '·');
          for (const s of project.shots) {
            lines.push(`| ${s.id} | ${secondsOf(s)} | ${mark(s.image.status)} | ${mark(s.video.status)} | ${mark(s.voice.status)} |`);
          }
          lines.push('');
        }
        if (project.outputs?.film) lines.push(`成片：${path.resolve(project.__root, project.outputs.film)}`);
        lines.push(`脚本：${path.join(project.__root, 'script.md')}`, `分镜：${path.join(project.__root, 'storyboard.md')}`);
        lines.push('', nextStepOf(project, stats));
        return ok(lines.join('\n'));
      } catch (error) {
        return fail(error);
      }
    }
  };
}

/* ------------------------------------------------------------------ */
/* 内部实现                                                             */
/* ------------------------------------------------------------------ */

function selectShots(project, wanted) {
  if (!Array.isArray(wanted) || wanted.length === 0 || wanted.includes('all')) return project.shots;
  const byId = new Map(project.shots.map((s) => [s.id, s]));
  const picked = [];
  for (const id of wanted) {
    const shot = byId.get(id);
    if (!shot) throw new StudioError('BAD_ARGS', `没有这一镜：${id}（现有 ${project.shots.map((s) => s.id).join(', ')}）`);
    picked.push(shot);
  }
  return picked;
}

function nextStepOf(project, stats) {
  if (project.shots.length === 0) return '下一步：写分镜 → studio_storyboard';
  if (stats.imaged < stats.total) return '下一步：studio_image（建议先跑 s01 看风格）';
  if (stats.videoed < stats.total) return '下一步：studio_video（建议先跑 s01 看运动）';
  if (stats.voiced < stats.total) return '下一步：studio_voice';
  if (!project.outputs?.film) return '下一步：studio_assemble 出成片';
  return '已完成。要微调就改 studio_assemble 的参数再跑一次，不会重新生成素材。';
}

/** 本机可用的 TTS 探测：先找 ffmpeg 已经确认过；这里只做 SpVoice 调用。 */
async function synthesize(runtime, how, { text, out, voiceId, rate }) {
  if (how === 'cloud') {
    throw new StudioError('NOT_CONFIGURED', '云端 TTS 还没接：请在插件设置里配置火山或通义的语音合成密钥（见 docs/DETAIL.md）。也可以先用 mode=local 或 mode=user。');
  }
  // local：Windows 用 PowerShell 的 System.Speech，其它平台先明确报不可用。
  if (process.platform !== 'win32') {
    throw new StudioError('NOT_CONFIGURED', `当前平台 ${process.platform} 没有内置离线 TTS，请用 mode=cloud 或 mode=user。`);
  }
  await mkdir(path.dirname(out), { recursive: true });
  const safeText = text.replace(/["'`$\\]/g, ' ').replace(/\r?\n/g, ' ');
  const safeOut = out.replace(/'/g, "''");
  const rateNum = parseRate(rate);
  const script = [
    'Add-Type -AssemblyName System.Speech',
    '$s = New-Object System.Speech.Synthesis.SpeechSynthesizer',
    `$s.Rate = ${rateNum}`,
    voiceId ? `$s.SelectVoice('${voiceId.replace(/'/g, "''")}')` : '',
    `$s.SetOutputToWaveFile('${safeOut}')`,
    `$s.Speak('${safeText.replace(/'/g, "''")}')`,
    '$s.Dispose()'
  ].filter(Boolean).join('; ');
  try {
    await execFileAsync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, timeout: 12e4 });
  } catch (error) {
    throw new StudioError('TTS_FAILED', `本机 TTS 失败：${String(error.stderr || error.message).slice(0, 300)}`);
  }
  if (!existsSync(out)) throw new StudioError('TTS_FAILED', '本机 TTS 没有产出文件（可能没装中文语音包）');
  return out;
}

function parseRate(rate) {
  if (typeof rate !== 'string' || rate === '') return 0;
  const m = /([+-]?\d+)/.exec(rate);
  if (!m) return 0;
  // SAPI Rate 是 -10..10；"+8%" 约等于 1 档。
  return Math.max(-10, Math.min(10, Math.round(Number(m[1]) / 8)));
}

async function pickBGM(root) {
  const dir = path.join(root, 'bgm');
  if (!existsSync(dir)) return undefined;
  const { readdir } = await import('node:fs/promises');
  const files = await readdir(dir);
  const audio = files.find((f) => /\.(mp3|wav|m4a|aac|flac)$/i.test(f));
  return audio ? path.join(dir, audio) : undefined;
}

/** 没有人声轨时的 BGM 混音：只需循环 + 降音量 + 按时长截断。 */
async function mixBGMWithoutVoice(videoFile, bgmFile, dst, { bgmGainDb = -18, durationSeconds }) {
  const ffmpeg = await findFFmpeg();
  if (!ffmpeg) throw new MediaError('FFMPEG_MISSING', '找不到 ffmpeg');
  const filter = `[1:a]volume=${bgmGainDb}dB,aloop=loop=-1:size=2e9[aout]`;
  const args = ['-hide_banner', '-y', '-i', videoFile, '-i', bgmFile, '-filter_complex', filter, '-map', '0:v', '-map', '[aout]', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k'];
  if (durationSeconds) args.push('-t', String(durationSeconds));
  args.push(dst);
  await new Promise((resolve, reject) => {
    const child = execFile('ffmpeg', args, { windowsHide: true }, (error) => (error ? reject(new MediaError('FFMPEG_FAILED', error.message)) : resolve()));
    child.on('error', reject);
  });
  return dst;
}
