# ACE Music 连接器性能基线（改进前）

基线 commit：`a5ced74944f6f977d571f4e47010c5fc49bd4a97`（`main`，`dsh-acemusic-cmcp@0.1.5`）。  
测量时间：2026-12-27 20:56–21:03（Asia/Hong_Kong，UTC+8）。  
环境：Windows 10.0.26300 x64，Node.js v24.19.0，12th Gen Intel Core i5-12400F（12 逻辑核），32 GB 内存；上游 `https://acemusic.ai/mcp`（Cloudflare，MCP 协议版本 `2025-06-18`，server `acemusic` 1.0.0）。

> 本次工作只新增 `bench/` 与 `bench-results/`。`index.js`、`client.js`、`test/`、`README*`、`package.json`、`cordis.patch.yml` 均未修改（`git status` 仅有 `?? bench/`、`?? bench-results/`；baseline 快照 SHA-256 与仓库文件一致）。

## 1. 一句话结论

- **本地开销不是瓶颈**：`normalizeResult` ≈ 0.0029 ms、JSON 解析 ≈ 0.0039 ms、状态 `publish()` 等价操作 ≈ 1.06 ms、凭据读取等价 ≈ 0.13 ms；合计不到一次上游 `get_song` 中位数的 0.5%。
- **真正的耗时在不可约的上游往返**：真实 `get_song` 中位数 367–425 ms、P95 846–1086 ms、最大 1.26–1.93 s；`tools/list` 中位数 551–745 ms、P95 1236–1471 ms、最大 3.84 s；`initialize` 中位数 413 ms、P95 883 ms。
- **冷启动可优化的主要是多出来的往返**：每轮新会话 `initialize + notifications/initialized + tools/list` 中位数 1522 ms（P95 2624 ms）；真实插件 `apply → connected` 5 次中位 1403 ms（范围 824–4873 ms）。
- **播放器完成态延迟是"模型 + 实测 D"**：当前单卡片在歌曲完成到"已完成/完整录音"显示的平均延迟约 **2.65–2.96 s**（乐观/保守快照假设），最坏约 **5.31–5.62 s**；缓存旧快照命中或 `ready` 但缺最终音频时再 +1 个轮询周期；隐藏标签页/连续失败可到 20 s 以上。**这不是浏览器实测**，见 §4 的假设。
- 对"整体 100×"的含义：本地纯计算只剩微秒级，100× 不可能来自微优化；可压缩的是**冷启动往返数**（会话/工具清单缓存）与**完成态检测延迟**（2.5 s 首查 + 5 s 轮询 → 推送或更短间隔）。网络 RTT 与 ACE 生成耗时本身不可约。

## 2. 文件清单

### 脚本（`bench/`）

| 文件 | 作用 |
|---|---|
| `bench/live-bench.mjs` | 真实网络：20 轮新会话 `initialize → notifications/initialized → tools/list → get_song`，另加 1 个复用会话 20×`tools/list` + 20×`get_song`。每次 POST 30 s 超时、串行。 |
| `bench/plugin-e2e-bench.mjs` | 真实插件（`index.js@HEAD` 只读 import）经微型假 ctx 驱动：5 次冷启动、10 次 `mcp__ace_music__get_song`、8 对刷新路由（缓存未命中 vs 2 s 内命中）、30 次非法 id（400）、20 次 GET（405）。真实网络 POST 由 benchmark 包装统一加 30 s 上限。 |
| `bench/local-bench.mjs` | 本地开销：凭据读取、`normalizeResult`、JSON/SSE 解码、状态序列化、`publish()` 等价、工具后处理。纯函数从 `index.js@HEAD` 原样抽取并在隔离 `new Function` 中执行；源文件不改。 |
| `bench/latency-model.mjs` | 播放器完成态显示延迟模型：解析公式 + 离散事件蒙特卡洛（单卡片/双卡片、缓存旧快照、乐观/保守快照时刻），用实测 D 校准。 |
| `bench/build-summary.mjs` | 汇总生成 `bench-results/baseline-summary.json`（headline、文件清单与哈希、复现命令、限制）。 |
| `bench/run-all.mjs` | 按顺序跑完以上 5 步（先真实网络、再插件、本地、模型、汇总）。 |
| `bench/lib/credentials.mjs` | 读取 DSH `.credentials.yaml` 的 `records['mcp-client/ace-music-dsh']`；只解析所需记录；输出前做密钥泄露检查；支持 `ACE_MUSIC_ACCESS_TOKEN` / `ACE_MUSIC_CREDENTIALS_FILE`。 |
| `bench/lib/mcp.mjs` | 最小 MCP Streamable HTTP 客户端：`Authorization: Bearer`、`mcp-session-id`/`mcp-protocol-version`、JSON/SSE 解码；每次 POST `AbortSignal.timeout(30_000)`；错误信息脱敏。 |
| `bench/lib/stats.mjs` | 均值、中位数（线性插值）、P95（nearest-rank）、P95 线性插值、P99、最小/最大、样本标准差。 |

