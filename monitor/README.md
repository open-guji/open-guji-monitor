# monitor/ — 线上监控与告警

跑在 GitHub Actions 上，与被监控对象解耦。零依赖，Node ≥ 20。取代了网站仓原来的 `health-check.yml`＋`ops/health-probe.sh`／`health-alert.sh`（原探活项已全部并入 A2）。

**拆成两半跑**（2026-09-27 任务书 §八）：代码只在公开仓 `open-guji/open-guji-monitor` 维护。

| 类 | 在哪跑 | 频率 | 内容 |
|---|---|---|---|
| **A** 主动探测（A1 首页、A2～A8） | 公开仓 `monitor.yml` | 每 5 分钟（自续循环） | 纯 HTTP，只打公开站点，单次 < 2 分钟 |
| **C** 契约冒烟 ＋ 新旧对比 | 公开仓 | 每 6 小时（对比 HTTP 采样随 A 每 5 分钟） | `e2e` 的 contract 项目打正式站，结果折成一项 |
| **A1-deploy-lag** 部署停更 ＋ **B** 数据监测 | 私有仓 kaiyuanguji-web `monitor.yml`（checkout 本仓代码，`--suite private --repo-root .`） | 每小时 | 要读私有仓 `nextjs/package.json`，要 `ERROR_VIEW_TOKEN`／`FEEDBACK_ADMIN_TOKEN`；告警开在私有仓 |

公开仓的日志与 issue 只含公开站点的探测结果；错误汇总、反馈计数只出现在私有仓。

## 探测自续（loop）

（overview#280 M1）GitHub 对 cron 降频，靠 cron 的 A 探测实际间隔是几小时。现在：

- `monitor.yml` 的 **`loop` job**：一段最长 335 分钟（单 job 上限 360），里面 `monitor/loop.mjs` 按「段开始 + k×5 分钟」对齐，每轮起一个 `run.mjs --suite probe` 子进程（单轮超 4 分钟强杀）。某一轮崩了／拖长了不影响下一轮；拖过若干个间隔就跳过、不补跑。
- 段末 `gh workflow run monitor.yml -f suite=loop` 发起下一段（用 `GITHUB_TOKEN`，需要 `actions: write`；`workflow_dispatch` 不受「GITHUB_TOKEN 不触发新 run」限制）。`concurrency: monitor-loop`、不取消进行中的：下一段排队，前一段结束就接上，中间空档约 1 分钟（装环境）。状态先排下一段再存 cache。
- **`ensure-loop`（cron 每 15 分钟）**：`gh run list` 看有没有标题含 `loop` 且未结束的 run（`run-name` 给 loop 段起的名是 `Monitor · loop`）；没有就起一段。cron 被降频也没关系，它只是兜底。
- 手动起一段：Actions → Monitor → Run workflow，`suite=loop`。手动只跑一轮验通：`suite=probe`（可勾 dry run）。
- 想停：取消正在跑的 `Monitor · loop` run，并暂时禁用 workflow（否则 ensure-loop 会把它再拉起来）。
- **改了监控代码，要等下一段才生效**：一段用的是启动时 checkout 的代码，最长 5.5 小时才换下一段。急用（例如改了会让某项一直红的探针）就手动 dispatch 一次 `suite=loop` 起新段，再取消旧段（先起后取消，新段在 concurrency 里排队，旧段一停就接上）。取消的旧段不存状态，丢最近一段时间的基线和单据记录，会从 open 的 monitor 单找回，最坏晚一轮开单。2026-09-29 就是这样换的段（A4 的 `?_=` 被网站 308 那次）。
- **节奏变了带来的影响**：连续 2 次失败才开单，现在最快约 10 分钟开单（原来 30 分钟）；搜索命中数基线取「最近 144 次」（5 分钟一轮 ≈ 12 小时，原来 48 次 ≈ 12 小时）；对比采样每 5 分钟一次，仍保留 72 小时。
- 状态存 Actions cache（`monitor-state-probe-<run_id>`）；一段被取消／超时丢了没存的状态，会从 open 的 monitor 单找回，最坏晚一轮开单。

