# AI 视频流水线（dsh-ai-video-studio）

一句话剧本进，成品视频出。把 **豆包 / 千问 / 即梦 / WorkBuddy** 四家的生图和生视频能力、FFmpeg 剪辑、BGM 混音、配音串成一条**可断点续跑**的制片流水线。

## 为什么是插件而不是独立软件

它跑在你现在这套 DSH 里，所以模型（我）天然就是这条流水线的导演：剧本我来拆、提示词我来写、失败了我来判断换哪个后端。你只需要说人话，比如：

> 用这个剧本做条片子：「雨夜的霓虹街头，一只橘猫慢慢走过，回头看镜头」，竖屏，配钢琴 BGM，日式旁白。

## 七个工具

| 工具 | 干什么 | 花不花钱 |
| --- | --- | --- |
| `studio_start` | 建工程，剧本落盘 | 不花 |
| `studio_storyboard` | 写回分镜表，生成 `storyboard.md` | 不花 |
| `studio_image` | 按镜生首帧图 | **花** |
| `studio_video` | 把首帧做成视频 | **最贵** |
| `studio_voice` | 配音（本地 / 云端 / 你自己录） | 本地不花 |
| `studio_assemble` | 规整、拼接、混 BGM、贴配音、出 SRT | 不花 |
| `studio_status` | 看进度、缺什么 | 不花 |

## 磁盘即状态

每镜的状态都落在 `<工作目录>/.ai-video/<工程名>/project.json`，产物在 `shots/`、`voice/`、`clips/`、`out/`。进程崩了、会话断了、明天再来，`studio_status` 一看就知道该从哪继续，**已经付过钱的素材不会重跑**。

## 钱是怎么省的

1. **免费额度优先**：`provider: auto` 时排序是「官方 API（新账号有免费额度）→ WorkBuddy（按积分扣）」，不是随便挑一个。
2. **先试一镜**：文档和工具描述里都反复强调先跑 `s01` 看风格/运动对不对，再 `shots: ["all"]` 批量。
3. **已存在就跳过**：`overwrite` 默认 false，重复调用不会重复扣费。
4. **失败不偷偷重试**：请求已经发出去的失败按「可能已扣费」标注，只会换后端，不会静默重发。
5. **WorkBuddy 走国际账号**：国内约 5.71 积分/张 vs 国际约 0.03，差近 190 倍。

## 需要配什么

在插件设置里填（填哪个用哪个，不填的后端会被明确跳过而不是假装成功）：

- **豆包 / 火山方舟**：`ARK_API_KEY`
- **通义千问 / 百炼**：`DASHSCOPE_API_KEY`
- **即梦**：火山引擎视觉平台的 AK + SK
- **WorkBuddy**：不用填，装了 `dsh-connect-workbuddy` 并在设置里打开生图/生视频工具即可

另外要本机有 `ffmpeg`（合成阶段用）。没装的话有两条路：

- 让插件自己装便携版：`studio_status { install_ffmpeg: true }`，会下到 `%USERPROFILE%\.dsh\plugins-data\ai-video-studio\bin\ffmpeg.exe`，不装系统、不改 PATH。
- 或者自己来：`winget install --id Gyan.FFmpeg -e`，或从 https://www.gyan.dev/ffmpeg/builds/ 下 `ffmpeg-release-essentials.zip`，解压后把 `bin\ffmpeg.exe` 拷到上面那个路径，或在设置里填 `ffmpegPath`。

## 配音三条路

- `mode: "local"` — Windows 的 System.Speech，**完全免费**，音色一般但够用。
- `mode: "cloud"` — 火山 / 通义的语音合成，更自然，按量计费（密钥待填）。
- `mode: "user"` — 你自己录，放 `<工程>/voice/s01.mp3` 这样命名，插件负责对齐时间轴并生成字幕。

## 已知边界

- **即梦的签名**：按火山引擎 V4 风格实现（`volc-sign.js`），首次接入需要你确认控制台里开通的是哪个 Action/Version，签名对不上会 403，不是靠猜能修好的。
- **云端 TTS 还没接线**：`mode: "cloud"` 目前会明确报「未配置」，不会假装成功。
- **生视频最高 720p**：这是 WorkBuddy 和多数后端的上限，成片统一按 720 这一档做。
- **字幕烧录**：只出 `.srt`，不自动烧进画面（跨平台路径转义太容易出错，宁可交给你的播放器/剪辑软件）。

## 装机

```bash
cd <工作目录>
# 已经把源码放在 dsh-ai-video-studio/ 下了，直接让 DSH 装上：
#   plugin_manager install_bundle target=<这个目录>
```

装好后工具名会出现在工具列表里，说人话触发即可。
