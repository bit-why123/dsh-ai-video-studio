# 技术细节

## 模块划分

```
index.js       7 个工具的定义 + 运行时装配（apply/inject/Config）
providers.js   四家后端的统一适配层（doubao / qianwen / jimeng / workbuddy）
volc-sign.js   火山引擎 AK/SK 签名
project.js     工程状态：磁盘即真相、原子写、按 shot id 对齐
media.js       产物落盘 + FFmpeg 剪辑（规整/拼接/混音/字幕）
```

## 后端的统一契约

```js
// 生图：同步返回 { images: [{kind:'url'|'buffer', ...}], model }
provider.generateImage(ctx, credential, { prompt, size, model, images, timeoutMs }, signal)

// 生视频：异步两段
{ taskId, model, credential } = await provider.submitVideo(ctx, credential, req, signal)
{ urls: string[] }            = await provider.pollVideo(ctx, credential, taskId, signal)
// 特例：WorkBuddy 的工具本身是同步阻塞的，submitVideo 直接返回 { inline: result }
```

这套契约的价值在于：上层 `studio_image` / `studio_video` **完全不知道**底下是谁的
API。多接一家只需要在 `providers.js` 里加一个对象，其余代码一行不动。

## 错误分级：能不能重试，取决于钱花没花

| code | 含义 | 会不会再花钱 | 上层动作 |
| --- | --- | --- | --- |
| `NOT_CONFIGURED` | 没配密钥 | 不会 | 换下一个后端 |
| `BAD_ARGS` | 参数不对 | 不会 | 直接报错，不换后端 |
| `AUTH` / `RATE_LIMIT` / `OUT_OF_CREDIT` | 鉴权/限流/欠费 | 不会 | 换下一个后端 |
| `TIMEOUT` / `NETWORK`（提交阶段） | 请求没送达 | 不一定 | 报错，标注「可能已扣费」 |
| `TASK_FAILED` / `POLL_TIMEOUT` / `EMPTY_RESULT` | 任务已建、钱已花 | **会** | `billable: true`，不静默重试 |

`StudioError` 上的 `billable` 标记是这条流水线的良心：它决定失败信息里会不会
出现「这次请求可能已经扣过钱了」。没有这个标记，用户会在不知情的情况下被迫
二次付费。

## 为什么每镜都单独一个文件

因为生视频是分钟级 + 花钱的操作。如果做「一条命令跑完全流程」，任何一镜失败都
意味着整条重来。拆成 `shots/s01.mp4` 这样的独立文件之后：

```bash
studio_video { project, shots: ["s03"] }   # 只重跑第三镜
studio_assemble { project }                # 重新拼，不重新生成
```

这两条命令的成本差了几个数量级。

## 原子写

`saveProject` 先写 `project.json.<pid>.tmp` 再 `rename`。Windows 上 `rename` 覆盖
同目录文件是原子的（`MoveFileEx` 的语义），所以进程在写的时候被杀，磁盘上要么是
旧状态要么是新状态，不会出现半个 JSON——那会让整个工程读不出来。

## FFmpeg 剪辑链

```
shots/*.mp4
  → normalizeClip   scale+pad(统一画幅) + fps + setsar + 去音轨 → clips/*.mp4
  → concatClips     concat demuxer, -c copy（参数已统一，无需重编码）
  → silent.mp4
  → buildVoiceTrack 逐镜 adelay 到时间轴起点 → amix  → voice-track.m4a
  → muxAudio        -map 0:v -map 1:a -shortest       → film-voice.mp4
  → mixBGM          sidechaincompress（人声出现时 BGM 让路）→ film.mp4
  → writeSRT        时间轴直接来自 project.shots.seconds
```

先规整再拼接是关键：不同模型出的分辨率/帧率/有无音轨全不一样，直接 concat 会
花屏或音画不同步，而且报错信息极其难懂（"Non-monotonous DTS in output stream"）。

## 即梦签名的坑

火山引擎的签名覆盖 `method + path + canonicalQuery + canonicalHeaders + bodySha256`，
任何一项不一致就是 403 而不是 400——报错只说「签名不匹配」，不告诉你是哪一项。
`volc-sign.js` 里把 `host` 写在 headers 里参与签名计算，但发请求前把它删掉
（`fetch` 会自己加，重复带会被拒），这个细节不处理必然翻车。

## 未接线的部分

- `studio_voice` 的 `cloud` 分支：抛 `NOT_CONFIGURED`，等火山/通义 TTS 密钥。
- `burn_subtitles`：只提示手动烧，不硬编码 ffmpeg 的 `subtitles` 滤镜——那玩意在
  Windows 上要三重转义盘符，是最容易写出「看起来能跑但永远失败」的地方。