## 告警怎么发

- 每个检查项（下表的 ID）至多一张 open 的 issue，标签 `monitor`，正文首行藏 `<!-- monitor-check:ID -->`（**别删**，靠它认单）。
- **连续 2 次失败才开单**；已开的单，失败内容（哪些子项挂了）变了立刻评论一次，否则每 6 小时提醒一次；
  **恢复即自动关单**，评论恢复时间与持续时长。
- `warn`（例：正式站还没 promote 新版本、OAuth 未配置）不开单；`skip`（缺 secret）既不开单也不关单。
- 邮件：GitHub 的 issue 通知（仓主默认收到；见文末「要用户配的」）。另外开单／变化／恢复时推一次 IM webhook（未配就跳过，见「告警推送」）。
- 检查失败不会让 workflow 变红（免得每 15 分钟多一封「run failed」邮件）；**workflow 红 = 告警链路自己坏了**，要看。
- 状态（连续失败数、issue 号、搜索命中基线）存 Actions cache；丢了会从 open 的 monitor 单找回，最坏晚一轮开单。
- 人手关掉一张还在失败的单：下一次失败会重新开（状态机当它是新故障）。想让某项闭嘴，调阈值或在 `checks/` 里把它去掉，别靠关单。

## 告警推送

开单／失败内容变化／恢复这三种动作，除了 issue，还会往 IM webhook 推一条（持续失败与 6 小时提醒不推）。推送做在 `run.mjs` 里（`lib/notify.mjs`，node 直接 POST）——loop 段里每 5 分钟起一个 `run.mjs` 子进程，没有 workflow step 可挂。

- **只用一个可选 secret `HEALTH_NOTIFY_WEBHOOK`**；没配就静默跳过，不影响 issue 告警。可选变量 `HEALTH_NOTIFY_FORMAT`：`generic`（默认，`{"text":…}`）｜`feishu`｜`dingtalk`｜`slack`｜`pushplus`，取值与私有仓 `ops/health-notify.sh` 一致。pushplus 时 secret 填 token 本身或含 `token=` 的 URL（发往固定端点）。
- secret 只在 loop、probe、smoke 三个 job 里跑 `run.mjs` 的那一步以环境变量挂上，不写进 `run:` 命令行。
- **本仓公开：日志、报告、issue 里不许出现 webhook 地址或 token。** 推送失败只写异常类型和错误码，响应体不进日志，写出去前统一过 `redact()`。
- 推送失败不抛、不改退出码，报告里留一行「推送：⚠️ …」（已脱敏）和一条 `::warning::`。
- 私有仓 `--suite private` 那一步不挂这个 secret，仍由它自己的 workflow step 用 `ops/health-notify.sh` 推，不会重复。
- **验通**：Actions → Monitor → Run workflow，`suite = probe`，勾 `notify_test`。它不探测、不碰 issue，只发一条固定文本「【监控测试】推送链路正常」；没配 secret 或发送失败，这一步会变红。**不要用 loop 验**。
- 改了推送代码（或 secret）之后，运行中的 loop 段还是旧代码，要等下一段才生效（见上「探测自续」）。

## 检查项

每项由若干子项组成，报告里每个子项都列「实测／阈值」。阈值都能用环境变量覆盖（`config.mjs`）。

### A1-home 正式站首页
- `https://www.openguji.com/` 200，且 HTML 带 `<meta name="bim-ui-version">`（丢了 e2e 的版本门禁会静默跳过一批用例）；
- 页面 meta 里的 bim 版本与 `/api/version` 的 `bimUi` **一致**（CUT2 后 www 是全栈，两处都由同一次构建写入；不一致说明页面缓存或半截部署里混了两个版本）。`/api/version` 读不到时只 skip，不告警。
- 误报：几乎不会；连续两次（≥15 分钟）打不开就是真挂。