### 结果（`bench-results/`）

| 文件 | 内容 |
|---|---|
| `baseline-summary.json` | **总汇总**（headline 数字、标签：实测/模型、文件清单+SHA-256、复现命令、限制）。 |
| `baseline-live.json` / `baseline-live-samples.csv` | 真实网络逐次样本、分位数、响应大小、头信息（仅 `content-type`/`cache-control`/`etag` 等）、失败记录。 |
| `plugin-e2e.json` / `plugin-e2e-samples.csv` | 真实插件端到端：冷启动、工具调用、路由未命中/命中、本地拒绝路径、凭据读取次数、fetch 计数。 |
| `baseline-local.json` / `baseline-local.csv` | 本地操作逐次样本与摘要、索引函数抽取哈希、与 live 的占比。 |
| `latency-model.json` / `latency-model.csv` | 常量、公式、17 个场景、蒙特卡洛、最坏包络、D 敏感性分析。 |
| `baseline/index.js`、`baseline/client.js` | git HEAD 只读快照（与仓库文件 SHA-256 一致）。 |
| `baseline/HEAD.txt`、`baseline/metadata.json` | `git rev-parse HEAD`、版本、分支、采集时间、文件大小与 SHA-256。 |

基础事实：`index.js` SHA-256 `fa24e8fd…30441e`，`client.js` SHA-256 `3d064ac1…41e3f`；完整值见 `baseline/metadata.json` 与 `baseline-summary.json`。`baseline/metadata.json` 的 `worktreeDirty=false`，汇总中 `trackedSourcesUnchangedNow=true`。

## 3. 实测结果

### 3.1 真实网络往返（MEASURED，`baseline-live.json`）

同一机器、同一时间窗、串行；每个 POST 30 s 超时；`performance.now()` 从 `fetch()` 前到读完响应体并解码 JSON-RPC 消息。无失败（`failureCount=0`）。中位数为线性插值中位数；P95 为 nearest-rank（n=20 时取第 19 个排序值），括号内为线性插值 P95。

| 阶段 | 会话 | n | 中位数 | P95 | 最小 | 最大 | 平均 | 样本标准差 |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| `initialize` | 新会话 | 20 | **412.8 ms** | 882.9 ms (883.9) | 263.8 ms | 904.1 ms | 452.0 ms | 167.9 ms |
| `notifications/initialized` | 新会话 | 20 | 284.3 ms | 671.8 ms (676.0) | 254.4 ms | 755.8 ms | 338.9 ms | 134.2 ms |
| `tools/list` | 新会话 | 20 | **744.9 ms** | 1470.7 ms (1589.0) | 380.9 ms | 3836.8 ms | 979.9 ms | 745.9 ms |
| `get_song` | 新会话 | 20 | **425.3 ms** | 845.6 ms (866.5) | 259.5 ms | 1263.9 ms | 538.6 ms | 247.2 ms |
| `initialize + initialized + tools/list` | 新会话 | 20 | 1522.5 ms | 2624.5 ms (2715.4) | 920.8 ms | 4443.2 ms | 1770.8 ms | 749.1 ms |
| 单轮全部 4 步 | 新会话 | 20 | 2048.9 ms | 3041.9 ms (3140.3) | 1727.6 ms | 5009.9 ms | 2309.6 ms | 751.9 ms |
| `tools/list` | 复用会话 | 20 | **550.8 ms** | 1235.9 ms (1246.3) | 502.5 ms | 1444.7 ms | 686.6 ms | 265.5 ms |
| `get_song` | 复用会话 | 20 | **367.0 ms** | 1086.1 ms (1128.2) | 323.6 ms | 1929.0 ms | 563.6 ms | 402.6 ms |

