# Realtime Subtitles（Even G2 电影字幕）

给 Claude Code 的项目说明。用户用中文交流：回答用中文，用简单直白的话，先说结论。

## 这是什么

- Even Realities G2 眼镜应用。手机端（Even App 里的 WebView）选片，眼镜按字幕文件的时间码显示中文或双语字幕。
- 2026-11-25 至 11-28 由 Codex 开发，之后只用 Claude Code 开发。用户不再信任 DSH，不要用它。
- 代码在用户 Mac 的 `~/Work/Projects/Evenapp/realtime-subtitles/`，备份在私有 GitHub 仓库 `larperte/realtime-subtitles`（只包含这个目录）。
- 上一层 `Evenapp/` 是 Even Realities 官方仓库 `everything-evenhub` 的克隆，提供 Even Hub 开发技能。不要往那个仓库提交或推送。
- 模拟器验证记录和截图在 `../simulator-shots/`（只在 Mac 上，没有进 git）。

## 用户定下的字幕规则（改功能时不能违反）

1. 用户手动选片。不做语音识片。
2. 麦克风只在用户点「校正字幕」时开一次：采样一段对白用来对时，然后立刻关闭。
3. 字幕来源顺序：
   1. 下载与所选影片版本一致的现成中文字幕（简体、繁体都行）。必须是整部影片：只有半部的文件（比如 CD1）不用。
   2. 没有中文、下载失败或时间轴对不上时，让 Gemini 把同版本的原声字幕（英/日/韩）整份翻译一次，保留每条时间码，服务器和手机都缓存。翻译时先翻正在看的 20 句，翻好一段换一段，没翻好的显示原文；跳转后先翻跳到的地方；中途失败时留着翻好的中文。整部翻好才保存（2026-12-02 用户决定）。原文按这个顺序选：导入的片源自带字幕 → 上传者标为官方或 CC 的 → 其他普通字幕（2026-12-02 用户决定：手机上标「来源未确认」）。AI 或机器翻译的、明显不完整的不用。
   3. 找不到任何完整字幕时，有半部就显示半部，手机上标「只找到部分字幕」。什么都没有时显示「暂无字幕」，保留已选影片。
4. 绝不边听边翻译：延迟太大，影响观影。
5. 不需要时不要把所有字幕都搜一遍。
6. 影片版本（院线版／加长版／导演剪辑版）可选，字幕必须和版本对上。
7. 发布 Beta 前先问用户。

## 用到的服务

| 用途 | 服务 | 说明 |
|---|---|---|
| 选片 | Stremio Cinemeta | 片名 → 年份和 IMDb 编号 |
| 字幕 | Stremio OpenSubtitles 插件、OpenSubtitles REST | 按 IMDb 编号、语言和版本找字幕 |
| 校正时的语音识别 | Deepgram（默认 `nova-3`） | 只上传一段裁好的 WAV，一次请求；支持 en/ja/ko |
| 对时 | 本地代码 `src/srt/match.ts` | 转写文字与原声字幕做模糊匹配，算出偏移 |
| 整份翻译 | Gemini API（默认 `gemini-3.5-flash-lite`，可用 `GEMINI_MODEL` 改；2026-12-02 用户决定从 Claude 换过来） | `server/gemini.mjs`，每段约 100 条，最多 8 段同时翻译，按文件内容、模型和语言缓存。请求带 `at`（第几条）时逐段返回（每行一个 JSON），不带时整部一次返回（0.1.6 用这种，还没更新的手机要靠它） |

## 密钥和访问码

- 本地开发：密钥在 `.env.local`（已被 git 忽略）。Vite 开发服务器（`vite.config.ts`）提供 `/api/*` 路由，密钥不进前端代码。
- 线上：密钥只在 VPS 的 `/opt/evenapp-beta/provider.env`（仅 root 可读）。手机带 Beta 访问码（Bearer）调用后端。
- Beta 访问码：Mac 上 `~/Library/Application Support/Evenapp/RealtimeSubtitlesBeta/access-code.txt`，VPS 上是 `provider.env` 里的 `EVEN_BETA_TOKEN`，两处必须一致。换码后手机会提示「访问码已失效，请重新输入」，在 Beta 区域填新码即可。
- 不要把任何密钥或访问码提交到 git、写进前端代码，也不要贴进聊天。`npm run pack:beta` 会检查安装包里没有密钥。
- 需要用户输入密码（VPS、Even Hub 登录）时，在 Mac 的「终端」里打开提示让用户自己输入，不要在聊天里要密码。

## 常用命令（在本目录下运行）

```bash
npm install
npm run dev                  # 本地服务 http://127.0.0.1:5173
npm run simulate             # 打开官方 G2 模拟器（另开一个终端）
npm test                     # 全部回归测试，用合成音频，不外放声音
npm run build
npm run test:simulator -- --capture-fixture      # 原生模拟器采样测试
npm run test:simulator -- --calibration-only     # 用《楚门的世界》公开字幕测校正
npm run test:simulator -- ../simulator-shots     # 完整原生测试并截图
```

- 模拟器在 Mac 上用系统选中的麦克风收音。
- 改完功能要跑 `npm test`，并尽量在官方模拟器里实际点一遍。

## 后端部署（Bluehost VPS）