### A1-deploy-lag 部署停更
- main 的 `nextjs/package.json` 要求 `book-index-ui ≥ X`。测试站（push main 自动部署）须在 **3 小时**内跟上，
  正式站（人手 promote）须在 **72 小时**内跟上；宽限期内只记 warn。改动时间取 `git log -- nextjs/package.json`。
- 调：`MON_STAGING_LAG_HOURS`、`MON_PROD_LAG_HOURS`。promote 节奏变慢就调大后者。

### A2-search-l1 搜索 L1（Postgres）
- 经站点 `GET /api/search?q=史記&limit=1`（边缘函数 → 上海 Postgres 搜索机；**Meilisearch 2026-12-07 前已下线**，原直打 `api.openguji.com/indexes` 的写法一直 521，已换掉）：200、works 命中 > 0、
  **耗时 < 3 s**（边缘缓存 HIT 时不按阈值判）、**命中数 ≥ 基线 × 90%**（基线 = 最近若干次正常值的中位数，头 3 次只攒不判；塌缩值不进基线）；books／entities／collections 在结果里各 ≥ 1 条（缺只记 warn）。
- 检查项 ID 沿用 `A2-search-l1`，已开的单和基线不断档；连续 3 次失败才开单。
- 调：`MON_SEARCH_MAX_MS`、`MON_SEARCH_BASELINE_RATIO`、`MON_SEARCH_Q`。
- 修法：503 `upstream` → 上海搜索机或 search-api 不通，见网站仓 `docs/runbook.md` §3（Shanghai CVM rescue）。

### A8-fulltext 全文搜索（正文）
- 经站点 `GET /api/fulltext`（边缘函数 → 上海 Manticore，仓 open-guji/guji-text-search），只发 GET，不用密钥，共约 4 个请求／轮：
  `op=status` 的 `enabled`；热查询「學而時習之」plain（200、命中段数 > 0 且 ≥ 基线×90%、耗时 < 5 s、第一组带书名）；
  用命中的第一段 id 打 `op=fetch&context=1`；`mode=near` 查询（200、< 8 s）。
- **开关被关（`enabled:false`）记 warn、不开单**：那是 fulltext-switch 的有意操作；之后的请求也不发。
- 失败时说明里带上游错误码：503 `upstream` = 搜索机不通／令牌或地址配错；504 `timeout`；503 `busy` = 排队满；503 `warming`／`index_unavailable` = 索引没就绪。书名缺失 = 数据站 `current/read/titles.json` 读不到。
- 调：`MON_FULLTEXT_Q`、`MON_FULLTEXT_MAX_MS`（5000）、`MON_FULLTEXT_NEAR_MAX_MS`（8000，near 冷查询约 4 秒是已知情况）。
- 边缘缓存命中时耗时不代表后端；探测间隔（30 分钟）大于缓存时间，所以基本总是回源。

### A2-search-l2 搜索 L2（分片兜底）
- `data/v/<commitId>/search/meta.json` 可取，work／book／collection／entity 四类 docCount > 0。L1 挂时它是唯一的搜索。

### A3-data-bucket 数据桶
- `latest.json`（有 commitId）、`current/version.json`（与 latest 同版本，否则 CDN 未刷新）、
  锚点条目 `current/entry/<id>.json`（锚点取 `e2e/fixtures/anchors.ts` 的 work／entity，且不许是墓碑）、
  `h1/manifest-root.json`，全部 200 且 JSON 可解析。
- 误报：部署切换的几分钟里 version 与 latest 可能短暂不一致——连续 2 次才开单足以滤掉。锚点被升格／合并时换 anchors.ts。

### A4-item-pages 条目页
- 正式站与测试站的 SSR `/item/<史記>` 都 200 且 HTML 含「史記」（SSR 回退成空壳时会缺）。CUT2 后 `/book-index?id=` 只是 308 到 `/item/`，不再单测。

