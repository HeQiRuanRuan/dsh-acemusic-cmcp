# ACE Music 连接器优化后基准（task-9：平滑限流后的最终重跑）

> 本文件是 task-4 文档的 task-9 更新版。task-4 中“2 卡仍约 2.9×”的结论基于**两张卡共享同一 id**（共享 2 s 缓存 + in-flight 合并）且是旧限流；**该结论已作废**。本版按新限流重新计算单卡 / 2 卡不同 id / 3 卡不同 id / 2 卡 + 6 次/分 Agent 调用。

## 冻结源码哈希（跑前 / 跑后一致）

```
optimized index.js  SHA-256 = 8ee7d48114e3e6b0d997adce37181b90b35903fc1fbd283db696db110ac2f499
optimized client.js SHA-256 = f72763100b9e7b360f5ae1c69cd0fff2d8fc1bbc3f3d3e144759dc67dc96de86
baseline  index.js  SHA-256 = fa24e8fde7cbdcbe16db5c641ed6f3edc4b808ce822b7a0bec8ad816ed30441e（a5ced74 快照）
baseline  client.js SHA-256 = 3d064ac18d786b5eebb6e4a5942f78820e8b312dfeb0f9c1359a0bde8b841e3f（a5ced74 快照）
```

- A/B 跑前/跑后分别计算：均为 `8ee7d481…` / `f7276310…`；`optimized-summary.json` 校验 `matchesFrozenHashes=true`、`consistentBetweenAbAndModel=true`、`optimizedUnchangedSinceRun=true`。模型 `sourceEvidence.optimizedSourceMatchesFrozen=true`（从当前 `client.js/index.js` 抽取常量并校验哈希后才运行）。
- 测量时间：2026-12-27 21:29–21:33（Asia/Hong_Kong）。A/B 与 get_skill 真实联网；模型为纯计算（复用基线实测 RTT）。未修改 `index.js`/`client.js`/`test/`/`README*`/`package.json`；只写 `bench/` 与 `bench-results/optimized-*`；基线文件保持原样。

## 1. A/B 热启动（20 对交错，真实网络，0 失败）

A = `bench-results/baseline/index.js`；B = 冻结 `index.js`（隔离临时 `DSH_HOME`，先预热一次生成 11,404 B / 10 工具 manifest；凭据读真实 `~/.dsh`；每次 B 等后台实时校验完成才 dispose）。主指标 = `apply` 前到 10 个 `mcp__ace_music__*` 工具全部注册（时间戳在 `ctx.tools.register` 内同步采集）。

| 指标 | A baseline（n=20） | B optimized（n=20） |
|---|---:|---:|
| 主指标 中位数 | **921.284 ms** | **3.037 ms** |
| P95 | 1328.572 ms | **5.429 ms** |
| 最小–最大 | 836.167–2386.468 ms | 2.081–5.946 ms |
| 后台校验到 connected（参考） | 923.788 ms 中位（P95 2207.167） | 925.019 ms 中位（P95 1270.193） |
| 工具就绪瞬间已发上游 fetch | 3（20/20） | **0（20/20）** |
| connected 时 fetch 总数 | 3 | 3 |

- **加速比：中位 303.35×、P95 244.72×、最坏对最好 140.63×**（B 最慢 5.946 ms vs A 最快 836.167 ms）；B 20/20 快于 A 最快一次，A 0/20 快于 B 最慢一次。
- 空缓存预热本次 3038.2 ms（网络较慢；即首次启动仍要付 live `tools/list` 往返）。B 每次仍在后台做完整实时校验（约 0.93 s 中位）。
- 真实 `~/.dsh` 工具清单缓存跑前/跑后均不存在；缓存只写临时 `DSH_HOME`。
- 工具定义一致性：A（实时）与 B（缓存）各 10 个 `mcp__ace_music__*` 工具，规范化 11,896 B，digest 均 `73dbe7d173fb1d83edaaf65d74a8116b647c71c33c89ec6c89e61ea20c2cbceb`；`name/description/inputSchema` 差异 0 处；透传 9 工具 digest 也相等；20 轮稳定。
- 缓存字段仅 `version/savedAt/tools`，工具仅 `name/description/inputSchema`；无凭据/URL/歌曲线索。

## 2. get_skill 冷/缓存真实网络验证（B 组）

每个名字在新 B 实例（缓存热、后台已核验）上连续 3 次，fetch 计数核对：

| name | 第1次（冷） | 第2次（缓存） | 第3次（缓存） | 上游 fetch 合计 | 缓存命中 | 结果一致 |
|---|---:|---:|---:|---:|---:|---|
| `score-format` | **385.151 ms** | **0.041 ms** | **0.022 ms** | **1** | **2** | 3 次 JSON 相同（4,254 字符） |
| `lyrics` | **324.120 ms** | **0.041 ms** | **0.026 ms** | **1** | **2** | 3 次 JSON 相同（5,211 字符） |

