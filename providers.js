/**
 * 各家生图 / 生视频后端的统一适配层。
 *
 * 目标只有一个：让上层的 `studio_*` 工具用同一套参数（prompt / size / image /
 * seconds / model）说同一件事，底层谁有 key 就走谁。所有分歧都收敛在这里：
 *
 *   - 鉴权方式（Bearer / x-api-key）
 *   - 同步拿图 vs 异步拿 taskId
 *   - 图是 URL 还是 b64
 *   - 价格单位（积分 / 元 / token）
 *
 * 只有「已配置密钥」的后端才会被列入候选；未配置的一律报 "未配置"，绝不
 * 静默跳过——静默跳过会让用户以为生了 4 张其实只生 1 张。
 *
 * @module dsh-ai-video-studio/providers
 */

/** 一次调用的默认超时。视频是异步任务，单独放宽。 */
export const IMAGE_TIMEOUT_MS = 18e4;
export const VIDEO_SUBMIT_TIMEOUT_MS = 6e4;
export const VIDEO_POLL_TIMEOUT_MS = 57e4;

const UA = 'dsh-ai-video-studio/1.0';

/**
 * 统一的失败类型。`billable` 决定上层能不能直接重试：
 * 参数错 / 没登录 / 没配额 = 确定没花钱，可以立刻换个后端再来；
 * 已提交出去但轮询失败 = 钱大概率花了，重试前必须重新报价并取得同意。
 */
export class StudioError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.name = 'StudioError';
    this.code = code;
    this.billable = extra.billable === true;
    Object.assign(this, extra);
  }
}

/** 后端未配置密钥时的统一抛法。 */
function notConfigured(provider, hint) {
  return new StudioError('NOT_CONFIGURED', `${provider} 未配置密钥：${hint}`, { provider });
}

/* ------------------------------------------------------------------ */
/* HTTP 小工具                                                          */
/* ------------------------------------------------------------------ */

async function requestJSON(url, { method = 'POST', headers = {}, body, signal, timeoutMs } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('timeout')), timeoutMs ?? IMAGE_TIMEOUT_MS);
  const onAbort = () => controller.abort(signal?.reason);
  signal?.addEventListener('abort', onAbort, { once: true });
  let response;
  try {
    response = await fetch(url, {
      method,
      headers: { 'user-agent': UA, ...headers },
      ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
      signal: controller.signal
    });
  } catch (error) {
    const aborted = controller.signal.aborted;
    throw new StudioError(aborted ? 'TIMEOUT' : 'NETWORK', `${method} ${url} 失败：${error?.message ?? error}`, {
      provider: url
    });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
  const text = await response.text();
  let json;
  try {
    json = text === '' ? {} : JSON.parse(text);
  } catch {
    json = undefined;
  }
  if (!response.ok) {
    const detail = json === undefined ? text.slice(0, 400) : JSON.stringify(json).slice(0, 400);
    const code = response.status === 401 || response.status === 403 ? 'AUTH'
      : response.status === 429 ? 'RATE_LIMIT'
        : response.status === 402 ? 'OUT_OF_CREDIT'
          : response.status >= 500 ? 'UPSTREAM' : 'BAD_REQUEST';
    throw new StudioError(code, `${url} 返回 ${response.status}：${detail}`, { provider: url, status: response.status });
  }
  if (json === undefined) throw new StudioError('BAD_RESPONSE', `${url} 返回的不是 JSON：${text.slice(0, 200)}`);
  return json;
}

function dataURLtoBuffer(dataURL) {
  const comma = dataURL.indexOf(',');
  const meta = dataURL.slice(0, comma);
  const data = dataURL.slice(comma + 1);
  const mime = /data:([^;]+)/.exec(meta)?.[1] ?? 'image/png';
  return { mime, buffer: Buffer.from(data, 'base64') };
}

function extOfMime(mime) {
  if (mime === 'image/jpeg') return '.jpg';
  if (mime === 'image/webp') return '.webp';
  if (mime === 'image/gif') return '.gif';
  return '.png';
}

