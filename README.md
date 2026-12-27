# dsh-acemusic-cmcp

**在 DeepSeek Harness 里用 ACE Music 写歌、听歌。Codex 版 ACE Music 能做的事，这个连接器在 DSH 对话里同样能做。**

它通过 OAuth 接入 ACE Music 官方远程 MCP（Streamable HTTP），把完整的 ACE Music 工具带进 DSH，并把歌曲结果直接渲染成**对话内的播放卡片**：歌曲一开始生成就能试听，完成后自动切换到完整录音。

![DSH 对话内的 ACE Music 播放卡片：左上角是 ACE Music 官方 ace 标识，右上角是「打开 ACE Music」按钮；一次生成的两个已完成版本带封面、时长与原生音频控件](assets/player-card.png)

*真实 DSH 对话截图：`create_song` 返回的两个版本出现在同一个「对话内播放器」卡片里，点播放即可试听。卡片左上角是 ACE Music 的官方 ace 标识与品牌名（随 DSH 主题深浅自动变色），右上角统一的「打开 ACE Music ↗」按钮直达个人创作台 `https://acemusic.ai/create/`；整轮回答完成后，卡片位于该轮最终回答的上方。*

*歌曲生成过程中，卡片会先显示「自动刷新中」或「实时生成流」；完整录音就绪后无需再次调用工具，卡片会自行切换成上面的已完成版本。*

整轮完成后，卡片会停在最终回答的正上方——过程阶段回复之后、最终回答正文之前：

![真实 DSH 对话截图：播放卡片位于最终回答上方，卡片上方是过程阶段回复，下方紧接最终回答正文](assets/player-card-placement.png)

## 为什么说和 Codex 版一样