观察：

- 上游对 `initialize` **没有返回 `mcp-session-id` 头**（20/20 均无），所有响应都是 `application/json; charset=utf-8`（未观察到 SSE），`cache-control: no-store`，无 `etag`；带 session 头与否都能工作，但复用会话的中位 `get_song` 仍比每轮重新握手低约 58 ms。复用序列中 `tools/list` 中位 550.8 ms，新会话 744.9 ms（差 194 ms）。
- 网络波动很大：`tools/list` 0.38–3.84 s（约 10×），`get_song` 0.26–1.93 s；因此单看中位数不够，报告同时给出 P95 与最大。
- 返回体积：`tools/list` 13,337 B（10 个工具：`create_song`、`continue_score`、`upload_audio`、`get_skill`、`get_song`、`show_songs`、`download_song`、`list_songs`、`show_upgrade`、`get_account`）；`get_song` 2,766–2,767 B（1 首 ready 歌曲，`_meta` 链接含 `audio`+`cover`）。
- 测试歌曲 `so_dd9999ccd8c54d78adbe2e5d` 在每次调用中都为 `status=ready` 且带最终 `audio` 链接；未调用 `create_song`/`upload_audio` 等任何写或可能扣费的接口。

### 3.2 真实插件端到端（MEASURED，`plugin-e2e.json`）

真实 `index.js@HEAD` + 真实凭据文件 + 真实网络；假 ctx 提供 `tools/credentials/mcpClientHost/webServer`，`readRecord` 用"读文件 + 解析 YAML 记录"等价实现；`modifyRecord`/OAuth 被设为抛错，确保不会刷新令牌；`STATUS_FILE` 通过 `TEMP/TMP` 隔离到私有临时目录。刷新路由 handler 进程内直接调用（不含 DSH HTTP 服务器、`auth: 'required'` 中间件、socket、浏览器）。

| 指标 | n | 中位数 | P95 | 最小 | 最大 | 说明 |
|---|---:|---:|---:|---:|---:|---|
| `apply → connected`（冷启动） | 5 | **1402.8 ms** | — | 823.6 ms | 4872.7 ms | 样本：2812.5、823.6、1402.8、1380.4、4872.7 ms；含 initialize+notification+tools/list+注册 12 个工具+2 次 publish |
| `mcp__ace_music__get_song` 工具执行 | 10 | **315.1 ms** | 854.1 ms | 261.9 ms | 854.1 ms | 无 create_song hydrate；每次 1 次上游 fetch |
| 刷新路由（缓存未命中，打上游） | 8 | **309.2 ms** | 792.3 ms | 255.5 ms | 792.3 ms | 8/8 均 1 次上游 fetch；返回 `ready`+非 live+有 audioUrl |
| 刷新路由（2 s 内缓存命中） | 8 | **0.085 ms** | 0.135 ms | 0.075 ms | 0.135 ms | 8/8 均 **0 次**上游 fetch；即时二次 POST |
| 刷新路由非法 id（400） | 30 | 0.050 ms | 0.138 ms | 0.019 ms | 0.157 ms | 本地拒绝，无上游 fetch |
| 刷新路由 GET（405） | 20 | 0.004 ms | 0.037 ms | 0.002 ms | 0.060 ms | 本地拒绝 |
| 真实插件路径的凭据读取等价 | 35 | 0.483 ms | 1.403 ms | 0.201 ms | 1.489 ms | 每个 RPC/路由调用一次 `accessToken()`；假 ctx 的等价实现，DSH 真实服务可能缓存 |

- 连接后注册 **12** 个 DSH 工具：9 个上游透传（`create_song`、`continue_score`、`upload_audio`、`get_skill`、`get_song`、`download_song`、`list_songs`、`show_upgrade`、`get_account`）+ 3 个静态（`ace_music_status`、`ace_music_login`、`mcp__ace_music__show_songs`）；上游 `show_songs` 被插件自带的替代。
- 整个插件 benchmark 期间 `fetch` 只打向 `https://acemusic.ai/mcp`（共 35 次；按步骤为 5×3 冷启动 + 2 预热 get_song + 10 get_song + 8 未命中路由 = 35），**没有任何发往 token endpoint 的请求**，确认未刷新凭据。
- 调试用状态文件内容 609 B、字段仅 `plugin/status/lastError/tools/serverInfo/connectedAt/auth/updatedAt`，无 token 类字段；路径为隔离临时目录，不是真实状态文件。
- 缓存命中把路由耗时从 ~309 ms 降到 ~0.085 ms（节省 309 ms），但只在 2 s TTL 内、同一 id 集合、且有其他调用者刚刚填充缓存时发生；单卡片稳态轮询间隔 5 s + D，**永远不会命中自己的缓存**。

