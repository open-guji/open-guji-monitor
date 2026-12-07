/**
 * A 类：主动探测（每 15 分钟，纯 HTTP，单次 < 2 分钟）。
 * 每个导出的检查 = async (ctx) => aggregate(...)；ctx 见 run.mjs 的 buildContext。
 *
 * 教训沿用 ops/health-probe.sh（本套件取代了它）：探活要探**用户实际走的那条路径**，
 * 不是探「服务还活着吗」——/health 绿、裸查询 200，前端带 filter 的查询照样可能 400。
 */
import tls from 'node:tls';
import { request, parseJson, bust, bustItem, describe } from '../lib/http.mjs';
import { part, aggregate } from '../lib/result.mjs';
import { cmpVersion, uiVersionFromHtml } from '../lib/version.mjs';

const H = 3600 * 1000;

/**
 * A1 正式站首页：200 且带版本 meta（meta 丢了 e2e 的版本门禁会静默跳过一批用例）；
 * 并核对页面 meta 里的 bim 版本与 /api/version 报的 bimUi 一致——
 * 不一致说明页面缓存（或半截部署）里混着两个版本（overview#304）。
 */
export async function homePage(ctx) {
  const { cfg } = ctx;
  const r = await request(bust(`${cfg.www}/`), { timeoutMs: cfg.timeoutMs });
  const v = r.status === 200 ? uiVersionFromHtml(r.text) : null;
  ctx.memo.prodUiVersion = v;
  const ver = await request(bust(`${cfg.www}/api/version`), { timeoutMs: cfg.timeoutMs });
  const api = ver.status === 200 ? parseJson(ver.text)?.bimUi : null;
  let match;
  if (!v) match = part('meta 与 /api/version 的 bim 版本一致', 'skip', '首页读不到版本', '一致');
  else if (!api) match = part('meta 与 /api/version 的 bim 版本一致', 'skip', ver.status === 200 ? '/api/version 无 bimUi' : describe(ver), '一致', '版本接口另由 A5 检查');
  else match = part('meta 与 /api/version 的 bim 版本一致', v === api ? 'ok' : 'fail', `meta ${v} / api ${api}`, '一致', '页面缓存或部署混了两个版本');
  return aggregate('A1-home', '正式站首页', [
    part('首页', r.status === 200 ? 'ok' : 'fail', describe(r), 'HTTP 200'),
    part('bim-ui-version meta', r.status !== 200 ? 'skip' : (v ? 'ok' : 'fail'), v ?? '（缺）', '存在'),
    match,
  ]);
}

/**
 * A1 部署停更：main 的 nextjs/package.json 要求 book-index-ui ≥ X，
 * 测试站（push main 自动部署）须在 stagingLagHours 内跟上，
 * 正式站（人手动 promote）须在 prodLagHours 内跟上；宽限期内只记 warn。
 */
export async function deployLag(ctx) {
  const { cfg, required, pkgChangedAt, now } = ctx;
  if (!required) {
    return aggregate('A1-deploy-lag', '部署停更', [part('main 要求版本', 'skip', '读不到 nextjs/package.json', '')]);
  }
  const ageH = pkgChangedAt ? (now - pkgChangedAt) / H : null;
  const ageText = ageH == null ? '改动时间未知' : `main 改版本后 ${ageH.toFixed(1)} 小时`;

  const s = await request(bust(`${cfg.staging}/`), { timeoutMs: cfg.timeoutMs });
  const sv = s.status === 200 ? uiVersionFromHtml(s.text) : null;
  let pv = ctx.memo.prodUiVersion;
  if (pv === undefined) {
    const p = await request(bust(`${cfg.www}/`), { timeoutMs: cfg.timeoutMs });
    pv = p.status === 200 ? uiVersionFromHtml(p.text) : null;
  }

  const judge = (label, v, graceH) => {
    if (!v) return part(label, 'skip', '读不到版本', `≥ ${required}`, '首页检查另报');
    if (cmpVersion(v, required) >= 0) return part(label, 'ok', v, `≥ ${required}`);
    const late = ageH != null && ageH > graceH;
    return part(label, late ? 'fail' : 'warn', v, `≥ ${required}（宽限 ${graceH}h）`, ageText);
  };
  return aggregate('A1-deploy-lag', '部署停更', [
    judge('测试站 bim-ui-version', sv, cfg.stagingLagHours),
    judge('正式站 bim-ui-version', pv, cfg.prodLagHours),
  ]);
}

