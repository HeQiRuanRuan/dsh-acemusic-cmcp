# ACE Music 连接器性能实测

测试日期：2026-12-27（Asia/Hong_Kong）。所有数字都来自本机真实运行；原始样本、脚本和限制说明都在 `bench/` 与 `bench-results/` 里。

## 先给结论

- **热启动“工具就绪”达到了 100 倍以上**：旧版中位 **921.3 ms**，新版中位 **3.0 ms**，**303.4 倍**；即使拿新版最慢一次（5.95 ms）对比旧版最快一次（836.17 ms），也快 **140.6 倍**。
- **重复读取技能文档**（`get_skill` 命中内存缓存）：冷 **324–385 ms** → 热 **0.02–0.04 ms**，约 **9,000–12,000 倍**（仅缓存命中；首次读取不变）。
- **播放器从“歌已完成”到卡片显示完成态**：基于实测网络往返的模型估算，平均 **2.59–2.92 s → 0.90–1.23 s**，约 **2.4–2.9 倍**。这不是 100 倍：上游每次 `get_song` 本身中位约 **0.31–0.43 s**，而且 ACE 不提供“完成通知”。
- **不能变 100 倍的部分**：ACE 生成一首歌本身需要 1–3 分钟；每次普通工具调用仍要 0.3–1 s；首次安装（无缓存）仍要完整网络握手（本次预热 **3.04 s**）；后台重新校验连接仍要约 **0.93 s**。这些耗时在 ACE 服务器和网络上，连接器改不了。
- **多卡提醒**：单卡是目标场景；2 张不同歌曲卡片约 **1.7 倍**；3 张同时 pending 会把 36 次/分钟刷新预算摊薄，可能不比旧版快，不建议同时开 3 张以上。

## 怎么测的

- 机器：12th Gen Intel Core i5-12400F，12 逻辑核，32 GB 内存，Windows，Node.js v24.19.0。
- 上游：真实 `https://acemusic.ai/mcp`，使用真实 DSH 凭据；全程只读（`initialize`、`notifications/initialized`、`tools/list`、`tools/get_song`、`get_skill`），没有调用 `create_song`、`upload_audio` 或任何写/扣费工具，没有刷新令牌。
- A 组（改进前）：`bench-results/baseline/index.js`，来自提交 `a5ced74944f6f977d571f4e47010c5fc49bd4a97`，SHA-256 `fa24e8fd…0441e`。
- B 组（改进后）：当前 `index.js`，SHA-256 `8ee7d48114e3e6b0d997adce37181b90b35903fc1fbd283db696db110ac2f499`；`client.js` `f72763100b9e7b360f5ae1c69cd0fff2d8fc1bbc3f3d3e144759dc67dc96de86`。跑前、跑后哈希一致。
- 方法：20 对交错 A/B（每对先后顺序轮换），同一套假 DSH 上下文、同一份真实凭据、同一时间窗。主指标从 `plugin.apply(ctx)` 前开始计时，到 10 个 `mcp__ace_music__*` 工具全部注册为止（在 `ctx.tools.register` 内打点）。B 组缓存放在隔离的临时 `DSH_HOME`，先预热一次；每次 B 等后台网络校验完成再销毁，避免重叠。真实 DSH 的 `~/.dsh/cache` 全程未被写入。
- 这不是 DSH 加载器/HTTP/auth/浏览器的端到端测试；两组都不包含这部分，因此不影响 A/B 对比。播放器时延是**模型**，不是浏览器计时；其唯一实测输入是 `get_song` 的 RTT。

## 1. 热启动工具就绪

文件：`bench-results/optimized-hotstart-ab.json`、`optimized-hotstart-ab-samples.csv`、`optimized-summary.json`。

| 指标 | A 旧版（n=20） | B 新版（n=20） |
|---|---:|---:|
| 中位数 | 921.284 ms | **3.037 ms** |
| P95 | 1328.572 ms | **5.429 ms** |
| 最小–最大 | 836.167–2386.468 ms | 2.081–5.946 ms |
| 工具就绪瞬间已发出的上游请求 | 3 次（20/20） | **0 次（20/20）** |
| 后台实时校验到 `connected` 的中位（参考） | 923.788 ms | 925.019 ms |
| `apply(ctx)` 同步返回中位 | 3.168 ms | 2.339 ms |

加速比：中位 **303.35×**，P95 **244.72×**，最坏对最好 **140.63×**；20/20 次新版都比旧版最快的一次快。