### A5-edge 边缘函数
- `GET /api/feedback` 200 且公开列表**无邮箱／手机号**（F1 脱敏回归；只报「条目 id.字段」，不回显内容）；
- `GET /api/auth/me` 未登录 401；
- `GET /oauth/authorize`（无参数）400／302 为正常；生产没配 OAuth 变量时是 503 `temporarily_unavailable`，记 **warn** 不开单。
- 误报：用户把邮箱写进反馈正文且脱敏规则漏了 → 这是真问题（去 feedback.js 补规则），不是误报。

### A6-staging 测试站
- 首页 200；`robots.txt` 的 `User-agent: *` 组里有 `Disallow: /`（测试站不许被收录）。

### A7-tls TLS 证书
- www／data／api／staging 四个域名证书剩余 **> 14 天**。调：`MON_TLS_MIN_DAYS`、`MON_TLS_HOSTS`。

### B1-errors 前端错误数
- 读 `GET /api/track-error?summary=1&window=1h`（网站仓 web#69 新增，要 `ERROR_VIEW_TOKEN`；只回计数＋前 5 种消息摘要，不回 IP／stack／UA／页面）。
- 规则：最近 1 小时 > **max(20, 前 23 小时每小时均值 × 5)** 就报。均值刻意不含本小时。
- 缺 GitHub secret → skip（「未配置」）；生产没配变量（503）→ skip；两边 token 不一致（401）→ fail。
- 调：`MON_ERROR_FLOOR`、`MON_ERROR_FACTOR`。某种已知噪音错误刷量 → 标 resolved 不减计数（计数按 key 数），
  应在前端上报侧过滤掉它。

### B2-feedback-rate 反馈量
- 最近 1 小时新反馈 **> 20 条**就报（防刷）。有 `FEEDBACK_ADMIN_TOKEN` 时读 `GET /api/feedback?summary=1`（本 PR 新增，只回条数）；
  没有就退回数公开列表（只数得到公开可见的，是下界，报告里注明）。调：`MON_FEEDBACK_MAX_PER_HOUR`。

### B3-freshness 数据新鲜度
- 正式站 `latest.json` 记的三仓 commit（draft／production／text）与各仓 main 比（GitHub compare API）：
  main 上有、线上没收的提交里**最早那条超过 36 小时**就报（管线卡住，如 2026-08 跨仓 PAT 失效 5 天没上线）。
- 仓读不到（403／404）→ skip。调：`MON_FRESHNESS_MAX_HOURS`。

### B4-fulltext-origin 全文搜索机自检（私有半边）
- 读上海搜索机 `GET /v1/health`（引擎 ≥ 0.1.4；用只读监控令牌 `GUJI_MONITOR_TOKEN`，只能读这一个接口）。源站地址 `FULLTEXT_ORIGIN`、令牌 `FULLTEXT_MONITOR_TOKEN` 都是私有仓的 GitHub secret，报告里不出现；缺配置 skip。
- fail：连不上／非 200（404 = 令牌不对或引擎旧）、`ok=false`（searchd 不通，或索引段数与段库不一致）、可用内存 < 500 MB、磁盘空闲 < 5000 MB。
- warn（不开单）：1 分钟负载 > 3、近 5 分钟 busy／timeout 占比 > 5%（样本 ≥ 20）。另记近 5 分钟搜索 p50／p95。
- 调：`MON_FT_MEM_MIN_MB`、`MON_FT_DISK_MIN_MB`、`MON_FT_LOAD_MAX`、`MON_FT_ERR_RATIO`。

### C1-contract e2e 契约冒烟（正式站）
- `npx playwright test --project=contract`（纯 HTTP，不装浏览器），有用例挂即 fail；重试后才过记 warn。报告作 artifact 留 7 天。

## 正式站与测试站对比