两个名字在本进程此前均未调用；只调用只读文档工具。

## 3. 播放器完成态显示延迟模型（MODEL，非浏览器实测；task-9）

**实测输入不变**：`D=309.212 ms`、`D_hit=0.085 ms`（基线 `plugin-e2e`）；T 为 ACE 完成时刻（外部），每张卡 `T_i = mountOffset + U(0, 30 s)`，20,000 次/场景，同种子。旧/新差别只来自代码常量与逻辑。

**从冻结源码抽取并校验的常量/行为**：

- `client.js f7276310…`：`REFRESH_FIRST_MS=400`、`REFRESH_INTERVAL_MS=1500`、`REFRESH_ERROR_MIN_MS=2500`、`REFRESH_MAX_INTERVAL_MS=20000`；`fresh: refreshNonce > 0 || !firstRequest`；`rateLimited` 分支（200+`rateLimited:true` 或 429）→ `firstRequest=false`，`nextDelay = max(1500, min(retryAfterMs, 20000))`（第 354–377 行）。429 也走该分支，不是通用错误退避。
- `index.js 8ee7d481…`：`REFRESH_MIN_INTERVAL_MS = Math.ceil(60000/36) = 1667`（第 38 行）；`refreshRetryAfterMs = clamp(wait, 500, 10000)`，其中 `wait = max(lastRefreshCallAt+1667−now, oldestBlocking+60000−now+100)`（第 438–450 行）；`if (method === 'tools/call') noteUpstreamCall()`（第 729 行，所有 tools/call 尝试都计入 36/60 s 窗口，含重试、其他工具、Agent 调用）；`REFRESH_FALLBACK_MAX_AGE_MS=15000`，仅当缓存 `age ≤ 15 s` 时在限流下回退缓存，否则 429（第 1217 行）；`lastRefreshCallAt` 在真正发起 refresh 前同步占用（第 1222–1224 行）。
- 卡片启动：`get_song/show_songs/create_song-hydration` 结果通过 `rememberRefreshSnapshot` 写入该卡自己的 2 s 缓存；待生成卡首查 400 ms（fresh:false）通常命中自己的旧渲染快照，**首次 fresh 上游轮询 ≈ 400 + D_hit + 1500 ≈ 1900 ms**，之后每 `1500+D ≈ 1809 ms` 一次。
- 多卡场景的卡片**id 各不相同**：不共享 2 s 缓存、不能合并 in-flight，只共享全局刷新节奏/预算。

### 3.1 单卡片（与 task-4 相同，仍约 2.4–2.9×）

| 假设 | 旧均值 | 新均值 | 均值加速 | 旧最坏 | 新最坏 | 最坏加速 |
|---|---:|---:|---:|---:|---:|---:|
| 解析·乐观（快照=响应完成） | 2654.6 ms | **904.6 ms** | **2.93×** | 5309.2 ms | **1809.2 ms** | 2.93× |
| 解析·保守（快照=请求开始） | 2963.8 ms | **1213.8 ms** | **2.44×** | 5618.4 ms | **2118.4 ms** | 2.65× |
| MC 单卡·乐观 均值/P95/最大 | 2585.0 / 5053.5 / 5309.1 | **924.6 / 1743.1 / 2209.0** | 2.80× / 2.90× | — | — | — |
| 首查窗口（旧 vs 新·典型缓存已写入 / 新·空缓存） | 1559.2 / 2809.2 | **1259.3 / 2209.3**（首次 fresh 轮询 1900.1）/ **509.2 / 709.2** | — | — | — | — |

单卡 refresh 约 33 次/分（<36 预算）、刷新起点间隔 1809 ms（>1667 ms 最小间隔），**限流器对孤立单卡不生效**；`maxRefreshGap=1809.2 ms`、429=0。

### 3.2 多卡片（不同 id，task-9 核心重算）

| 场景（不同 id） | 旧均值 / P95 / 最大 | 新均值 / P95 / 最大 | 均值加速 / P95 加速 | 新 refresh 次/分 | 新缓存回退限流/分 | 新 429/分 | 最大刷新间隔 | 首次刷新最大等待 | 最旧回退快照年龄 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| **2 卡** | 2593.8 / 5055.8 / 5309.2 ms | **1517.4 / 3339.0 / 11298.7 ms** | **1.71× / 1.51×** | 35.0 | 34.93 | **0** | **3476.3 ms** | 11067.3 ms | **9400.5 ms** |
| **3 卡** | 2584.3 / 5059.1 / 5309.0 ms | **2599.7 / 9782.2 / 32461.2 ms** | **0.99× / 0.52×** | 35.0 | 46.28 | **23.56** | **30007.5 ms** | 33548.4 ms | **14999.5 ms**（触顶 15 s） |
| **2 卡 + 6 次/分 Agent 调用** | 2593.8 / 5055.8 / 5309.2 ms（旧参考） | **1526.9 / 3397.2 / 11242.2 ms** | **1.70× / 1.49×** | 30.79 | 31.80 | **0** | 3476.3 ms | 11067.6 ms | 9400.5 ms |

