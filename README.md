# dsh-acemusic-cmcp

**在 DeepSeek Harness 里用 ACE Music 写歌、听歌。Codex 版 ACE Music 能做的事，这个连接器在 DSH 对话里同样能做。**

它通过 OAuth 接入 ACE Music 官方远程 MCP（Streamable HTTP），把完整的 ACE Music 工具带进 DSH，并把歌曲结果直接渲染成**对话内的播放卡片**：歌曲一开始生成就能试听，完成后自动切换到完整录音。

![DSH 对话内的 ACE Music 播放卡片：一次生成的两个已完成版本，带封面、时长与原生音频控件](assets/player-card.png)

*真实 DSH 对话截图：`create_song` 返回的两个版本出现在同一个「对话内播放器」卡片里，点播放即可试听。*

生成中的实时状态：

![ACE Music 对话内播放器正在准备实时播放器，两个版本已开始生成](assets/player-card-live.png)

*歌曲还在生成时，卡片已经出现在当前轮次下面并显示「自动刷新中」；完整录音就绪后无需再次调用工具，卡片会自行切换成上面的已完成版本。*

## 为什么说和 Codex 版一样

ACE Music 的 Codex / ChatGPT 版本走的是同一个官方远程 MCP 入口 `https://acemusic.ai/mcp`，用 OAuth 登录（参见 [ACE Music 官方接入说明](https://acemusic.ai/zh/help/articles/connect-ace-music-to-your-ai-assistant/)）。本连接器接入的是**同一个服务、同一个 OAuth 流程、同一套工具能力**，区别在于它把整套体验带进了 DeepSeek Harness：

- **同一个官方入口**：`https://acemusic.ai/mcp`，Streamable HTTP，不需要手动填写 API Key。
- **同一组创作能力**：文字灵感生成歌曲、自定义歌词/风格/标题、乐谱续写（ACE Music v1.1 Preview）、上传音频、翻唱与 mashup 所需的技能说明和曲谱查询等，都由 ACE Music 服务端提供。
- **同一套账号能力**：查看套餐、积分刷新时间、上传分钟数、可用模型，列出作品库，获取下载链接、显示升级入口。
- **对话内播放器**：歌曲结果不再是冷冰冰的链接；DSH 的对话里直接出现带封面、时长、状态和原生音频控件的播放卡片——这是这个连接器为 DSH 带来的核心体验。

> 工具列表来自当前连接的 ACE Music 服务器（`acemusic 1.0.0`）：`create_song`、`continue_score`、`upload_audio`、`get_skill`、`get_song`、`show_songs`、`download_song`、`list_songs`、`show_upgrade`、`get_account`，加上连接器自带的 `ace_music_status` 与 `ace_music_login`。服务端工具可能更新，以 `ace_music_status` 返回的列表为准。

## 对话内播放卡片

- **即时出现**：`create_song`、`get_song`、`show_songs` 返回歌曲后，播放器立刻成为当前轮次的 Chat 节点，不必等整轮回答结束。
- **多版本**：一次 `create_song` 返回的两个版本会并排展示在同一个「ACE MUSIC」卡片里（截图里是《草莓汽水星期五》的版本 A / 版本 B）。
- **实时试听 → 完整录音**：生成中显示 ACE 的实时试听流；卡片通过 DSH Host 的受保护同源路由 `/api/ace-music/songs` 自动刷新，完成后切到最终音频，不残留旧的直播状态。
- **每轮独立**：同一对话里每一轮使用播放器工具都会得到自己的卡片；重载或回放时从 `tool/result` 事件重建，历史卡片不会丢。
- **原生控件**：封面、标题、模型、时长、状态标签，以及播放/暂停、进度条、音量和下载菜单都由浏览器原生 `<audio>` 控件提供。

## 安装

要求：DeepSeek Harness `0.4.0-rc.1` 或同一 `0.4.x` 版本（`engines.dsh: ^0.4.0-rc.1`）。

安装目标（install spec）：

```text
git+https://github.com/HeQiRuanRuan/dsh-acemusic-cmcp.git
```

1. 在 DSH 的 **插件** 页面加入上面的 install spec（或让 DSH 的插件管理器按该 Git 地址安装）。
2. 启用 `dsh-acemusic-cmcp` bundle。也可以 `git clone` 本仓库，然后在插件页面添加该本地目录。
3. 首次使用如果还没授权，调用 `ace_music_login`（或按提示的浏览器授权页）登录 ACE Music 账号。授权页只需批准 `songs:read songs:create` 权限。

授权完成后，直接对 DSH 说：

> 用 ACE Music 写一首关于夏夜公路旅行的歌，轻快流行，女声。

模型会调用 ACE Music 工具；返回到对话里的歌曲会出现在播放卡片中。需要重新调出已有歌曲时，调用 `mcp__ace_music__show_songs`，传入歌曲 id 即可。

## 授权与安全

- OAuth token 保存在 DSH 的凭据库中（键 `mcp-client/ace-music-dsh`），插件不会把它写到自己的文件或日志里，也不会暴露给浏览器端。
- `/api/ace-music/songs` 等 Host 路由声明 `auth: "required"`，由 DSH 的同源会话认证保护；浏览器只拿到歌曲信息，不拿到 ACE 的访问令牌。
- 这是社区项目，不是 ACE Music 或 OpenAI 的官方发行。ACE Music 是第三方服务：生成、续写、上传、下载等操作按 ACE Music 的计费和套餐规则消耗积分/上传额度，请先了解其[积分说明](https://acemusic.ai/zh/help/articles/credits-usage/)；本项目不包含任何积分或绕过计费的能力。
- 请不要把真实的 token、cookie 或账号凭据提交到仓库。测试里出现的 `apiKey` 都是模拟用的占位符。

## 兼容性与验证

- 运行环境：DeepSeek Harness `0.4.0-rc.1`（Windows 桌面端实测）。
- 宿主端与客户端端均已在 0.4 中装回并启用；`ace_music_status` 返回 `connected`，确认 10 个 ACE 工具重新注册；`conversation.chat.node` 中 `ace-music-player` 渲染器为 active。
- 测试（不使用真实网络与凭据）：

  ```sh
  node test/ace-music-regression.test.mjs
  node test/ace-music-client-nodes.test.mjs
  ```

  或 `npm test`。前者覆盖实时链接、完成后刷新、并发去重、无效 id 拒绝与授权失效；后者覆盖即时展示、每轮独立播放器、旧快照不回退，以及 `ready` 但尚未返回最终音频的情况。

## 文件结构

| 文件 | 作用 |
|---|---|
| `index.js` | Host 端：OAuth/MCP 连接、工具注册、歌曲刷新路由 |
| `client.js` | 浏览器端：Chat 节点定义与播放卡片组件 |
| `cordis.patch.yml` | DSH bundle 补丁，挂载 `ace-music-connector` 行 |
| `assets/player-card.png` | 上面展示的真实对话播放卡片截图 |
| `test/` | 离线回归测试 |
| `README.en.md` | English README |

## 许可

[MIT](LICENSE) © 2026 HeQiRuanRuan

ACE Music 名称与相关素材归其权利人所有；本仓库只提供一个连接 ACE Music 服务的客户端插件。