/**
 * A2 搜索 L1：经站点 /api/search（边缘函数 → 上海 Postgres 搜索机；Meilisearch 2026-11-30 已下线，
 * 原来直打 api.openguji.com/indexes 的写法此后一直 521）搜「史記」——200、works 有命中、耗时 < 阈值、
 * 命中数不低于基线 90%（防索引塌缩）。四类索引（works/books/entities/collections）在结果里都要有 ≥ 1 条。
 * 检查项 ID 沿用 A2-search-l1，免得已开的单和基线断档。
 */
export async function searchL1(ctx) {
  const { cfg } = ctx;
  const parts = [];
  const r = await request(`${cfg.www}/api/search?q=${encodeURIComponent(cfg.searchQuery)}&limit=1`, { timeoutMs: cfg.timeoutMs });
  const j = r.status === 200 ? parseJson(r.text) : undefined;
  const by = new Map((j?.results || []).map((x) => [x.indexUid, x]));
  const hits = by.get('works')?.estimatedTotalHits ?? by.get('works')?.totalHits;
  parts.push(part(`搜「${cfg.searchQuery}」`, r.status === 200 && j ? 'ok' : 'fail', describe(r), 'HTTP 200（/api/search）'));
  if (j) {
    parts.push(part('命中', hits > 0 ? 'ok' : 'fail', hits ?? '（无）', '> 0'));
    // 边缘缓存命中时耗时不代表后端；只在 MISS 或没有该头时按阈值判
    const cached = /hit/i.test(r.headers?.get?.('x-search-cache') || '');
    parts.push(part('耗时', cached || r.ms < cfg.searchMaxMs ? 'ok' : 'fail', `${r.ms}ms${cached ? '（缓存命中）' : ''}`, `< ${cfg.searchMaxMs}ms`));
    const key = `searchHits:pg:${cfg.searchQuery}`; // pg：Meili 时代的基线是封顶 1000，换键重新攒
    const b = ctx.baseline(key);
    if (b == null) {
      parts.push(part('命中数 vs 基线', 'skip', hits, `≥ 基线×${cfg.searchBaselineRatio}`, '基线样本不足，先攒'));
    } else {
      const ok = hits >= b * cfg.searchBaselineRatio;
      parts.push(part('命中数 vs 基线', ok ? 'ok' : 'fail', hits, `≥ ${Math.ceil(b * cfg.searchBaselineRatio)}（基线 ${b}）`));
    }
    // 只有正常时才进基线：塌缩的数不能把基线拖下来
    if (hits > 0 && (b == null || hits >= b * cfg.searchBaselineRatio)) ctx.record(key, hits);
    for (const idx of ['books', 'entities', 'collections']) {
      const n = by.get(idx)?.hits?.length;
      parts.push(part(`索引 ${idx}`, n >= 1 ? 'ok' : 'warn', n ?? '（缺）', `「${cfg.searchQuery}」下 ≥ 1 条`));
    }
  }
  return aggregate('A2-search-l1', '搜索 L1（Postgres）', parts);
}

/**
 * A8 全文搜索（正文）：经站点 /api/fulltext（边缘函数 → 上海 Manticore，open-guji/guji-text-search），只发 GET、不用密钥。
 * 1) op=status 的 enabled；2) 固定热查询 plain：200、命中段数 ≥ 基线×90%、耗时 < 阈值、结果带书名（titles.json 丢失时没有 title）；
 * 3) near 查询与 op=fetch 上下文各 200。
 * 开关被人关掉（enabled:false）是有意操作：记 warn、不开单，也不再打后续请求。
 * 上游错误按码分开写在报告里：503 upstream = 搜索机不通／令牌或地址配错；504 timeout；503 busy = 排队满；503 warming/index_unavailable = 索引没就绪。
 */