CUT2（2026-09-28）后 www 已是全栈（`kyg-ssr-spike`），原先的「旧·静态 vs 新·全栈（ssr-test）」对比不再成立，改为 **正式站 www vs 测试站 staging**（两边同一套页面）：

- **HTTP 采样**（每 15 分钟，A 那一轮顺带）：两边各打 首页、`/item/<id>`（同一组 10 个 id，热 4 冷 6，见 `perf-config.mjs`）、
  全文页（整理本卷四）；搜索两边前端都直连 `api.openguji.com`，记为「共用」。
  每条记 首字节时间、总耗时、状态码、CDN 命中（`eo-cache-status` 等头）。单请求上限 10 秒，连续 2 次连不上就跳过该目标余下页面。
- **影子检查**：测试站跑同一组 A 类检查（首页、条目页、边缘函数、证书），**只记录，不开 issue**（正式站由 A 类本身盯）。
- **浏览器指标**（每 6 小时，C 那一轮顺带）：Playwright Chromium 冷缓存各测首页＋3 个条目页（热作品、人物、冷作品）的
  LCP、可交互时间（TTI 近似：DCL 与最后一个长任务结束的较大者）、TBT、FCP。
- 样本存 Actions cache（`.monitor/perf/samples.jsonl`、`.monitor-smoke/perf/vitals.jsonl`，各留 72 小时）。
- **报告**：`node monitor/compare-report.mjs --hours 48`，出 markdown：各（目标×页面类）的样本数、错误率、首字节／总耗时 p50／p95、
  CDN 命中率，同类页面「测试/正式」比值；影子检查失败率；浏览器指标 p50／p95。
  C 每一轮自动出一份 24 小时的进 Step Summary 并传 artifact；要 48 小时的，手动 workflow_dispatch `suite=compare, hours=48`。
- 换测试站地址：`MON_COMPARE_NEW`（缺省用 `MON_STAGING`）；整组目标可用 `MON_COMPARE_TARGETS`（JSON）覆盖。
- 已不再有 `ssr-test` 目标。

## 本地跑

```bash
cd monitor && npm test                        # 单测＋故障注入（本地假服务器＋假 GitHub API，不打线上）
node monitor/run.mjs --suite probe --dry-run  # 真打线上，只出报告不碰 issue（在仓根目录跑）
MON_STAGING=https://x.invalid node monitor/run.mjs --suite probe --only A6-staging --dry-run   # 手动注入
# 私有那一半（在网站仓根目录，本仓 checkout 到 monitor-src/）：
ERROR_VIEW_TOKEN=… node monitor-src/monitor/run.mjs --suite private --repo-root . --dry-run
```

故障注入：`test/fault-injection.test.mjs` 对 A 类每一项注入一种故障，断言「第 1 轮不开单 → 第 2 轮开且只开这一张 →
第 3 轮不刷评论 → 恢复后自动关并写持续时长」。真 issue 的演示（09-27 在网站仓做过一次，[web#70](https://github.com/open-guji/kaiyuanguji-web/issues/70)）：
`MON_LABEL=monitor-test MON_TITLE_PREFIX='[演示] '` 下把测试站域名指向不存在的主机，连跑两轮开单、再指回来关单。

## Actions 用量

- 公开仓：Actions 分钟数免费，A 每 15 分钟、C 每 6 小时（含装 chromium 约 3 分钟）都不计费。
- 私有仓：每小时一次、每次计 1 分钟，约 24 × 30 = **720 分钟/月**，GitHub Free 组织 2,000 分钟以内。

另：网站仓历史上 `health-check.yml` 的 `0 */6 * * *` 实际触发比预定晚 2～5 小时（09-26～27 五次实测），
GitHub 定时在负载高时会延迟甚至丢弃。15 分钟一轮的真实间隔要上线后实测；若长期 > 30 分钟，再上 Cloudflare Worker cron 作第二观察点。