- **2 卡不同 id**：稳态被平滑成每卡约每 3.3 s 一次刷新（全局 35 次/分）；`maxRefreshGap` 仅 3.48 s、回退快照最旧 9.4 s（<15 s 上限）、**没有 429**。因此旧“2 卡同 id 约 2.9×”不成立；不同 id 的真实收益是 **~1.7× 均值 / ~1.5× P95**。尾部：首查相位碰撞可使第二张卡首次刷新最坏等 ~11.1 s（max 11.3 s）；这不是窗口 rollover，而是入场相位问题。
- **3 卡不同 id**：均值回到与基线持平（0.99×），P95 反而更差（0.52×）。36/60 s 预算被三卡分摊后平均每卡 ~12 次/分；更严重的是重试相位会造成**饥饿**，`maxRefreshGap` 达 30.0 s、缓存超 15 s 上限后出现 429（连续模拟 23.56 次/分；每 trial 0.79 次）。
- **2 卡 + 6 次/分 Agent 调用**：Agent 调用与 refresh 共享 36/60 s tools/call 预算，refresh 降到 30.79 次/分；2 卡均值 1526.9 ms（1.70×），与无 Agent 时几乎相同（因为 2 卡本来也只用到 ~35/36，预算略紧但不触发 429）。

#### 抖动敏感性（`D × U(0.75, 1.25)`，5,000 次；破除 constant-D 相位锁定）

| 场景 | 新均值 / P95 / 最大 | 均值加速 / P95 加速 | 最大刷新间隔 | 最旧快照年龄 | 429/分 |
|---|---:|---:|---:|---:|---:|
| 单卡 | 937.6 / 1746.0 / 2275.6 ms | 2.76× / 2.89× | 1886.5 ms | 0 ms | 0 |
| 2 卡 | 1523.0 / 3384.7 / 11175.6 ms | 1.71× / 1.50× | 3549.8 ms | 10900.6 ms | 0 |
| 3 卡 | 2266.7 / 7109.8 / 24419.5 ms | 1.15× / 0.71× | 23339.2 ms | 14969.6 ms | 0.64 |
| 2 卡 + Agent6 | 1516.3 / 3352.4 / 11263.8 ms | 1.71× / 1.51× | 3546.2 ms | 10900.6 ms | 0 |

方向不变：单卡 ~2.8×、2 卡 ~1.7×、3 卡接近或低于基线。抖动把 3 卡均值从 2.60 s 改善到 2.27 s、429 从 23.56/分 降到 0.64/分，但尾部和长间隔仍在——说明主问题不是常量 D，而是**重试入场公平性**。

#### 为什么 3 卡 `maxRefreshGap` 仍约 30 s？

不是“36/60 s 预算 + 3 卡均分”就能解释的硬上限——若只是公平分摊，每卡约 12 次/分 ≈ 每 5 s 一次，最大间隔应只有 ~5 s。30 s 是**共享预算 + 1667 ms 最小间隔 + 客户端重试节奏**叠加出的相位饥饿尾部：预算满时 `retryAfterMs` 取“最老阻塞调用腾出窗口”的时间（且被夹到 500–10000 ms），客户端 `nextDelay=max(1500, retryAfter)` 让被拒卡片以约 1.65 s 的节奏重试，略早于 1667 ms 全局槽位；另外两张卡不断抢到槽位时，这张卡会连续撞墙。饥饿期间其缓存超过 15 s，Host 只能返回 429（不再回退旧快照），成功刷新间隔就被拉到 ~30 s；常数 D 的周期性相位锁定放大了它，抖动可部分打破（均值 1.15×、429 0.64/分）但尾部仍在。2 卡不同 id 下预算尚有富余，稳态最大间隔只有 3.48 s、无 429；11 s 尾部只是首查相位碰撞，不是持续饥饿。

### 3.3 黑窗结论

- 旧问题（多卡一次性在 ~33 s 花光 36 次预算，然后所有卡停到 60 s 窗口滚动）：**对 1–2 卡已被平滑限流消除**——单卡永不触发；2 卡稳态 `maxRefreshGap=3.48 s`、0 429、回退快照 ≤9.4 s（<15 s 上限）。
- **但 3 卡不同 id 仍存在饥饿型长尾**（30 s 间隔、429、P95 9.78 s），2 卡也有首查相位造成的 ~11 s 尾部；所以不能宣称“黑窗彻底消失”。根因是重试入场公平性，而不是简单把预算调大；可考虑服务端排队/按卡公平队列或客户端抖动退避。