### 3.3 本地开销（MEASURED，`baseline-local.json`）

纯函数从 `index.js@HEAD` 原样抽取（`normalizeResult` 1561 B、`decodeRpcResponse` 1055 B、`safeHttpsUrl` 347 B、`asNumber` 104 B、`textFromMcpContent` 231 B），在隔离 `new Function` 内执行，哈希校验 `baselineSourceMatches=true`。`publish()` 与凭据读取是闭包/IO，按源码的精确操作做等价测量；`publish` 写到隔离临时目录。1 次真实 `get_song`（2,766 B）用于提供解析/归一化输入，其网络耗时不计入本地数字。

| 操作 | 迭代 | 中位数 | P95 | 最小 | 最大 | 备注 |
|---|---:|---:|---:|---:|---:|---|
| 凭据读取等价 `readRecord`（读文件+解析 YAML 记录+形状校验） | 100 | **0.1348 ms** | 0.3208 ms | 0.0891 ms | 0.6842 ms | 仅读文件 0.0704 ms；仅解析 0.0337 ms；`loadAccess` 0.1359 ms |
| `normalizeResult` | 500 | **0.0029 ms** | 0.0159 ms | 0.0021 ms | 0.1612 ms | 1 首 ready 歌曲 + `_meta` 链接 |
| `decodeRpcResponse`（真实 JSON 响应） | 500 | 0.0059 ms | 0.0101 ms | 0.0045 ms | 0.0727 ms | 上游实际返回 JSON |
| `decodeRpcResponse`（合成 SSE，包真实 payload） | 500 | 0.0077 ms | 0.0181 ms | 0.0070 ms | 0.2149 ms | 上游未返回 SSE，故合成 |
| `JSON.parse` 真实 `get_song` body | 500 | 0.0039 ms | 0.0058 ms | 0.0037 ms | 0.0321 ms | 2,766 B |
| `JSON.stringify(state, null, 2)` | 500 | 0.0018 ms | 0.0021 ms | 0.0010 ms | 0.0313 ms | state 609 B |
| **`publish()` 等价**（updatedAt → stringify → `writeFileSync(tmp)` → `renameSync`） | 100 | **1.0606 ms** | 1.8547 ms | 0.8521 ms | 3.6105 ms | 每次状态发布同步写盘；只在连接/错误/授权变化/停止时触发，不是每次轮询 |
| 工具执行本地后处理（normalize + 文本选择 + 结果装配） | 500 | 0.0031 ms | 0.0054 ms | 0.0017 ms | 0.1419 ms | 不含网络 |
| 刷新路由响应序列化（`{ok,songs}`） | 500 | 0.0009 ms | 0.0040 ms | 0.0008 ms | 0.2903 ms | — |
| 刷新请求体解析（`{ids:[...]}`） | 500 | 0.0005 ms | 0.0006 ms | 0.0004 ms | 0.0165 ms | — |

相对一次复用会话 `get_song` 中位 367.0 ms 的占比：凭据读取 **0.037%**、`normalizeResult` **0.001%**、`decode` **0.002%**、`JSON.parse` **0.001%**、`publish` 等价 **0.289%**。即便把本地全部相加，也远小于 1%。`publish` 虽比其它本地操作贵（约 1 ms），但触发频率低，且不在每次刷新路径上（除非连接状态从 `needs-auth`/`error` 恢复为 `connected`）。

## 4. 播放器完成态显示延迟（MODEL，非浏览器实测）

### 4.1 源码事实（`client.js` / `index.js` @ a5ced74）