**为什么快**：新版把公开的 `tools/list` 清单缓存在 `$DSH_HOME/cache/dsh-acemusic-cmcp/tools-manifest.json`（本次 11,404 字节）。缓存命中时，工具无需等待网络即可注册；随后仍在后台完整地 `initialize → notifications/initialized → tools/list` 校验。缓存不是“假数据”：A/B 的 10 个工具定义（名称、描述、参数 schema）规范化后 SHA-256 都是 `73dbe7d1…2cbceb`，差异 0 处。

**别误读**：3–6 ms 是“工具先可用”，不是“连接已完成”。后台校验的中位仍约 925 ms，没有变快；`ace_music_status` 会在缓存命中时如实显示“本地缓存已加载…正在后台核验”，校验成功后才显示“已与 ACE Music 实时核验”。第一次安装、没有缓存时，本次预热耗时 3,038 ms，不会享受这个加速。

## 2. 重复读取技能文档

文件：`bench-results/optimized-hotstart-ab.json` 的 `skillCacheValidation`。

| `get_skill` 参数 | 第 1 次（走上游） | 第 2 次（缓存） | 第 3 次（缓存） | 上游请求次数 | 结果 |
|---|---:|---:|---:|---:|---|
| `score-format` | 385.151 ms | 0.041 ms | 0.022 ms | 1 | 3 次 JSON 完全相同 |
| `lyrics` | 324.120 ms | 0.041 ms | 0.026 ms | 1 | 3 次 JSON 完全相同 |

缓存只在内存里：`get_skill` 文档、10 分钟 TTL、最多 16 条、单条最大 512 KB。并发的相同请求会合并成一次上游调用；一个调用者取消不会取消其他人的共享请求；登录/授权失效会清空缓存。首次读取仍然要等上游。

## 3. 播放器完成态显示

这不是实测的浏览器端到端时延，而是用**相同实测 RTT**校准的新旧调度模型。`get_song` 的实测：基线新会话中位 **425.3 ms**（P95 845.6 ms），复用会话中位 **367.0 ms**（P95 1086.1 ms）；刷新路由上游中位 **309.2 ms**（P95 792.3 ms）。模型统一使用 `D=309.212 ms`、缓存命中 `D_hit=0.085 ms`。

`bench-results/optimized-latency-model.json`、`optimized-summary.json`：

| 场景（模型） | 旧（2.5 s 首查 + 响应后 5 s） | 新（0.4 s 首查 + 响应后 1.5 s） | 提升 |
|---|---:|---:|---:|
| 单卡片稳态均值（解析，乐观–保守） | 2,654.6–2,963.8 ms | 904.6–1,213.8 ms | 2.44–2.93× |
| 单卡片蒙特卡洛均值 / P95 | 2,585.0 / 5,053.5 ms | 924.6 / 1,743.1 ms | 2.80× / 2.90× |
| 2 张不同歌曲卡片均值 / P95 | 2,593.8 / 5,055.8 ms | 1,517.4 / 3,339.0 ms | 1.71× / 1.51× |
| 2 张不同歌曲 + 6 次/分钟主动工具调用 | 2,593.8 ms | 1,526.9 ms | 1.70× |
| 3 张不同歌曲卡片均值 / P95 | 2,584.3 / 5,059.1 ms | 2,599.7 / 9,782.2 ms | 0.99× / 0.52× |

**为什么不能 100 倍**：上游是请求/响应式 MCP，没有歌曲完成推送。`bench-results/upstream-capability-probe.json` 实测：`capabilities.tools.listChanged=false`，可选 GET/SSE 通道返回 **405 POST only**。所以只能轮询 `get_song`；每次往返 0.31 s 就是时延下限。新方案做的是把原来“2.5 s 才首查、响应后再空等 5 s”的空档压到“响应后 1.5 s 继续问”，并绕过 Host 的 2 s 旧缓存，避免旧快照多等一轮。

**请求量与限流**：单卡片 pending 期间，上游 `get_song` 从旧版约 **11 次/分钟** 升到新版约 **33 次/分钟**；2 张不同歌曲从约 21.9 升到约 35；3 张约 35（被预算压住）。Host 在一个 DSH 进程内设 **36 次/60 s** 刷新预算，并让相邻两次刷新上游调用至少间隔 **约 1.67 s**；`rpcRequest()` 的每次 `tools/call`（含重试）都计入 60 s 窗口，只有窗口内总调用少于 36 时才允许新的刷新。因此给 ACE 的 60 次/分钟限额留约 24 次给正常创作。超过时：缓存不超过 15 s 就返回缓存快照 + `rateLimited` + `retryAfterMs`；否则返回 429 + `code: "rate-limited"` + `retryAfterMs`；客户端等待 `max(1500, min(retryAfterMs, 20000))` 后重试。**注意**：限流器只约束刷新轮询，不阻止用户主动调用；单进程外（另一个 DSH 进程/其他客户端）也不在它的统计内。

