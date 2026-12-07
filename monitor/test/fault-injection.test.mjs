/**
 * 故障注入（任务书 §四·1）：A 类每一项都注入一种故障，证明
 *   第 1 轮不开单 → 第 2 轮开单（带 monitor 标签、正文带实测值）→ 恢复后自动关单并写恢复时间。
 * GitHub API 也是假的（test/fake.mjs），不刷正式 issue。
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../config.mjs';
import { PROBE_CHECKS, PRIVATE_PROBE_CHECKS } from '../checks/probe.mjs';
import { DATA_CHECKS } from '../checks/data.mjs';
import { emptyState, openAfterFor } from '../lib/state.mjs';
import { makeGithub } from '../lib/alert.mjs';
import http from 'node:http';
import { buildContext, runChecks, processAlerts, pushAlerts } from '../run.mjs';
import { startFake, FAKE_UI } from './fake.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
let fake;

function cfgFor(base) {
  return {
    ...loadConfig(),
    www: `${base}/www`, data: `${base}/data`, api: `${base}/api`, staging: `${base}/stg`,
    githubApi: `${base}/gh`, githubToken: 'x', errorViewToken: 'tok', fulltextOrigin: `${base}/ft`, fulltextMonitorToken: 'mt',
    tlsHosts: ['www.example', 'data.example'],
    timeoutMs: 5000, fulltextTimeoutMs: 5000, searchMaxMs: 1000, fulltextMaxMs: 1000,
  };
}

// 两半合起来测：公开的 A 与私有的 A1 部署停更同一套状态机
const ALL_A = [...PROBE_CHECKS, ...PRIVATE_PROBE_CHECKS];

async function round(state, now, checks = ALL_A) {
  const cfg = cfgFor(fake.base);
  const ctx = buildContext({ cfg, now, repoRoot: ROOT, state, tlsConnect: fake.tlsConnect });
  ctx.pkgChangedAt = now - 100 * 3600 * 1000;
  ctx.required ??= FAKE_UI; // 公开仓里没有 nextjs/package.json，用假站点的版本当「main 的要求」 // main 改版本已 100 小时：部署停更超出所有宽限
  const results = await runChecks(checks, ctx);
  const gh = makeGithub({ api: cfg.githubApi, repo: 'o/r', token: 'x', label: 'monitor-test' });
  const out = await processAlerts({ results, state, now, gh, runUrl: 'local' });
  return { results, ...out };
}

before(async () => { fake = await startFake(); });
after(async () => { await fake.close(); });
beforeEach(() => { fake.reset(); fake.gh.issues.clear(); });

test('基线：全绿，不开任何单', async () => {
  const r = await round(emptyState(), Date.now());
  const bad = r.results.filter((x) => x.status === 'fail' || x.status === 'warn');
  assert.deepEqual(bad.map((x) => x.id), [], JSON.stringify(bad, null, 1));
  assert.equal(fake.gh.issues.size, 0);
});

const CASES = [
  ['A1-home', '首页 502', (f) => { f.homeStatus = 502; }],
  ['A1-deploy-lag', '测试站停在旧 UI 版本', (f) => { f.stagingUi = '0.1.0'; }],
  ['A2-search-l1', '搜索超时 > 阈值', (f) => { f.searchDelayMs = 1500; }],
  ['A2-search-l1', '/api/search 回 503（PG 搜索机不通）', (f) => { f.searchStatus = 503; }],
  ['A8-fulltext', '上游不通（503 upstream）', (f) => { f.ftStatus = 503; }],
  ['A8-fulltext', '命中段数塌缩', (f) => { f.ftTotal = 0; }],
  ['A8-fulltext', '结果缺书名（titles.json 丢失）', (f) => { f.ftTitle = ''; }],
  ['A8-fulltext', '查询超时 > 阈值', (f) => { f.ftDelayMs = 1500; }],
  ['A8-fulltext', 'near 查询 504', (f) => { f.ftNearStatus = 504; }],
  ['A8-fulltext', 'fetch 上下文 503', (f) => { f.ftFetchStatus = 503; }],
  ['A2-search-l2', 'L2 缺 entity 索引', (f) => { f.l2Missing = 'entity'; }],
  ['A3-data-bucket', 'h1 根清单不是 JSON', (f) => { f.manifestRootBody = '<html>oops'; }],
  ['A3-data-bucket', 'CDN 未刷新：version.json 落后 latest.json', (f) => { f.versionCommit = 'fff000fff000fff000fff000fff000fff000fff0'; }],
  ['A3-data-bucket', '锚点变成墓碑', (f) => { f.entryTombstone = true; }],
  ['A4-item-pages', '测试站条目页缺书名', (f) => { f.itemTitle = 'Loading…'; }],
  ['A4-item-pages', '正式站条目页缺书名（SSR 回退成空壳）', (f) => { f.prodItemTitle = 'Loading…'; }],
  ['A1-home', '正式站页面 bim 版本与 /api/version 不一致', (f) => { f.apiBimUi = '0.0.1'; }],
  ['A5-edge', '公开反馈泄露手机号', (f) => { f.feedbackItems = [{ id: 'fb_2_b', content: '电话 13912345678', createdAt: new Date().toISOString() }]; }],
  ['A5-edge', '/api/auth/me 未登录却 200', (f) => { f.authMeStatus = 200; }],
  ['A6-staging', '测试站 robots 被放开', (f) => { f.robots = 'User-agent: *\nAllow: /\n'; }],
  ['A7-tls', '证书只剩 5 天', (f) => { f.tlsDays = 5; }],
];

for (const [id, what, inject] of CASES) {
  // 个别检查项要连续更多次失败才开单（openAfterFor，A2-search-l1 是 3 次），其余 2 次
  const N = openAfterFor(id);
  test(`故障注入 ${id}：${what} → 第 ${N} 轮开单 → 恢复关单`, async () => {
    const t0 = Date.now();
    let state = emptyState();
    inject(fake.faults);

    let r;
    for (let i = 0; i < N - 1; i += 1) {
      r = await round(state, t0 + i * 15 * 60000);
      assert.equal(r.results.find((x) => x.id === id).status, 'fail', `${id} 注入后应失败`);
      assert.equal(fake.gh.issues.size, 0, `第 ${i + 1} 轮不开单`);
      state = r.state;
    }

    const tOpen = t0 + (N - 1) * 15 * 60000;
    r = await round(state, tOpen);
    state = r.state;
    const opened = [...fake.gh.issues.values()].filter((i) => i.body.includes(`monitor-check:${id}`));
    assert.equal(opened.length, 1, `第 ${N} 轮开且只开一张单`);
    assert.deepEqual(opened[0].labels, ['monitor-test']);
    assert.match(opened[0].title, new RegExp(id));
    assert.match(opened[0].body, /❌/);
    // 没被注入的项不许顺带开单（隔离性）
    assert.equal(fake.gh.issues.size, 1, `只该开 ${id} 一张，实际：${[...fake.gh.issues.values()].map((i) => i.title)}`);

    r = await round(state, tOpen + 15 * 60000);
    state = r.state;
    assert.equal(opened[0].comments.length, 0, '同样的失败 6 小时内不评论');

    fake.reset();
    r = await round(state, tOpen + 30 * 60000);
    assert.equal(opened[0].state, 'closed', '恢复后自动关');
    assert.equal(opened[0].state_reason, 'completed');
    assert.match(opened[0].comments.at(-1), /已恢复.*故障持续约 (\d+ 小时 )?\d+ 分钟/);
  });
}

test('A5 生产未配 OAuth（503 temporarily_unavailable）只记 warn，不开单', async () => {
  fake.faults.oauthStatus = 503;
  let s = emptyState();
  for (let i = 0; i < 3; i += 1) s = (await round(s, Date.now() + i * 900000)).state;
  assert.equal(fake.gh.issues.size, 0);
});

test('A8 开关被关：记 warn、不开单', async () => {
  fake.faults.ftEnabled = false;
  let s = emptyState();
  for (let i = 0; i < 3; i += 1) {
    const r = await round(s, Date.now() + i * 900000);
    s = r.state;
    assert.equal(r.results.find((x) => x.id === 'A8-fulltext').status, 'warn');
  }
  assert.equal(fake.gh.issues.size, 0);
});

test('A8 命中段数塌缩到基线 90% 以下 → 失败；塌缩值不进基线', async () => {
  let s = emptyState();
  const t0 = Date.now();
  for (let i = 0; i < 3; i += 1) s = (await round(s, t0 + i * 900000)).state;
  fake.faults.ftTotal = 100; // 基线 221
  const r = await round(s, t0 + 4 * 900000);
  const a8 = r.results.find((x) => x.id === 'A8-fulltext');
  assert.equal(a8.status, 'fail');
  assert.ok(a8.parts.some((p) => p.label === '命中段数 vs 基线' && p.status === 'fail'));
  assert.ok(!r.state.baselines['fulltextHits:學而時習之'].includes(100));
});

test('A2 命中数塌缩到基线 90% 以下 → 失败；塌缩值不进基线', async () => {
  let s = emptyState();
  const t0 = Date.now();
  for (let i = 0; i < 3; i += 1) s = (await round(s, t0 + i * 900000)).state;
  fake.faults.searchHits = 100; // 基线 500
  const r = await round(s, t0 + 4 * 900000);
  const a2 = r.results.find((x) => x.id === 'A2-search-l1');
  assert.equal(a2.status, 'fail');
  assert.ok(a2.parts.some((p) => p.label === '命中数 vs 基线' && p.status === 'fail'));
  assert.ok(!r.state.baselines['searchHits:pg:史記'].includes(100));
});

test('B1 错误数突增：> max(20, 均值×5) 报，缺 token 时 skip', async () => {
  const t0 = Date.now();
  let r = await round(emptyState(), t0, DATA_CHECKS);
  assert.equal(r.results.find((x) => x.id === 'B1-errors').status, 'skip', '生产 503 未配置 → skip');

  fake.faults.errorSummary = { count: 30, count24h: 53, top: [{ kind: 'fetch', message: 'x', count: 30 }] };
  r = await round(emptyState(), t0, DATA_CHECKS);
  // 前 23 小时均值 = 1，max(20, 5) = 20，30 > 20
  assert.equal(r.results.find((x) => x.id === 'B1-errors').status, 'fail');

  fake.faults.errorSummary = { count: 30, count24h: 30 + 23 * 10, top: [] };
  r = await round(emptyState(), t0, DATA_CHECKS);
  // 均值 10，阈值 50，30 不报
  assert.equal(r.results.find((x) => x.id === 'B1-errors').status, 'ok');
});

test('B4 搜索机自检：正常 ok；挂/不完整/内存低 fail；负载高与 busy 占比高只 warn；缺配置 skip', async () => {
  const t0 = Date.now();
  const st = async () => (await round(emptyState(), t0, DATA_CHECKS)).results.find((x) => x.id === 'B4-fulltext-origin');
  assert.equal((await st()).status, 'ok');
  fake.faults.ftHealthStatus = 502;
  assert.equal((await st()).status, 'fail');
  fake.reset();
  const base = () => ({ ok: true, index: { searchd: 'ok', passages_indexed: 10, passages_store: 10 }, host: { mem_available_mb: 2500, disk_free_mb: 22000, load_1m: 1 }, requests: { endpoints: {} } });
  fake.faults.ftHealth = { ...base(), ok: false, index: { searchd: 'ok', passages_indexed: 9, passages_store: 10 } };
  assert.equal((await st()).status, 'fail');
  fake.faults.ftHealth = { ...base(), host: { mem_available_mb: 100, disk_free_mb: 22000, load_1m: 1 } };
  assert.equal((await st()).status, 'fail');
  fake.faults.ftHealth = { ...base(), host: { mem_available_mb: 2500, disk_free_mb: 1000, load_1m: 1 } };
  assert.equal((await st()).status, 'fail');
  fake.faults.ftHealth = { ...base(), host: { mem_available_mb: 2500, disk_free_mb: 22000, load_1m: 9 } };
  assert.equal((await st()).status, 'warn');
  fake.faults.ftHealth = { ...base(), requests: { endpoints: { search: { count: 30, codes: { 200: 20, '503:busy': 10 }, p50_ms: 1, p95_ms: 2 } } } };
  assert.equal((await st()).status, 'warn');
  fake.reset();
  const cfg = { ...cfgFor(fake.base), fulltextOrigin: '', fulltextMonitorToken: '' };
  const ctx = buildContext({ cfg, now: t0, state: emptyState(), repoRoot: ROOT, tlsConnect: fake.tlsConnect });
  assert.equal((await runChecks(DATA_CHECKS, ctx)).find((x) => x.id === 'B4-fulltext-origin').status, 'skip');
});

test('B2 反馈刷屏：公开列表 1 小时内 > 20 条报', async () => {
  const now = Date.now();
  fake.faults.feedbackItems = Array.from({ length: 25 }, (_, i) => ({ id: `fb_${i}`, content: 'spam', createdAt: new Date(now - i * 60000).toISOString() }));
  const r = await round(emptyState(), now, DATA_CHECKS);
  assert.equal(r.results.find((x) => x.id === 'B2-feedback-rate').status, 'fail');
});

test('B3 数据新鲜度：最早未上线提交 > 36h 报，≤ 36h 不报', async () => {
  const now = Date.now();
  const at = (h) => ({ commit: { committer: { date: new Date(now - h * 3600000).toISOString() } } });
  fake.faults.compare = { ahead_by: 2, commits: [at(40), at(1)] };
  let r = await round(emptyState(), now, DATA_CHECKS);
  assert.equal(r.results.find((x) => x.id === 'B3-freshness').status, 'fail');
  fake.faults.compare = { ahead_by: 1, commits: [at(20)] };
  r = await round(emptyState(), now, DATA_CHECKS);
  assert.equal(r.results.find((x) => x.id === 'B3-freshness').status, 'ok');
});

// ── IM 推送（overview#287）：开单推一次、内容变化推一次、持续失败不重复推、恢复推一次 ──
test('推送：开单推一次、内容变化推一次、持续失败与 6 小时提醒不重复推、恢复推一次；推送失败不影响开单', async () => {
  const pushed = [];
  let hookStatus = 200;
  const hook = http.createServer((req, res) => {
    let b = '';
    req.on('data', (c) => { b += c; });
    req.on('end', () => { pushed.push(JSON.parse(b).text); res.writeHead(hookStatus); res.end('{}'); });
  });
  await new Promise((r) => hook.listen(0, '127.0.0.1', r));
  const env = { HEALTH_NOTIFY_WEBHOOK: `http://127.0.0.1:${hook.address().port}/hook/AbCdEf123456SECRETKEY` };
  const step = async (state, now) => {
    const r = await round(state, now);
    const pr = await pushAlerts({ notify: r.notify, runUrl: 'run-url', now, env });
    return { ...r, pr };
  };
  try {
    const t0 = Date.now();
    fake.faults.authMeStatus = 200; // A5 的一个子项失败
    let r = await step(emptyState(), t0);
    assert.equal(r.pr, null, '第 1 轮失败还没开单，不推');
    assert.equal(pushed.length, 0);

    r = await step(r.state, t0 + 5 * 60000);
    assert.equal(r.pr.status, 'sent', '第 2 轮开单，推一次');
    assert.equal(pushed.length, 1);
    assert.match(pushed[0], /🔴 A5-edge/);
    assert.match(pushed[0], /run-url/);

    r = await step(r.state, t0 + 10 * 60000);
    assert.equal(pushed.length, 1, '持续同样失败：不重复推');

    r = await step(r.state, t0 + 7 * 3600000);
    assert.equal(pushed.length, 1, '6 小时提醒只在 issue 里评论，不推');

    // 同一项换了失败的子项（签名变了）才算「内容变化」；数值抖动不算
    fake.faults.feedbackItems = [{ id: 'fb_2_b', content: '电话 13912345678', createdAt: new Date().toISOString() }];
    hookStatus = 500; // 推送坏了：失败不抛，issue 评论照常
    r = await step(r.state, t0 + 7 * 3600000 + 5 * 60000);
    assert.equal(pushed.length, 2, '失败内容有变化：推一次');
    assert.match(pushed[1], /有变化/);
    assert.equal(r.pr.status, 'failed');
    assert.ok(!r.pr.detail.includes('AbCdEf123456SECRETKEY'));

    hookStatus = 200;
    fake.reset();
    r = await step(r.state, t0 + 8 * 3600000);
    assert.equal(pushed.length, 3, '恢复：推一次');
    assert.match(pushed[2], /✅ A5-edge.*已恢复/);

    r = await step(r.state, t0 + 8 * 3600000 + 5 * 60000);
    assert.equal(pushed.length, 3, '恢复后全绿：不推');
  } finally {
    hook.close();
  }
});