/* ------------------------------------------------------------------ */
/* 1) 豆包 / 火山方舟（Ark）                                             */
/* ------------------------------------------------------------------ */

const ARK_BASE = 'https://ark.cn-beijing.volces.com/api/v3';

export const doubao = {
  id: 'doubao',
  label: '豆包 / 火山方舟',
  image: true,
  video: true,
  defaultImageModel: 'doubao-seedream-4-0-250828',
  defaultVideoModel: 'doubao-seedance-1-0-pro-250528',
  defaultEditModel: 'doubao-seededit-3-0-i2i-250628',
  keyHint: '火山方舟控制台的 API Key（ARK_API_KEY）',
  priceNote: '按量计费，新账号通常有免费额度；生图约 ¥0.2/张，生视频按分辨率与秒数计费。',
  configured(ctx) {
    const key = ctx.config.doubaoApiKey?.trim();
    if (!key) throw notConfigured('豆包/火山方舟', '在插件设置里填 Ark API Key');
    return { apiKey: key, baseUrl: ctx.config.doubaoBaseUrl?.trim() || ARK_BASE };
  },

  /**
   * 文生图 / 图生图。Ark 是同步接口，一次返回 data[].url 或 b64_json。
   * 尺寸传 "1024x1024" 这种字面量，或 "2K"/"4K"（Seedream 4 认这个）。
   */
  async generateImage(ctx, credential, req, signal) {
    const body = {
      model: req.model || doubao.defaultImageModel,
      prompt: req.prompt,
      ...(req.size ? { size: req.size } : {}),
      response_format: 'url',
      watermark: req.watermark === true
    };
    if (req.images?.length) {
      // 图生图 / 参考图：Seedream 4 用 image 字段，字符串或数组都行。
      body.image = req.images.length === 1 ? req.images[0] : req.images;
      if (!req.model) body.model = doubao.defaultEditModel;
    }
    const json = await requestJSON(`${credential.baseUrl}/images/generations`, {
      headers: { authorization: `Bearer ${credential.apiKey}`, 'content-type': 'application/json' },
      body,
      signal,
      timeoutMs: req.timeoutMs
    });
    const items = Array.isArray(json.data) ? json.data : [];
    if (items.length === 0) throw new StudioError('EMPTY_RESULT', '豆包没有返回图片', { billable: true });
    return {
      images: items.map((item) => (item.url ? { kind: 'url', url: item.url } : dataURLtoBuffer(`data:image/png;base64,${item.b64_json}`))),
      model: body.model,
      usage: json.usage,
      raw: undefined
    };
  },

  /** 文生视频 / 图生视频：POST /contents/generations/tasks，然后轮询。 */
  async submitVideo(ctx, credential, req, signal) {
    const model = req.model || doubao.defaultVideoModel;
    const params = [];
    if (req.seconds) params.push(`--dur ${req.seconds}`);
    if (req.aspectRatio) params.push(`--rt ${req.aspectRatio}`);
    if (req.resolution) params.push(`--rs ${req.resolution}`);
    if (req.seed !== undefined) params.push(`--seed ${req.seed}`);
    if (req.negativePrompt) params.push(`--cf false`);
    const content = [{ type: 'text', text: [req.prompt, ...params].join(' ') }];
    if (req.images?.length) content.push({ type: 'image_url', image_url: { url: req.images[0] } });
    const json = await requestJSON(`${credential.baseUrl}/contents/generations/tasks`, {
      headers: { authorization: `Bearer ${credential.apiKey}`, 'content-type': 'application/json' },
      body: { model, content },
      signal,
      timeoutMs: VIDEO_SUBMIT_TIMEOUT_MS
    });
    if (!json.id) throw new StudioError('BAD_RESPONSE', `豆包没返回 task id：${JSON.stringify(json).slice(0, 200)}`);
    return { taskId: json.id, model, credential };
  },

  async pollVideo(ctx, credential, taskId, signal) {
    const deadline = Date.now() + VIDEO_POLL_TIMEOUT_MS;
    let last = 'queued';
    while (Date.now() < deadline) {
      const json = await requestJSON(`${credential.baseUrl}/contents/generations/tasks/${encodeURIComponent(taskId)}`, {
        method: 'GET',
        headers: { authorization: `Bearer ${credential.apiKey}` },
        signal,
        timeoutMs: 3e4
      });
      const status = String(json.status ?? '').toLowerCase();
      last = status || last;
      if (status === 'succeeded') {
        const url = json.content?.video_url;
        if (!url) throw new StudioError('EMPTY_RESULT', '豆包任务成功但没有 video_url', { billable: true });
        return { urls: [url], raw: json };
      }
      if (status === 'failed' || status === 'cancelled') {
        throw new StudioError('TASK_FAILED', `豆包任务 ${status}：${json.error?.message ?? ''}`, { billable: true });
      }
      await sleep(5e3, signal);
    }
    throw new StudioError('POLL_TIMEOUT', `豆包任务 ${taskId} 轮询超时（最后状态 ${last}）`, { billable: true });
  }
};