export async function fulltext(ctx) {
  const { cfg } = ctx;
  const parts = [];
  const st = await request(bust(`${cfg.www}/api/fulltext?op=status`), { timeoutMs: cfg.timeoutMs });
  const sj = st.status === 200 ? parseJson(st.text) : undefined;
  parts.push(part('开关 status', sj ? (sj.enabled === true ? 'ok' : 'warn') : 'fail', sj ? `enabled=${sj.enabled}${sj.reason ? `（${sj.reason}）` : ''}` : describe(st), 'enabled=true',
    sj && sj.enabled !== true ? '开关被关（fulltext-switch 或未配源站），不开单' : undefined));
  if (!sj || sj.enabled !== true) return aggregate('A8-fulltext', '全文搜索（正文）', parts);

  const call = (qs) => request(`${cfg.www}/api/fulltext?${qs}`, { timeoutMs: cfg.fulltextTimeoutMs });
  const errCode = (r) => { const e = parseJson(r.text); return e?.error ? `${e.error}${e.message ? `：${e.message}` : ''}` : ''; };
  const q = encodeURIComponent(cfg.fulltextQuery);

  const r = await call(`q=${q}&mode=plain&group=book&limit=3&per_book=1`);
  const j = r.status === 200 ? parseJson(r.text) : undefined;
  parts.push(part(`正文搜「${cfg.fulltextQuery}」`, j ? 'ok' : 'fail', j ? describe(r) : `${describe(r)} ${errCode(r)}`.trim(), 'HTTP 200'));
  if (j) {
    const total = j.total?.passages;
    const cached = /hit/i.test(r.headers?.get?.('x-fulltext-cache') || '');
    parts.push(part('命中段数', total > 0 ? 'ok' : 'fail', total ?? '（无）', '> 0'));
    parts.push(part('耗时', cached || r.ms < cfg.fulltextMaxMs ? 'ok' : 'fail', `${r.ms}ms${cached ? '（缓存命中）' : ''}`, `< ${cfg.fulltextMaxMs}ms`));
    const key = `fulltextHits:${cfg.fulltextQuery}`;
    const b = ctx.baseline(key);
    if (b == null) {
      parts.push(part('命中段数 vs 基线', 'skip', total, `≥ 基线×${cfg.searchBaselineRatio}`, '基线样本不足，先攒'));
    } else {
      const ok = total >= b * cfg.searchBaselineRatio;
      parts.push(part('命中段数 vs 基线', ok ? 'ok' : 'fail', total, `≥ ${Math.ceil(b * cfg.searchBaselineRatio)}（基线 ${b}）`, '索引缺书或被截断时塌缩'));
    }
    if (total > 0 && (b == null || total >= b * cfg.searchBaselineRatio)) ctx.record(key, total);
    const g = j.groups?.[0];
    parts.push(part('结果带书名', g?.title ? 'ok' : 'fail', g?.title ?? '（缺）', '非空', '读数据站 current/read/titles.json 失败时没有书名'));
    const hitId = g?.hits?.[0]?.id;
    if (hitId) {
      const f = await call(`op=fetch&id=${encodeURIComponent(hitId)}&context=1`);
      parts.push(part('fetch 上下文', f.status === 200 && parseJson(f.text) ? 'ok' : 'fail', f.status === 200 ? describe(f) : `${describe(f)} ${errCode(f)}`.trim(), 'HTTP 200'));
    }
  }
  const n = await call(`q=${q}&mode=near&group=none&limit=2`);
  parts.push(part('near 查询', n.status === 200 && parseJson(n.text) ? 'ok' : 'fail',
    n.status === 200 ? describe(n) : `${describe(n)} ${errCode(n)}`.trim(), `HTTP 200，< ${cfg.fulltextNearMaxMs}ms`));
  if (n.status === 200) parts.push(part('near 耗时', n.ms < cfg.fulltextNearMaxMs ? 'ok' : 'fail', `${n.ms}ms`, `< ${cfg.fulltextNearMaxMs}ms`, '冷查询偶尔约 4 秒是已知情况'));
  return aggregate('A8-fulltext', '全文搜索（正文）', parts);
}