- 首查：卡片 pending 效果启动后 **2500 ms**（`REFRESH_FIRST_MS`，client.js 25/371 行）。
- 后续：上一次响应结束后 **5000 ms** 安排下一次（`REFRESH_INTERVAL_MS`，26 行；`nextDelay = 5000` 344 行；`schedule(nextDelay)` 353 行）。
- 失败退避：`nextDelay = min(max(nextDelay*2, 2500), 20000)`（349 行）；成功重置 5000。
- Host 缓存：按排序后的 ids 为 key，年龄 **< 2000 ms** 直接返回缓存，不打上游（index.js 34、806–808 行）；并发同 key 请求合并（808 行）。
- 可见性：标签页隐藏时暂停轮询，回到可见后 250 ms 调度（358–367 行）；手动刷新 `refreshNonce>0` 立即（0 ms）轮询（371 行）。
- `mergeSongSnapshots`：`ready` 但缺最终 `audioUrl` 且已有预览流时保持 `live=true`，继续轮询（126–131 行）。

### 4.2 模型假设

- `T` = 歌曲在 ACE 侧变为"ready 且带最终音频链接"的时刻，以卡片挂载为零点；**外部生成耗时，不可预测**。长生成（几十秒~几分钟）时，`T` 相对轮询周期的相位近似均匀，用 `T ~ U(0, 30 s)` 做蒙特卡洛（20,000 次，固定种子 20261227）。
- `D` = 一次刷新路由往返（`plugin-e2e` 实测缓存未命中中位数 = **309.212 ms**；缓存命中 `D_hit` = **0.085 ms**）。主模型用 D；另给 D 敏感性表（见下）。
- 轮询开始时刻 `S_1 = 2500 ms`，`S_k = C_{k-1} + 5000`，`C_k = S_k + D`（常数 D 时 `S_k = 2500 + (k-1)(5000+D)`）。
- 两种快照假设：**乐观（end）** 假设上游快照反映响应完成时的状态（`T ≤ C_k` 即在本轮看到）；**保守（start）** 假设快照反映请求开始时的状态（`T ≤ S_k` 才算本轮看到）。真实情况介于两者之间。
- 浏览器到 Host 的 HTTP 传输、React 渲染/绘制、音频缓冲、DSH auth 中间件未单独测量，默认包含在 D 内或可忽略；**因此本节所有数字都是模型输出，不是实测的浏览器端到端时延**。唯一实测输入是 D / D_hit。

### 4.3 结果（D = 309.2 ms）

| 场景 | 公式/条件 | 延迟 |
|---|---|---:|
| 完成发生在首查前（`T ∈ [0, 2500]`） | `(2500 + D) − T`；均值 `1250 + D`；最大 `2500 + D` | 均值 **1.56 s**，范围 0.31–2.81 s |
| 刚在首查前完成（`T = 2500 − ε`） | 首查即看到 | ≈ `D` = 0.31 s |
| 首查前完成但 `T→0` | `2500 + D` | 2.81 s |
| 长生成、相位均匀（单卡片，乐观） | 均值 `2500 + 0.5D`；最坏 ≈ `5000 + D` | 均值 **2.65 s**，最坏 5.31 s |
| 长生成、相位均匀（单卡片，保守） | 均值 `2500 + 1.5D`；最坏 ≈ `5000 + 2D` | 均值 **2.96 s**，最坏 5.62 s |
| 刚在轮询开始后完成（乐观） | 本轮快照即看到 | ≈ `D` = 0.31 s |
| 刚在轮询开始后完成（保守） | 错过本轮 → 等下一轮开始+往返 | ≈ `5000 + 2D` = 5.62 s |
| 刚在上次响应后完成 | 等 5 s + 下一次 D | ≈ `5000 + D` = 5.31 s |
| **正好命中旧缓存**（双 watcher：另一卡片在 1900 ms 前填缓存，快照早于完成，年龄 <2 s） | 命中旧快照无法显示完成 → 等下一轮；`1900 + D_hit + 5000 + D − 1000` | **6.21 s**（若无该缓存本条同轮就能拿到新鲜数据：1.21 s；**惩罚 ≈ 5.00 s**） |
| 命中已含 `ready` 的缓存快照 | 轮询开始 + `D_hit` | 0.31 s（比未命中快约 `D`） |
| 缓存 TTL 边界 | 年龄 <2000 ms 命中；≥2000 ms 打上游；单卡片轮询间隔 5 s+D，**单卡片永不命中** | 单卡片命中率 0 |
| 首次 `ready` 但缺最终音频链接 | 客户端保持 pending，再等一轮 | +约 `5000 + D` = +5.31 s |
| 轮询失败退避（连续失败） | 下一次间隔 2500→5000→10000→20000→20000（上限）；失败不写缓存 | 最坏附加 5.31 s（乐观）/ 5.62 s（保守，1 次失败）；3 次后 20.31–20.62 s；持续失败无上界 |
| 标签页隐藏后返回 | 可见后 250 ms 调度 + D | ≈ 0.56 s（隐藏时长不计） |
| 手动刷新 | 0 ms 调度 + D | ≈ 0.31 s |
| 同一卡片又加入新 pending 歌曲（`pendingKey` 变化） | 清理并重启 2500 ms 定时器 | 可额外延迟至 2.81 s |