/* ------------------------------------------------------------------ */
/* 2) 通义千问 / 阿里云百炼（DashScope）                                 */
/* ------------------------------------------------------------------ */

const DASHSCOPE_BASE = 'https://dashscope.aliyuncs.com/api/v1';

export const qianwen = {
  id: 'qianwen',
  label: '通义千问 / 阿里云百炼',
  image: true,
  video: true,
  defaultImageModel: 'wan2.5-t2i-preview',
  defaultEditModel: 'wan2.5-i2i-preview',
  defaultVideoModel: 'wan2.5-i2v-preview',
  keyHint: '百炼控制台的 DASHSCOPE_API_KEY（sk- 开头）',
  priceNote: '百炼新用户有免费额度；超出后万相生图约 ¥0.2/张，生视频按秒计费。',
  configured(ctx) {
    const key = ctx.config.qianwenApiKey?.trim();
    if (!key) throw notConfigured('通义千问/百炼', '在插件设置里填 DashScope API Key');
    return { apiKey: key, baseUrl: ctx.config.qianwenBaseUrl?.trim() || DASHSCOPE_BASE };
  },

  /**
   * 万相文生图 / 图生图。异步任务制：POST /services/aigc/text2image/image-synthesis
   * 先在请求头里带 X-DashScope-Async: enable，拿 task_id，再轮询 /tasks/{id}。
   */
  async generateImage(ctx, credential, req, signal) {
    const useI2I = Array.isArray(req.images) && req.images.length > 0;
    const model = req.model || (useI2I ? qianwen.defaultEditModel : qianwen.defaultImageModel);
    const endpoint = useI2I
      ? `${credential.baseUrl}/services/aigc/image2image/image-synthesis`
      : `${credential.baseUrl}/services/aigc/text2image/image-synthesis`;
    const input = useI2I ? { prompt: req.prompt, images: req.images } : { prompt: req.prompt };
    if (req.negativePrompt) input.negative_prompt = req.negativePrompt;
    const submitted = await requestJSON(endpoint, {
      headers: {
        authorization: `Bearer ${credential.apiKey}`,
        'content-type': 'application/json',
        'X-DashScope-Async': 'enable'
      },
      body: {
        model,
        input,
        parameters: {
          ...(req.size ? { size: req.size } : {}),
          n: 1,
          ...(req.watermark === false ? { watermark: false } : {})
        }
      },
      signal,
      timeoutMs: req.timeoutMs
    });
    const taskId = submitted.output?.task_id;
    if (!taskId) throw new StudioError('BAD_RESPONSE', `百炼没返回 task_id：${JSON.stringify(submitted).slice(0, 200)}`);
    const deadline = Date.now() + (req.timeoutMs ?? IMAGE_TIMEOUT_MS);
    while (Date.now() < deadline) {
      const json = await requestJSON(`${credential.baseUrl}/tasks/${encodeURIComponent(taskId)}`, {
        method: 'GET',
        headers: { authorization: `Bearer ${credential.apiKey}` },
        signal,
        timeoutMs: 3e4
      });
      const status = String(json.output?.task_status ?? '').toUpperCase();
      if (status === 'SUCCEEDED') {
        const results = json.output?.results ?? [];
        const urls = results.map((r) => r.url).filter(Boolean);
        if (urls.length === 0) throw new StudioError('EMPTY_RESULT', '百炼任务成功但没有图片 URL', { billable: true });
        return { images: urls.map((url) => ({ kind: 'url', url })), model, usage: json.usage, raw: json };
      }
      if (status === 'FAILED' || status === 'CANCELED' || status === 'UNKNOWN') {
        throw new StudioError('TASK_FAILED', `百炼任务 ${status}：${json.output?.message ?? ''}`, { billable: true });
      }
      await sleep(4e3, signal);
    }
    throw new StudioError('POLL_TIMEOUT', `百炼任务 ${taskId} 轮询超时`, { billable: true });
  },

  /** 万相视频合成：POST /services/aigc/video-generation/video-synthesis。 */
  async submitVideo(ctx, credential, req, signal) {
    const useI2V = Array.isArray(req.images) && req.images.length > 0;
    const model = req.model || qianwen.defaultVideoModel;
    const input = { prompt: req.prompt };
    if (useI2V) input.img_url = req.images[0];
    if (req.negativePrompt) input.negative_prompt = req.negativePrompt;
    const json = await requestJSON(`${credential.baseUrl}/services/aigc/video-generation/video-synthesis`, {
      headers: {
        authorization: `Bearer ${credential.apiKey}`,
        'content-type': 'application/json',
        'X-DashScope-Async': 'enable'
      },
      body: {
        model,
        input,
        parameters: {
          ...(req.seconds ? { duration: req.seconds } : {}),
          ...(req.size ? { size: req.size } : {}),
          ...(req.seed !== undefined ? { seed: req.seed } : {})
        }
      },
      signal,
      timeoutMs: VIDEO_SUBMIT_TIMEOUT_MS
    });
    const taskId = json.output?.task_id;
    if (!taskId) throw new StudioError('BAD_RESPONSE', `百炼视频没返回 task_id：${JSON.stringify(json).slice(0, 200)}`);
    return { taskId, model, credential };
  },

  async pollVideo(ctx, credential, taskId, signal) {
    const deadline = Date.now() + VIDEO_POLL_TIMEOUT_MS;
    while (Date.now() < deadline) {
      const json = await requestJSON(`${credential.baseUrl}/tasks/${encodeURIComponent(taskId)}`, {
        method: 'GET',
        headers: { authorization: `Bearer ${credential.apiKey}` },
        signal,
        timeoutMs: 3e4
      });
      const status = String(json.output?.task_status ?? '').toUpperCase();
      if (status === 'SUCCEEDED') {
        const url = json.output?.video_url;
        if (!url) throw new StudioError('EMPTY_RESULT', '百炼视频任务成功但没有 video_url', { billable: true });
        return { urls: [url], raw: json };
      }
      if (status === 'FAILED' || status === 'CANCELED' || status === 'UNKNOWN') {
        throw new StudioError('TASK_FAILED', `百炼视频任务 ${status}：${json.output?.message ?? ''}`, { billable: true });
      }
      await sleep(6e3, signal);
    }
    throw new StudioError('POLL_TIMEOUT', `百炼视频任务 ${taskId} 轮询超时`, { billable: true });
  }
};