/** A2 搜索 L2：兜底分片清单可取、四类齐全。L1 挂时它是唯一的搜索。 */
export async function searchL2(ctx) {
  const { cfg } = ctx;
  const latest = await getLatest(ctx);
  if (!latest.commitId) {
    return aggregate('A2-search-l2', '搜索 L2（分片兜底）', [part('latest.json', 'fail', latest.desc, '可取且有 commitId')]);
  }
  const r = await request(bust(`${cfg.data}/v/${latest.commitId}/search/meta.json`), { timeoutMs: cfg.timeoutMs });
  const meta = r.status === 200 ? parseJson(r.text) : undefined;
  const parts = [part('分片清单 meta.json', meta ? 'ok' : 'fail', describe(r), 'HTTP 200 且 JSON')];
  if (meta) {
    const by = new Map((meta.indices || []).map((i) => [i.type, i]));
    for (const t of ['work', 'book', 'collection', 'entity']) {
      const c = by.get(t)?.docCount;
      parts.push(part(`L2 ${t}`, c > 0 ? 'ok' : 'fail', c ?? '（缺）', '> 0'));
    }
  }
  return aggregate('A2-search-l2', '搜索 L2（分片兜底）', parts);
}

/** 同一次运行里 latest.json 只取一次 */
export async function getLatest(ctx) {
  if (!ctx.memo.latest) {
    ctx.memo.latest = (async () => {
      const r = await request(bust(`${ctx.cfg.data}/latest.json`), { timeoutMs: ctx.cfg.timeoutMs });
      const j = r.status === 200 ? parseJson(r.text) : undefined;
      return { r, json: j, commitId: j?.commitId ?? null, desc: j ? describe(r) : `${describe(r)}${r.status === 200 ? '，JSON 解析失败' : ''}` };
    })();
  }
  return ctx.memo.latest;
}

/** A3 数据桶：发布指针、版本文件、锚点条目、h1 根清单都 200 且 JSON 可解析 */
export async function dataBucket(ctx) {
  const { cfg, anchors } = ctx;
  const parts = [];
  const latest = await getLatest(ctx);
  parts.push(part('latest.json', latest.commitId ? 'ok' : 'fail', latest.desc, '200、JSON、有 commitId'));

  const jsonProbe = async (label, path) => {
    const r = await request(bust(`${cfg.data}/${path}`), { timeoutMs: cfg.timeoutMs });
    const j = r.status === 200 ? parseJson(r.text) : undefined;
    parts.push(part(label, j !== undefined ? 'ok' : 'fail', r.status === 200 && j === undefined ? `${describe(r)}，JSON 解析失败` : describe(r), '200 且 JSON'));
    return j;
  };
  const ver = await jsonProbe('current/version.json', 'current/version.json');
  // latest.json 的 commitId 是 12 位短哈希，current/version.json 是 40 位全哈希（09-27 线上实测）——按前缀比
  if (ver && latest.commitId && ver.commitId && !sameCommit(ver.commitId, latest.commitId)) {
    // 部署刚切换的几分钟内可能短暂不一致；连续 2 次才开单，足以滤掉
    parts.push(part('version.json 与 latest.json 同版本', 'fail', `${ver.commitId} ≠ ${latest.commitId}`, '相同', 'CDN 未刷新'));
  }
  for (const [kind, id] of Object.entries(anchors.entries)) {
    const e = await jsonProbe(`锚点 ${kind} ${id}`, `current/entry/${id}.json${latest.commitId ? `?v=${latest.commitId}` : ''}`);
    if (e && e._promoted_to) parts.push(part(`锚点 ${kind} 非墓碑`, 'fail', `已升格为 ${e._promoted_to}`, '无 _promoted_to', '换 e2e/fixtures/anchors.ts 的锚点'));
  }
  await jsonProbe('h1/manifest-root.json', 'h1/manifest-root.json');
  return aggregate('A3-data-bucket', '数据桶', parts);
}