## 4. 限制

1. **热启动在 fake DSH ctx 下测得**（两组相同；不含 DSH 加载器/HTTP/auth）；B 主指标要求缓存已预热；空缓存首次启动仍需 live `tools/list`（本次预热 3.04 s）。
2. **工具定义比较**仅覆盖 10 个 `mcp__ace_music__*` 的 name/description/inputSchema；不比较 output/render/execute 闭包（同一构造逻辑）；`show_songs` 为静态实现（两边一致），9 个透传工具 digest 单独相等。
3. **播放器是模型**：未驱动浏览器/React 计时；只实测 D/D_hit；T 均匀假设；`newSeeded` 假设卡片在工具结果后 ≤~1.6 s 挂载且缓存键一致；稳态不受首查选型影响。
4. **常数 D 的多卡相位锁定**：主模型用实测中位 D（309.212 ms），会产生确定性重试相位；`jitterSensitivity` 用 `D×U(0.75,1.25)` 5,000 次作为敏感性，非主数字。真实 D 分布更宽（基线路由 255–792 ms），尾部会介于两者之间。
5. **限流模型**：60 s 窗口每次 trial 从空开始；真实进程可能已有其他工具调用使限流更早触发（2 卡+Agent6 场景部分覆盖）。只统计 refresh get_song 与模拟 Agent 调用；initialize/tools/list 不在限流窗口内。
6. **429 走客户端 rateLimited 分支**（仍按 retryAfter 调度），不是通用错误退避；通用网络/502 错误退避（2500→…→20000）未在联网试验中触发。
7. **A/B 网络波动**：A 中位 921 ms、P95 1329 ms、最大 2386 ms；B 中位 3.04 ms、最大 5.95 ms。仅只读调用（initialize、notifications/initialized、tools/list、get_skill）；未调用 create_song/upload 等写/扣费工具；令牌全程有效、未刷新；32 个 bench/bench-results 文件扫描 token/refresh_token/Bearer 长串 0 命中。

## 5. 复现

```powershell
cd "F:\3DATA\DSH\ACE Music 连接器\dsh-ace-music"
node -e "const c=require('crypto'),f=require('fs');for(const p of ['index.js','client.js'])console.log(p,c.createHash('sha256').update(f.readFileSync(p)).digest('hex'))"
# 期望：index.js 8ee7d481…f499 / client.js f7276310…de86
node bench/ab-hotstart-bench.mjs --pairs=20      # 真实网络；自动预热 + 隔离 DSH_HOME；含 get_skill 冷/热验证
node bench/optimized-latency-model.mjs            # 纯模型：单卡 / 2 卡 / 3 卡不同 id / 2 卡+6 Agent 调用
node bench/optimized-summary.mjs                  # 校验冻结 hash 并汇总
```

输出：

- `bench-results/optimized-hotstart-ab.json` / `optimized-hotstart-ab-samples.csv`
- `bench-results/optimized-latency-model.json` / `optimized-latency-model.csv`
- `bench-results/optimized-summary.json`（含源码 hash、文件清单+SHA-256、复现命令、限制）
- 基线文件（`baseline-*`、`latency-model.*`、`plugin-e2e.*`、`baseline/`）保持原样。

## 6. 一句话

- **热启动（工具就绪）**：921.3 ms → **3.04 ms**，中位 **303.4×**、P95 **244.7×**、最坏对最好 **140.6×**；20/20 次就绪时 0 次上游 fetch；后台仍完整校验（约 0.93 s）；10 个工具定义与实时清单**完全一致**（digest 相同、0 差异）。
- **get_skill**：冷 385 / 324 ms → 热 0.02–0.04 ms；每个名字 1 次上游 fetch + 2 次缓存命中，结果一致。
- **播放器完成态**（模型，同 D）：单卡 **2.4–2.9×**（解析 2.44–2.93×，MC 2.80×）；**2 卡不同 id 仅 1.71× 均值 / 1.51× P95**（旧“2 卡 2.9×”作废）；**3 卡不同 id 0.99× 均值 / 0.52× P95**，P95 更差，有 30 s 长尾与 429，平滑限流消除了 1–2 卡的窗口 rollover 黑窗但未消除 3 卡饥饿尾部；2 卡+6 Agent 调用 1.70×。请求量：单卡 33 次/分，2/3 卡被 36/分预算平滑封顶约 35 次/分，2 卡+Agent 约 30.8 次/分。