/* ------------------------------------------------------------------ */
/* 3) 即梦（Dreamina）                                                  */
/* ------------------------------------------------------------------ */

const JIMENG_BASE = 'https://visual.volcengineapi.com';

export const jimeng = {
  id: 'jimeng',
  label: '即梦 / 火山引擎视觉',
  image: true,
  video: true,
  defaultImageModel: 'jimeng_high_aes_general_v21_L',
  defaultEditModel: 'jimeng_seededit_v30',
  defaultVideoModel: 'jimeng_vgfm_t2v_l20',
  keyHint: '火山引擎「视觉智能平台」的 AK/SK（AccessKey ID + Secret Access Key）',
  priceNote: '按量后付费，部分接口有免费额度；即梦网页版会员额度与这个 API 不通用。',
  configured(ctx) {
    const ak = ctx.config.jimengAccessKeyId?.trim();
    const sk = ctx.config.jimengSecretAccessKey?.trim();
    if (!ak || !sk) throw notConfigured('即梦/火山引擎视觉', '在插件设置里填 AK + SK（或改用豆包/百炼）');
    return { accessKeyId: ak, secretAccessKey: sk, region: ctx.config.jimengRegion?.trim() || 'cn-north-1', baseUrl: ctx.config.jimengBaseUrl?.trim() || JIMENG_BASE };
  },

  async generateImage(ctx, credential, req, signal) {
    const { volcSign } = await import('./volc-sign.js');
    const query = { Action: 'CVSync2AsyncSubmitTask', Version: '2022-08-31' };
    const body = {
      req_key: req.model || jimeng.defaultImageModel,
      prompt: req.prompt,
      ...(req.images?.length ? { binary_data_base64: [] } : {}),
      ...(req.size ? { width: Number(req.size.split(/[x×]/)[0]) || undefined, height: Number(req.size.split(/[x×]/)[1]) || undefined } : {})
    };
    if (req.images?.length) {
      // 即梦 i2i 要裸 base64（不带 data: 前缀），由上层保证 images 是 data URL。
      body.binary_data_base64 = req.images.map((d) => d.slice(d.indexOf(',') + 1));
      body.req_key = req.model || jimeng.defaultEditModel;
    }
    const signed = volcSign({ method: 'POST', host: new URL(credential.baseUrl).host, path: '/', query, body, ...credential });
    const submitted = await requestJSON(`${credential.baseUrl}/?${signed.queryString}`, {
      headers: signed.headers,
      body,
      signal,
      timeoutMs: req.timeoutMs
    });
    const taskId = submitted.data?.task_id;
    if (!taskId) throw new StudioError('BAD_RESPONSE', `即梦没返回 task_id：${JSON.stringify(submitted).slice(0, 200)}`);
    const deadline = Date.now() + (req.timeoutMs ?? IMAGE_TIMEOUT_MS);
    while (Date.now() < deadline) {
      const q2 = { Action: 'CVSync2AsyncGetResult', Version: '2022-08-31' };
      const b2 = { req_key: body.req_key, task_id: taskId, req_json: JSON.stringify({ return_url: true }) };
      const s2 = volcSign({ method: 'POST', host: new URL(credential.baseUrl).host, path: '/', query: q2, body: b2, ...credential });
      const json = await requestJSON(`${credential.baseUrl}/?${s2.queryString}`, { headers: s2.headers, body: b2, signal, timeoutMs: 3e4 });
      const status = String(json.data?.status ?? '').toLowerCase();
      if (status === 'done') {
        const urls = json.data?.image_urls ?? [];
        if (urls.length === 0) throw new StudioError('EMPTY_RESULT', '即梦任务成功但没有图片 URL', { billable: true });
        return { images: urls.map((url) => ({ kind: 'url', url })), model: body.req_key, raw: json };
      }
      if (status === 'failed') {
        throw new StudioError('TASK_FAILED', `即梦任务失败：${json.data?.message ?? ''}`, { billable: true });
      }
      await sleep(4e3, signal);
    }
    throw new StudioError('POLL_TIMEOUT', `即梦任务 ${taskId} 轮询超时`, { billable: true });
  },

  async submitVideo(ctx, credential, req, signal) {
    const { volcSign } = await import('./volc-sign.js');
    const query = { Action: 'CVSync2AsyncSubmitTask', Version: '2022-08-31' };
    const body = {
      req_key: req.model || jimeng.defaultVideoModel,
      prompt: req.prompt,
      ...(req.images?.length ? { binary_data_base64: [req.images[0].slice(req.images[0].indexOf(',') + 1)] } : {}),
      ...(req.seconds ? { frames: Math.round(req.seconds * 24) } : {})
    };
    const signed = volcSign({ method: 'POST', host: new URL(credential.baseUrl).host, path: '/', query, body, ...credential });
    const json = await requestJSON(`${credential.baseUrl}/?${signed.queryString}`, {
      headers: signed.headers,
      body,
      signal,
      timeoutMs: VIDEO_SUBMIT_TIMEOUT_MS
    });
    const taskId = json.data?.task_id;
    if (!taskId) throw new StudioError('BAD_RESPONSE', `即梦视频没返回 task_id：${JSON.stringify(json).slice(0, 200)}`);
    return { taskId, model: body.req_key, credential };
  },

  async pollVideo(ctx, credential, taskId, signal) {
    const { volcSign } = await import('./volc-sign.js');
    const deadline = Date.now() + VIDEO_POLL_TIMEOUT_MS;
    while (Date.now() < deadline) {
      const q = { Action: 'CVSync2AsyncGetResult', Version: '2022-08-31' };
      const b = { req_key: jimeng.defaultVideoModel, task_id: taskId, req_json: JSON.stringify({ return_url: true }) };
      const s = volcSign({ method: 'POST', host: new URL(credential.baseUrl).host, path: '/', query: q, body: b, ...credential });
      const json = await requestJSON(`${credential.baseUrl}/?${s.queryString}`, { headers: s.headers, body: b, signal, timeoutMs: 3e4 });
      const status = String(json.data?.status ?? '').toLowerCase();
      if (status === 'done') {
        const urls = json.data?.video_urls ?? (json.data?.video_url ? [json.data.video_url] : []);
        if (urls.length === 0) throw new StudioError('EMPTY_RESULT', '即梦视频任务成功但没有 video_url', { billable: true });
        return { urls, raw: json };
      }
      if (status === 'failed') throw new StudioError('TASK_FAILED', `即梦视频任务失败：${json.data?.message ?? ''}`, { billable: true });
      await sleep(6e3, signal);
    }
    throw new StudioError('POLL_TIMEOUT', `即梦视频任务 ${taskId} 轮询超时`, { billable: true });
  }
};