export function sameCommit(a, b) {
  const x = String(a).toLowerCase();
  const y = String(b).toLowerCase();
  return Math.min(x.length, y.length) >= 7 && (x.startsWith(y) || y.startsWith(x));
}

/** A4 条目页：正式站与测试站的 SSR /item/<id> 都要 200 且 HTML 含书名（SSR 回退成空壳时会缺） */
export async function itemPages(ctx) {
  const { cfg, anchors } = ctx;
  const id = anchors.entries.work;
  // 条目页不能挂 `?_=`（会被 308 成干净地址），用白名单里的 page 绕缓存，见 bustItem
  const sites = [['正式站', cfg.www]];
  if (cfg.staging !== cfg.www) sites.push(['测试站', cfg.staging]);
  const parts = [];
  for (const [label, base] of sites) {
    const b = await request(bustItem(`${base}/item/${id}`), { timeoutMs: cfg.timeoutMs });
    const has = b.status === 200 && b.text.includes(anchors.workTitle);
    parts.push(
      part(`${label} /item/${id}`, b.status === 200 ? 'ok' : 'fail', describe(b), 'HTTP 200'),
      part(`${label} HTML 含书名`, b.status !== 200 ? 'skip' : (has ? 'ok' : 'fail'), has ? `含「${anchors.workTitle}」` : '不含', `含「${anchors.workTitle}」`, 'SSR 回退成空壳时会缺'),
    );
  }
  return aggregate('A4-item-pages', '条目页', parts);
}

// F1 回归：公开反馈列表里不许出现邮箱或手机号
export const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/;
export const PHONE_RE = /(?<![\d])1[3-9]\d{9}(?![\d])/;
const SKIP_FIELDS = new Set(['id', 'createdAt', 'updatedAt']);

/** 找公开反馈里泄露的个人信息，返回命中的「条目id.字段」列表（不回显内容本身） */
export function findPii(items) {
  const hits = [];
  for (const it of items || []) {
    for (const [k, v] of Object.entries(it || {})) {
      if (SKIP_FIELDS.has(k) || typeof v !== 'string') continue;
      if (EMAIL_RE.test(v)) hits.push(`${it.id}.${k}(邮箱)`);
      else if (PHONE_RE.test(v)) hits.push(`${it.id}.${k}(手机)`);
    }
  }
  return hits;
}

/** A5 边缘函数 */
export async function edgeFunctions(ctx) {
  const { cfg } = ctx;
  const parts = [];

  const f = await request(bust(`${cfg.www}/api/feedback?limit=100`), { timeoutMs: cfg.timeoutMs });
  const fj = f.status === 200 ? parseJson(f.text) : undefined;
  parts.push(part('GET /api/feedback', fj?.success ? 'ok' : 'fail', describe(f), '200 且 success'));
  if (fj?.success) {
    ctx.memo.feedbackItems = fj.items || [];
    const pii = findPii(fj.items);
    parts.push(part('公开列表无邮箱／手机号', pii.length ? 'fail' : 'ok', pii.length ? pii.slice(0, 5).join('，') : `扫 ${fj.items?.length ?? 0} 条 0 命中`, '0 命中', 'F1 脱敏回归'));
  }

  const me = await request(`${cfg.www}/api/auth/me`, { timeoutMs: cfg.timeoutMs });
  parts.push(part('GET /api/auth/me（未登录）', me.status === 401 ? 'ok' : 'fail', describe(me), 'HTTP 401'));

  // 不带参数：配置齐时应 400（invalid_client 等）；生产没配 OAuth 变量时是 503 temporarily_unavailable
  // ——后者是「未配置」不是故障，记 warn；404／5xx 平台错误／连不上才算挂
  const o = await request(`${cfg.www}/oauth/authorize`, { timeoutMs: cfg.timeoutMs });
  const oj = parseJson(o.text);
  let os = 'fail';
  let note = '';
  if (o.status === 400 || o.status === 302) os = 'ok';
  else if (o.status === 503 && oj?.error === 'temporarily_unavailable') { os = 'warn'; note = '生产未配 OAuth 环境变量'; }
  parts.push(part('GET /oauth/authorize（无参数）', os, describe(o), '400／302（未配置时 503 记 warn）', note));

  return aggregate('A5-edge', '边缘函数', parts);
}