蒙特卡洛（20,000 次，T 均匀 0–30 s）：

| 场景 | 均值 | P50 | P95 | 最大 |
|---|---:|---:|---:|---:|
| 单卡片，乐观 | 2.585 s | 2.497 s | 5.054 s | 5.309 s |
| 单卡片，保守 | 2.920 s | 2.817 s | 5.372 s | 5.618 s |
| 双卡片共享缓存，乐观 | 2.711 s | — | 5.133 s | 6.976 s |
| 双卡片共享缓存，保守 | 3.039 s | — | 5.471 s | 7.253 s |

双卡片场景中，被观测卡片约 **22.8%** 的轮询命中缓存（含旧快照）；命中旧快照时可能额外多等一个 5 s 周期。单卡片蒙特卡洛均值（2.585 s）略低于解析长期均值（2.655 s），因为 0–30 s 窗口包含首查前完成的样本（该段均值更低），解析值是长生成稳态。

D 敏感性（单卡片均值/最坏，ms）：

| D 来源 | D | 乐观均值 | 保守均值 | 乐观最坏 | 保守最坏 |
|---|---:|---:|---:|---:|---:|
| 路由未命中中位（主模型） | 309.2 | 2654.6 | 2963.8 | 5309.2 | 5618.4 |
| 路由未命中 P95 | 792.3 | 2896.1 | 3688.4 | 5792.3 | 6584.5 |
| 路由未命中最小 | 255.5 | 2627.7 | 2883.2 | 5255.5 | 5511.0 |
| 直连 `get_song` 新会话中位 | 425.3 | 2712.6 | 3137.9 | 5425.3 | 5850.5 |
| 直连 `get_song` 复用中位 | 367.0 | 2683.5 | 3050.5 | 5367.0 | 5734.0 |

## 5. 限制与不可约部分

1. **外部生成耗时不可控**：`create_song` 到 `ready` 的时间由 ACE Music 决定，本次没有调用 `create_song`，因此没有测得该时长；延迟模型条件于 `T`。播放器基线只描述"歌曲已经/即将完成之后，卡片多久显示完成态"。
2. **网络 RTT 与上游处理不可约**：`get_song` 中位 367–425 ms、P95 846–1086 ms、最大 1.26–1.93 s；`tools/list` 中位 551–745 ms、P95 1.24–1.47 s、最大 3.84 s。任何仍向 ACE 取新鲜快照的实现都至少要付这笔开销；连接器侧优化只能减少往返次数、减少等待窗口，不能把网络变为 0。
3. **单机单时间窗、网络波动大**：20 次/阶段在 76.6 s 内串行完成；上游延迟波动可达 3–10×，最大样本对 P95 影响明显。报告同时给中位/P95/最小/最大与逐样本 CSV；复测时数字可能偏移。
4. **插件 end-to-end 不含 DSH 传输/浏览器**：刷新路由 handler 进程内调用；`auth: 'required'` 中间件、HTTP 解析、socket、浏览器渲染与音频缓冲未计入。插件冷启动是 5 次、同进程不同 `apply(ctx)`；首连（DNS/TLS/Cloudflare 冷路径）可能出现 2.8–4.9 s 的尖峰，5 次中位 1.40 s。
5. **`readRecord` 是等价实现**：真实 DSH credentials 服务可能缓存记录；本次测的是 `readFileSync + YAML 记录解析 + 形状校验`，本地 0.13 ms，真实插件路径 0.48 ms（n=35）。若 DSH 缓存，其真实成本更低。
6. **`publish()` 是等价操作**：按源码精确步骤在隔离临时目录测量（1.06 ms），未直接拦截插件内部写盘调用；真实状态文件未被触碰。
7. **上游实际返回 JSON 而非 SSE，且无 `mcp-session-id`**：SSE 解码成本用"真实 payload + 合成 `text/event-stream` 包装"测量（0.0077 ms）；真实 SSE 行为、session 语义可能随上游变化。会话复用对比因此只反映时序/连接影响，不代表上游有服务端会话状态。
8. **播放器数字是模型**：不是浏览器实测；没有跑浏览器自动化来验证 2.5 s/5 s 定时器的实际触发、React 重渲染耗时或 `visibilitychange` 行为。唯一实测输入是 D/D_hit；T 均匀分布是假设。
9. **未测试的场景**：`create_song` hydrate（额外一次 `get_song`）、`upload_audio`、token 过期/刷新、OAuth 流程、上游 401/404 重试、大量并发 watcher、网络断开/慢到 30 s 超时——本次均为只读、令牌全程有效、零失败。脚本对这些有失败记录与脱敏机制，但未在真实故障下验证。
10. **凭据安全**：脚本从 DSH 凭据文件读取 access/refresh token，只写入内存；输出前扫描 token/refresh token 与 `Bearer <长串>` 模式（结果文件 13 个全部 0 命中）；`apply` 时检查 `expiresAt`，剩余不足 60 s（插件 120 s）拒绝运行；从不刷新 token（插件 benchmark 的 `modifyRecord` 直接抛错，fetch 日志确认只访问 `acemusic.ai/mcp`）。结果中没有 authorization 头、token、refresh_token、媒体下载 URL；只保留链接种类（`audio`/`live`/`cover`）与响应字节数。