ACE Music 的 Codex / ChatGPT 版本走的是同一个官方远程 MCP 入口 `https://acemusic.ai/mcp`，用 OAuth 登录（参见 [ACE Music 官方接入说明](https://acemusic.ai/zh/help/articles/connect-ace-music-to-your-ai-assistant/)）。本连接器接入的是**同一个服务、同一个 OAuth 流程、同一套工具能力**，区别在于它把整套体验带进了 DeepSeek Harness：

- **同一个官方入口**：`https://acemusic.ai/mcp`，Streamable HTTP，不需要手动填写 API Key。
- **同一组创作能力**：文字灵感生成歌曲、自定义歌词/风格/标题、乐谱续写（ACE Music v1.1 Preview）、上传音频、翻唱与 mashup 所需的技能说明和曲谱查询等，都由 ACE Music 服务端提供。
- **同一套账号能力**：查看套餐、积分刷新时间、上传分钟数、可用模型，列出作品库，获取下载链接、显示升级入口。
- **对话内播放器**：歌曲结果不再是冷冰冰的链接；DSH 的对话里直接出现带封面、时长、状态和原生音频控件的播放卡片——这是这个连接器为 DSH 带来的核心体验。

> 工具列表来自当前连接的 ACE Music 服务器（`acemusic 1.0.0`）：`create_song`、`continue_score`、`upload_audio`、`get_skill`、`get_song`、`show_songs`、`download_song`、`list_songs`、`show_upgrade`、`get_account`，加上连接器自带的 `ace_music_status` 与 `ace_music_login`。服务端工具可能更新，以 `ace_music_status` 返回的列表为准。

## 为什么不用 DSH 自带的 MCP 连接器？

先说结论：**DSH 0.4 的通用 MCP 连接器可以完成授权、列出并调用 ACE Music 的工具，但接不住 ACE Music 的对话内连接方式——它拿不到播放数据，也不会画出播放卡片。**

DSH 0.4.0-rc.1 的通用 MCP 连接器（`@deepseek-ai/dsh-mcp-manager` / `@deepseek-ai/dsh-mcp-client`）已经支持 Streamable HTTP 和 OAuth，能把远程服务器桥接成 `mcp__<名称>__*` 工具。但 ACE Music 的连接不只是工具调用：它把播放所需的短时音频链接放在每次 MCP 结果的 **`_meta.acemusic/player.links`** 里，并依赖宿主把结果渲染成对话内播放器。通用桥目前接不住这一层：

- **`_meta` 被通用桥丢弃。** DSH 0.4.0-rc.1 的 `dsh-mcp-client` 只把 `content` 与 `structuredContent` 保留为工具规范结果（其输出 schema 为 `additionalProperties: false`）；`_meta.acemusic/player` 里的 `audio` / `live` / `cover` 短时链接不会进入工具结果，更不会进入 `tool/result` 事件的 `meta`。`structuredContent.songs` 只有标题、状态、时长和歌曲页面，无法在 DSH 里直接播放。
- **没有对话内播放器。** 通用 MCP 工具把结果投影为普通文本；本连接器另外注册了 `conversation.chat.node` 的 keyed 渲染器 `ace-music-player`，从 `tool/result.data.meta.aceMusic.songs` 折叠出每轮独立的播放卡片——也就是截图里的「ACE MUSIC · 对话内播放器」。
- **没有「实时流 → 完整录音」的刷新链路。** 本连接器在 `create_song` 返回后立刻调用一次 `get_song` 取得实时流，卡片再通过同源且受保护的 `/api/ace-music/songs` 路由轮询，自行从生成中的试听流切换到最终录音；通用 MCP 连接器不提供这条路由，也不会在生成一开始就把卡片挂出来。
- **没有 DSH 原生的 `show_songs`。** ACE 上游的 `show_songs` 是给 ChatGPT 等宿主渲染卡片用的托管玩家工具；走通用 MCP 桥时它只会变成普通文本调用。本连接器用 DSH 原生实现的 `mcp__ace_music__show_songs` 取代它，可以传入歌曲 id，在任意轮次重新调出播放卡片。

换句话说，自带的 MCP 连接器只能得到「授权 + 工具调用」；ACE Music 的播放数据藏在它不保留的私有元数据里。本连接器复用 DSH 的 OAuth 授权助手，但使用自己的 Streamable HTTP 客户端保住 `_meta`，再配合 DSH 的 Chat 节点和受保护的同源路由，把生成即出现、自动刷新、多轮可调回的播放体验补齐。

## 对话内播放卡片

- **即时出现**：`create_song`、`get_song`、`show_songs` 返回歌曲后，播放器立刻成为当前轮次的 Chat 节点，不必等整轮回答结束。
- **最终回答上方**：生成过程中卡片跟随第一处歌曲结果即时出现；这一轮给出最终回答后，卡片自动移到最终回答的正上方（在过程内容之后、回答正文之前），回到播放器时不用在长回答中间翻找。锚点是 DSH Chat 节点的 `anchorSeq`：识别到最后一个 Step 中带可见文本、没有工具调用的 Assistant 消息后，取该 Step 起始事件之前的合成位置。
- **多版本**：一次 `create_song` 返回的两个版本会一起展示在同一个「ACE MUSIC」卡片里（截图里是《无聊得刚刚好》的版本 A / 版本 B）。
- **统一入口**：卡片左上角是 ACE Music 的官方标识与品牌名；右上角的「打开 ACE Music ↗」按钮统一指向个人创作台 `https://acemusic.ai/create/`，不再在每个版本下方重复放歌曲分享链接，版本内只保留试听与状态。
- **实时试听 → 完整录音**：生成中显示 ACE 的实时试听流；卡片通过 DSH Host 的受保护同源路由 `/api/ace-music/songs` 自动刷新，完成后切到最终音频，不残留旧的直播状态。
- **每轮独立**：同一对话里每一轮使用播放器工具都会得到自己的卡片；重载或回放时从会话事件重建（歌曲结果、Step 开始与 Assistant 消息），历史卡片的位置与内容不会丢。
- **原生控件**：封面、标题、模型、时长、状态标签，以及播放/暂停、进度条、音量和下载菜单都由浏览器原生 `<audio>` 控件提供。

## 安装（详细步骤）

前置条件：DeepSeek Harness `0.4.0-rc.1` 或同一 `0.4.x` 版本（`engines.dsh: ^0.4.0-rc.1`）、一个 ACE Music 账号，并可以访问 `github.com` 与 `acemusic.ai`。

安装目标（install spec）：

```text
git+https://github.com/HeQiRuanRuan/dsh-acemusic-cmcp.git
```

### A. 从 GitHub 安装（推荐）

1. 打开 DSH 桌面端，点击左侧栏的 **插件**。
2. 点击页头的 **添加插件**（直接点主按钮即可；也可以点旁边的下拉箭头，选择 **安装第三方插件**）。
3. 在输入框粘贴 `git+https://github.com/HeQiRuanRuan/dsh-acemusic-cmcp.git`，按 Enter 或确认安装。出现安装源选项时保持默认即可。
4. 等待安装完成（拉取仓库并运行 pnpm，通常几秒）。如果出现 **立即启用**，点它；否则在插件列表找到 **dsh-acemusic-cmcp**，打开它的开关。
5. 第一次启用时，如果还没有 ACE Music 授权，连接器会自动在默认浏览器打开 ACE Music 的 OAuth 页面。登录并批准 `songs:read songs:create` 权限。若浏览器没有自动弹出，可在对话里让 DSH 调用 `ace_music_login`（例如说「用 ace_music_login 登录 ACE Music」）。
6. 让 DSH 调用 `ace_music_status` 验证：看到 `ACE Music 连接状态：connected`、服务器 `acemusic 1.0.0`、以及 10 个 `mcp__ace_music__*` 工具，即安装完成。

### B. 从本地目录安装（开发或备用）

```sh
git clone https://github.com/HeQiRuanRuan/dsh-acemusic-cmcp.git
```

在 **添加插件** 对话框里直接粘贴克隆后的目录绝对路径（例如 `D:\plugins\dsh-acemusic-cmcp`），确认安装并启用 `dsh-acemusic-cmcp`。本地目录会以 `link:` 依赖记入 profile；改了源码后重新加载/重启即可生效。也可以下载仓库 ZIP 解压后使用解压目录，或在对话框里直接给出 ZIP 的路径。

### 开始使用

授权完成后，直接对 DSH 说：

> 用 ACE Music 写一首关于夏夜公路旅行的歌，轻快流行，女声。

模型会调用 ACE Music 工具；返回到对话里的歌曲会出现在播放卡片中。需要重新调出已有歌曲时，调用 `mcp__ace_music__show_songs`，传入歌曲 id 即可。

### 安装常见问题

- **安装时提示不兼容 / 被跳过**：本版本要求 DSH `^0.4.0-rc.1`。请先把 DSH 升级到 `0.4.0-rc.1` 或同一 `0.4.x`；`0.3.x` 无法加载这个版本。
- **无法访问 GitHub / 连接超时**：检查网络或代理后重试；也可以使用上面的本地目录方式（先设法把仓库下载或克隆到本机）。安装对话框在网络失败时可能提供「改用国内镜像」，但 Git 仓库直连仍失败时本地目录最稳。
- **装好但对话里没有播放器**：确认 bundle 开关是开的；如果刚启用，刷新或重开页面。让 DSH 调用 `mcp__ace_music__show_songs` 并传入已有歌曲 id，可把播放器重新调出。
- **提示需要登录**：调用 `ace_music_login` 重新走 OAuth；登录完成后用 `ace_music_status` 确认 `connected`。
- **安装过程要重启吗？** 通常不用，启用/安装后 DSH 会热应用；如果界面没刷新，重新打开 DSH 或刷新页面。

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

  或 `npm test`。前者覆盖实时链接、完成后刷新、并发去重、无效 id 拒绝与授权失效；后者覆盖即时展示、每轮独立播放器、生成完后定位到最终回答上方、历史回放中「先有 Step、后有歌曲结果」的顺序、旧快照不回退，以及 `ready` 但尚未返回最终音频的情况。

## 文件结构

| 文件 | 作用 |
|---|---|
| `index.js` | Host 端：OAuth/MCP 连接、工具注册、歌曲刷新路由 |
| `client.js` | 浏览器端：Chat 节点定义与播放卡片组件 |
| `cordis.patch.yml` | DSH bundle 补丁，挂载 `ace-music-connector` 行 |
| `assets/player-card.png` | 上面展示的真实对话播放卡片截图 |
| `assets/player-card-placement.png` | 卡片位于最终回答上方的真实对话截图 |
| `test/` | 离线回归测试 |
| `README.en.md` | English README |

## 许可

[MIT](LICENSE) © 2026 HeQiRuanRuan

ACE Music 名称与相关素材归其权利人所有；本仓库只提供一个连接 ACE Music 服务的客户端插件。