- 登录：`ssh root@50.6.251.130`（密码登录，用户在终端里自己输入）。
- 公网地址：`https://xensgames.com/evenapp-beta`。Traefik 把 `/evenapp-beta/*` 去掉前缀后转发到容器的 8787 端口。VPS 上还有别的网站（`traefik`、`lamp` 等容器），不要动它们。
- `/opt/evenapp-beta/`：`compose.yaml`（本仓库 `deploy/bluehost/compose.yaml`）、`backend/`（Docker 构建目录）、`provider.env`、`cache/`（翻译缓存）。
- 更新后端：把 `Dockerfile`、`.dockerignore`、`package.json`、`package-lock.json`、`server/*.mjs` 放进 `backend/`，然后在 `/opt/evenapp-beta` 运行 `docker compose up -d --build --wait`。只改了 `provider.env` 时用 `docker compose up -d --force-recreate --wait`。
- 检查：`/healthz` 返回 200；不带访问码请求 `/api/translate-track` 返回 401，带正确访问码返回 `{"configured":true}`。

## 发布 Beta（Even Hub）

- Package ID：`com.xensgames.realtimesubtitles`，邀请制私有 Beta。
- 版本号要同时改 `app.json`、`package.json` 和 `package-lock.json`（顶部两处）。
- 打包：`npm run pack:beta -- --service-url https://xensgames.com/evenapp-beta --package-id com.xensgames.realtimesubtitles`，产物在 `releases/realtime-subtitles-<版本>-beta.ehpk`。
- 上传和发布（CLI 固定用 0.2.0）：

```bash
npm exec --yes --package=@evenrealities/evenhub-cli@0.2.0 -- evenhub upload releases/realtime-subtitles-<版本>-beta.ehpk --package-id com.xensgames.realtimesubtitles -m '<中文更新说明>' --json
npm exec --yes --package=@evenrealities/evenhub-cli@0.2.0 -- evenhub promote <版本> --to beta --package-id com.xensgames.realtimesubtitles --json
```

- 发布后用 `evenhub ls com.xensgames.realtimesubtitles --json` 确认 Beta 频道版本，用 `evenhub download` 下载回来和本地文件逐字节比对。
- 登录过期时，在终端运行 `evenhub login`，让用户自己输入账号密码。
- 用户在手机 Even Realities → Me → Beta tester 里更新。

## 当前状态（2026-12-02）

- 线上 Beta：0.1.7（2026-12-02 发布，下载回来和本地文件逐字节一致）。
- 后端：2026-12-02 已更新到提交 `4e0d32e`（Gemini、逐段返回），线上实测通过，0.1.6 的请求也能用。要换回旧版：VPS 上留有 `backend.before-20261203-035739` 和镜像标签 `before-20261203-035739`。
- 0.1.7 新增：影片版本选择（院线版／加长版／导演剪辑版、手选字幕文件）；中文缺失或对不上时整份翻译（Gemini）；导入片源自带的英/日/韩 SRT/VTT；中文多试几份、自动平移对时、跳过半部文件；翻译原文优先官方或 CC；边看边逐段换成中文，跳转优先；导入字幕时继续显示旧字幕。
- 还没在实体 G2 上验证：影院环境的收音效果、锁屏整场播放。

## Even Hub 开发资料

- Mac 上：`../plugins/everything-evenhub/skills/<技能名>/SKILL.md`。常用的有 `build-and-deploy`、`simulator-automation`、`test-with-simulator`、`device-features`、`sdk-reference`、`cli-reference`、`glasses-ui`、`handle-input`、`font-measurement`。
- 只有这个仓库时（比如云端会话）：`/plugin marketplace add even-realities/everything-evenhub`，再 `/plugin install everything-evenhub@everything-evenhub`。

## 踩过的坑

- 字幕站的 CD1/CD2 文件只有半部影片（《谍影重重 1》中文播到 59 分钟就没了）。看文件名，再用 Cinemeta 的片长核对首尾两句（`coversFilm`）。
- 字幕插件的 `id` 就是 REST 的 `legacy_subtitle_id`，可以对上听障、AI 翻译等标记。REST 的 `comments` 可能是 null。
- 手机存整部字幕要一两秒，期间眼镜的蓝牙队列也在等，所以翻译不等保存做完就开始。
- OpenSubtitles REST 会把带默认值的网址（比如 `page=1`）301 到规范网址，我们的后端不跟随重定向，会返回 502。第一页不要带 `page`。
- 字幕站没有「官方」标记，只能看听障标记和上传说明（`src/movie/origin.ts`），不能当作证明。
- 模拟器关麦成功后，`audioControl(false)` 也返回 `false`。应以音频帧停止为准（`isEvenSimulatorBridge`）。
- 模拟器热更新后会保留旧的单行布局，新容器写不进去，需要 `rebuildPageContainer`。
- 单击事件 `CLICK_EVENT` 的值是 0，protobuf 会省略它，收到的 `eventType` 是 `undefined`。只在事件信封存在时才把它当成 0。
- G2 字体显示不了 `⏸`，眼镜上用双竖条画暂停图标；手机上照常显示「⏸暂停中」。
- 眼镜渲染要节流（约 120 ms），蓝牙队列慢。
- 手机 WebView：外层页面固定时手指滑不动，要让内容区自己滚动；输入法会挡住页面下方的输入框，所以时间码输入放在页面顶部。