/* ------------------------------------------------------------------ */
/* 4) WorkBuddy（复用已安装的 dsh-connect-workbuddy 工具）                */
/* ------------------------------------------------------------------ */

/**
 * WorkBuddy 不走 HTTP，而是转调同进程里 dsh-connect-workbuddy 注册的工具
 * `workbuddy_draw_image` / `workbuddy_draw_video`。这样账号池、积分结算、
 * 国内外切换、失败换号全都白拿，不用重新实现一遍鉴权。
 *
 * 代价：工具调用要通过 `tools` 服务的 execute 通道，拿回来的
 * `workbuddy://` 前缀路径要还原成本地路径。
 */
export const workbuddy = {
  id: 'workbuddy',
  label: 'WorkBuddy（复用已登录账号）',
  image: true,
  video: true,
  keyHint: '无需密钥：只要装了 dsh-connect-workbuddy 并在设置里打开了生图/生视频工具',
  priceNote: '国内版生图约 5.71 积分/张、生视频 4 秒约 57 积分；国际版生图约 0.03 积分/张（差近 190 倍，优先用国际账号）。',
  configured(ctx) {
    const api = ctx.toolsApi?.();
    if (!api) throw notConfigured('WorkBuddy', '没有拿到 tools 服务');
    const names = new Set((api.list?.() ?? []).map((t) => t.name));
    const hasImage = names.has('workbuddy_draw_image');
    const hasVideo = names.has('workbuddy_draw_video');
    if (!hasImage && !hasVideo) {
      throw notConfigured('WorkBuddy', '未安装 dsh-connect-workbuddy，或插件里没打开生图/生视频工具');
    }
    return { api, hasImage, hasVideo };
  },

  async generateImage(ctx, credential, req, signal) {
    if (!credential.hasImage) throw notConfigured('WorkBuddy 生图', '插件设置里没打开「生图工具」');
    const args = { prompt: req.prompt, ...(req.size ? { size: req.size } : {}) };
    if (req.images?.length) args.image = [req.images[0]];
    if (req.model) args.model = req.model;
    const result = await callTool(credential.api, 'workbuddy_draw_image', args, signal);
    return { images: [{ kind: 'toolResult', value: result }], model: result.model, tool: 'workbuddy_draw_image' };
  },

  async submitVideo(ctx, credential, req, signal) {
    if (!credential.hasVideo) throw notConfigured('WorkBuddy 生视频', '插件设置里没打开「生视频工具」');
    const args = { prompt: req.prompt };
    if (req.images?.length) args.image = req.images[0];
    if (req.model) args.model = req.model;
    if (req.seconds) args.seconds = req.seconds;
    if (req.aspectRatio) args.aspect_ratio = req.aspectRatio;
    if (req.resolution) args.resolution = req.resolution;
    if (req.negativePrompt) args.negative_prompt = req.negativePrompt;
    // WorkBuddy 是同步阻塞工具（内部已经 submit+poll+download），所以这里直接拿结果。
    const result = await callTool(credential.api, 'workbuddy_draw_video', args, signal, VIDEO_POLL_TIMEOUT_MS);
    return { inline: result };
  },

  async pollVideo() {
    throw new StudioError('INTERNAL', 'WorkBuddy 的结果在 submitVideo 阶段已经拿全，不该走到 pollVideo');
  }
};