## 6. 复现命令

在仓库根目录 `dsh-ace-music/` 下（需要 DSH 凭据文件有效；或设 `ACE_MUSIC_ACCESS_TOKEN` / `ACE_MUSIC_EXPIRES_AT` / `ACE_MUSIC_CREDENTIALS_FILE`）：

```powershell
# 一次跑完：真实网络 → 真实插件 → 本地 → 延迟模型 → 汇总
node bench/run-all.mjs

# 或分步执行
node bench/live-bench.mjs --n=20 --reused-n=20 --warmup=1
node bench/plugin-e2e-bench.mjs --cold-starts=5
node bench/local-bench.mjs
node bench/latency-model.mjs
node bench/build-summary.mjs
```

注意：`live-bench.mjs` 与 `local-bench.mjs` 会真实访问 ACE Music；`plugin-e2e-bench.mjs` 会真实访问上游且默认 3 次冷启动（本次结果用 `--cold-starts=5` 生成）。`local-bench.mjs` 在抓取失败时会重试 3 次；若仍失败会写 `status:"failed"` 并退出码 1，不会伪造数据。`latency-model.mjs` 依赖 `plugin-e2e.json`（以及可选的 live/local），需在它们之后运行。`build-summary.mjs` 读取全部结果并重建 `bench-results/baseline-summary.json` 与文件清单。

可选参数：`live-bench` 的 `--n`/`--reused-n`/`--ids`/`--warmup`/`--timeout-ms`；`plugin-e2e` 的 `--cold-starts`/`--tool-iterations`/`--route-pairs`/`--invalid-iterations`/`--method-iterations`。`--out`/`--csv` 可改输出位置。

## 7. 对后续改造的基线锚点

- 冷启动：每轮 `initialize+initialized+tools/list` 中位 **1.52 s**、P95 2.62 s；真实插件 `apply→connected` 中位 1.40 s（含工具注册与两次 publish）。若做工具清单缓存/持久会话，应对比同一指标并保留"首次真实校验"的耗时。
- 工具调用：`get_song` 中位 367–425 ms、P95 846–1086 ms；`tools/list` 复用会话中位 551 ms。本地处理仅 ~0.01 ms 量级，工具执行侧的 100× 只能来自减少往返（如缓存工具清单、合并刷新、复用会话/连接），不能来自 JS 微优化。
- 播放器完成态：当前模型均值 2.65–2.96 s、最坏 5.31–5.62 s（单卡片），双卡片缓存旧快照 P95 5.13–5.47 s、最大 6.98–7.25 s；旧缓存命中可额外 +5 s。改造后用同一模型与同一 D 测量口径重算，并最好补一次真实浏览器端到端验证。
- 本地微基准可作为回归防线：`normalizeResult`、decode、publish 都属于微秒–毫秒级；引入大对象深拷贝、重复文件读写或同步重活时会被这些基准捕获。