**多卡边界**：单卡是目标场景。2 张不同歌曲卡片在模型里均值快 1.7 倍（1.52 s，P95 3.3 s），但极端相位下最长约 11 s；最大刷新间隔约 3.5 s，限流回退快照最多约 9.4 s 旧。3 张同时 pending 时，36 次/分钟被三张卡分摊，模型中位数与旧版持平、P95 反而更差，并出现 429 与约 30 s 的最长刷新间隔——**不建议同时开 3 张以上不同歌曲的 pending 卡片**。若这成为常见用法，需要改成“同页/跨标签合并取数”的共享轮询器，而不是继续加预算。

## 4. 没有变快、也不可能靠连接器变快的部分

- **歌曲生成**：上游计算，通常 1–3 分钟。
- **普通工具调用**：真实 `get_song` 中位 367–425 ms；`tools/list` 新会话中位 744.9 ms；没有缓存可省。
- **首次安装/首次无缓存启动**：仍要完整网络握手，本次预热 3.04 s。
- **后台连接核验**：新旧都约 0.93 s；新版只是不再让你等它才拿到工具。
- **本地 CPU 开销**：基线实测凭据读取中位 0.135 ms、`normalizeResult` 0.003 ms、JSON 解析 0.004 ms、状态发布 1.06 ms，加起来不到一次上游调用的 1%。所以只优化本地计算不可能得到 100 倍。

## 5. 缓存与状态边界

- 工具清单只存 `name / description / inputSchema`，不存 token、歌曲、媒体 URL 或任意结果；文件在 `$DSH_HOME/cache/dsh-acemusic-cmcp/tools-manifest.json`，7 天过期，最大 256 KB / 64 个工具；损坏、过期、超大一律当无缓存。
- 没有 grant 时不注册缓存工具；后台校验遇到授权失败会移除缓存工具并转 `needs-auth`；遇到瞬时网络错误则保留缓存工具，明确标记“后台核验失败”，不会显示 `connected`。
- 校验时按工具逐个比对：没变的工具不重新注册（避免工具闪烁），变化的替换、删除的移除、新增的注册；某个工具注册失败会回滚旧定义，并在下次校验重试，不会让整个清单失效。
- 空/畸形/分页的 `tools/list` 会被识别；空清单不会清掉可用缓存。`get_skill` 缓存不参与歌曲/账号数据。
- 授权失败会清空歌曲快照与技能文档缓存；限流/缓存回退不算“上游成功”，不会把 `needs-auth` 误改回 `connected`；只有真实上游刷新成功才恢复连接状态。缓存回退最多使用 15 s 内的快照，更旧就返回 429，避免拿过期媒体链接充当新数据。

## 6. 复现

```powershell
cd "F:\3DATA\DSH\ACE Music 连接器\dsh-ace-music"
npm test                                              # 4 个离线测试脚本，全部不发真实网络
node bench/ab-hotstart-bench.mjs --pairs=20            # 真实网络 A/B + get_skill 冷/热验证
node bench/optimized-latency-model.mjs                 # 播放器调度模型
node bench/optimized-summary.mjs                       # 重建 optimized-summary.json 并校验源码 hash
node bench/upstream-capability-probe.mjs               # 复测上游 SSE/通知能力（只读）
node bench/run-all.mjs                                 # 完整基线流程（真实网络；约 2–3 分钟）
```

基线数据在 `bench-results/baseline-summary.json`、`baseline-live.json`、`plugin-e2e.json`、`latency-model.json`；改进后数据在 `bench-results/optimized-*` 与 `upstream-capability-probe.json`。

## 7. 限制

- 工具就绪时间是假 DSH 上下文下的 `apply → 工具注册`，不包含 DSH 加载器与 HTTP/auth 开销；两组相同，不影响对比。真实 DSH 插件加载/热重载没有在本次 A/B 中计时。
- 播放器时延是模型，不是浏览器端到端；`T`（ACE 完成时刻）按均匀分布建模，没有真实生成新的歌曲（避免扣费）。未包含 React 绘制和音频缓冲。
- 限流器只覆盖**单个 DSH 进程内**的 `tools/call`；不统计 `initialize`/`tools/list`，也无法约束另一个 DSH 进程或同一账号的其他客户端。真实 60 s 窗口还包含用户主动调用，极端顺序未穷举。3 张以上不同歌曲同时 pending 是已知限制（P95 可能差于旧版）。`get_skill` 缓存的“授权清理与在途请求重叠”窄竞态未修（通用文档、非账号数据，TTL 10 分钟）。
- 单机、单时间窗、n=20/组；网络波动会带来差异，原始样本和 min/max 已全部保留。上游能力（无 SSE、无 listChanged）可能随 ACE 更新而变化。