async function callTool(api, name, args, signal, timeoutMs) {
  const exec = api.execute ?? api.call;
  if (typeof exec !== 'function') {
    throw new StudioError('INTERNAL', 'tools 服务没有暴露 execute 通道，无法转发到 ' + name);
  }
  const result = await exec.call(api, { name, input: args, signal, timeoutMs: timeoutMs ?? IMAGE_TIMEOUT_MS });
  const isError = result?.isError === true || result?.error !== undefined;
  if (isError) {
    const text = typeof result === 'string' ? result : JSON.stringify(result).slice(0, 400);
    throw new StudioError('UPSTREAM', `${name} 失败：${text}`, { billable: true });
  }
  return result?.structuredContent ?? result?.value ?? result;
}

/* ------------------------------------------------------------------ */
/* 注册表与调度                                                         */
/* ------------------------------------------------------------------ */

export const PROVIDERS = [doubao, qianwen, jimeng, workbuddy];

export const PROVIDER_IDS = PROVIDERS.map((p) => p.id);

export function providerOf(id) {
  const found = PROVIDERS.find((p) => p.id === id);
  if (!found) throw new StudioError('BAD_ARGS', `未知后端 "${id}"，可选：${PROVIDER_IDS.join(' / ')}`);
  return found;
}

/**
 * 按 `capability` 算出所有可用后端。显式传 provider 就只用它；
 * 不传则按优先级（官方 API 优先于复用账号，因为前者可控额度）排列，
 * 跳过未配置的，并把跳过原因记下来供上层如实回报。
 */
export function resolveCandidates(ctx, capability, wanted) {
  if (wanted) {
    const p = providerOf(wanted);
    const credential = p.configured(ctx);
    return { candidates: [{ provider: p, credential }], skipped: [] };
  }
  const candidates = [];
  const skipped = [];
  for (const p of PROVIDERS) {
    if (!p[capability]) {
      skipped.push({ id: p.id, reason: '该后端不提供这个能力' });
      continue;
    }
    try {
      candidates.push({ provider: p, credential: p.configured(ctx) });
    } catch (error) {
      skipped.push({ id: p.id, reason: error.message });
    }
  }
  return { candidates, skipped };
}

export function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new StudioError('ABORTED', '已取消'));
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => { clearTimeout(timer); reject(new StudioError('ABORTED', '已取消')); }, { once: true });
  });
}

export { dataURLtoBuffer, extOfMime };