/** A6 测试站：首页 200，robots.txt 全禁（测试站不许被搜索引擎收录） */
export async function staging(ctx) {
  const { cfg } = ctx;
  const h = await request(bust(`${cfg.staging}/`), { timeoutMs: cfg.timeoutMs });
  const r = await request(bust(`${cfg.staging}/robots.txt`), { timeoutMs: cfg.timeoutMs });
  const disallowAll = r.status === 200 && robotsDisallowsAll(r.text);
  return aggregate('A6-staging', '测试站', [
    part('测试站首页', h.status === 200 ? 'ok' : 'fail', describe(h), 'HTTP 200'),
    part('robots.txt 全禁', disallowAll ? 'ok' : 'fail', r.status === 200 ? (disallowAll ? 'User-agent: * / Disallow: /' : '不是全禁') : describe(r), 'User-agent: * + Disallow: /'),
  ]);
}

export function robotsDisallowsAll(text) {
  // 找 User-agent: * 那一组，组内要有 `Disallow: /`（整站）
  const lines = String(text).split(/\r?\n/).map((l) => l.replace(/#.*/, '').trim()).filter(Boolean);
  let inStar = false;
  for (const l of lines) {
    const m = l.match(/^([A-Za-z-]+)\s*:\s*(.*)$/);
    if (!m) continue;
    const k = m[1].toLowerCase();
    const v = m[2].trim();
    if (k === 'user-agent') inStar = v === '*';
    else if (inStar && k === 'disallow' && v === '/') return true;
  }
  return false;
}

/** 取证书剩余天数；可注入 connect 以便单测 */
export function certDaysLeft(host, { port = 443, timeoutMs = 15000, now = Date.now(), connect = tls.connect } = {}) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    const sock = connect({ host, port, servername: host, rejectUnauthorized: false, timeout: timeoutMs }, () => {
      const cert = sock.getPeerCertificate();
      sock.end();
      if (!cert?.valid_to) return finish({ error: '拿不到证书' });
      const until = Date.parse(cert.valid_to);
      finish({ days: Math.floor((until - now) / 86400000), validTo: cert.valid_to, authorized: sock.authorized, authError: sock.authorizationError });
    });
    sock.on('timeout', () => { sock.destroy(); finish({ error: `超时 ${timeoutMs}ms` }); });
    sock.on('error', (e) => finish({ error: e.code || e.message }));
  });
}

/** A7 TLS：四个域名证书剩余 > 14 天 */
export async function tlsCerts(ctx) {
  const { cfg, now } = ctx;
  const results = await Promise.all(cfg.tlsHosts.map((h) => certDaysLeft(h, { now, timeoutMs: cfg.timeoutMs, connect: ctx.tlsConnect })));
  const parts = cfg.tlsHosts.map((h, i) => {
    const r = results[i];
    if (r.error) return part(h, 'fail', r.error, `剩余 > ${cfg.tlsMinDays} 天`);
    return part(h, r.days > cfg.tlsMinDays ? 'ok' : 'fail', `剩 ${r.days} 天（至 ${r.validTo}）`, `> ${cfg.tlsMinDays} 天`);
  });
  return aggregate('A7-tls', 'TLS 证书', parts);
}

// 公开仓每 15 分钟跑的 A 类：只打公开站点，结果可以公开
export const PROBE_CHECKS = [homePage, searchL1, searchL2, fulltext, dataBucket, itemPages, edgeFunctions, staging, tlsCerts];
// A1「部署停更」要读私有仓 nextjs/package.json 与其 git 历史，挪到私有仓那一半（与 B 类一起每小时跑）
export const PRIVATE_PROBE_CHECKS = [deployLag];
