/**
 * 本地假服务器：一台 HTTP 服务同时扮演 www／data／api／staging／GitHub API，
 * 用 faults 对象注入故障。故障注入演示与单测都用它，不打线上、不刷正式 issue。
 */
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readRequiredUi } from '../lib/context.mjs';

// 假站点的「当前 UI 版本」跟着 main 的要求走，免得每次 bump book-index-ui 都得改测试
export const FAKE_UI = readRequiredUi(resolve(dirname(fileURLToPath(import.meta.url)), '../..')) || '0.9.7';

export const WORK = 'd59f20aowb9c';
export const ENTITY = 'hixhd2h9bk4b';
const COMMIT = 'abc123abc123';

export function defaultFaults() {
  return {
    homeStatus: 200, prodUi: FAKE_UI, stagingUi: FAKE_UI,
    searchStatus: 200, searchDelayMs: 0, searchHits: 500,
    ftEnabled: true, ftStatus: 200, ftErr: 'upstream', ftTotal: 221, ftTitle: '朱子語類', ftDelayMs: 0, ftNearStatus: 200, ftFetchStatus: 200,
    latestStatus: 200, versionCommit: COMMIT, entryTombstone: false, manifestRootBody: '{"root":"x"}',
    l2Missing: null,
    bookIndexStatus: 200, itemTitle: '史記', prodItemTitle: '史記', apiBimUi: null,
    feedbackItems: [{ id: 'fb_1_a', content: '好', pageUrl: 'https://www.kaiyuanguji.com/', createdAt: new Date().toISOString() }],
    authMeStatus: 401, oauthStatus: 400,
    stagingStatus: 200, robots: 'User-agent: *\nDisallow: /\n',
    tlsDays: 60,
    ftHealthStatus: 200, ftHealth: null,
    errorSummary: null, // null = 503（未配置）
    compare: { ahead_by: 0, commits: [] },
  };
}

function send(res, status, body, type = 'application/json') {
  res.writeHead(status, { 'content-type': type });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
}

export async function startFake() {
  const faults = defaultFaults();
  const gh = { issues: new Map(), nextId: 1, calls: [] };
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    const p = u.pathname;
    let body = '';
    for await (const c of req) body += c;
    const f = faults;
    const html = (v, extra = '') => `<html><head><meta name="bim-ui-version" content="${v}"/></head><body>${extra}</body></html>`;

    // 模拟网站 S1（overview#280）：条目页带白名单之外的参数 → 308 到干净地址
    const item = (ui, title) => {
      const ITEM_QUERY_WHITELIST = ['tab', 'juan', 'page', 'mode', 'collection', 'redirected_from', 'no_redirect'];
      const extra = [...u.searchParams.keys()].filter((k) => !ITEM_QUERY_WHITELIST.includes(k));
      if (extra.length) { res.writeHead(308, { location: p }); return res.end(); }
      return send(res, 200, html(ui, `<h1>${title}</h1>`), 'text/html');
    };

    // ── www
    if (p === '/www/api/version') return send(res, 200, { web: 'x', bimUi: f.apiBimUi ?? f.prodUi });
    if (p.startsWith('/www/item/')) return item(f.prodUi, f.prodItemTitle);
    if (p === '/stg/api/version') return send(res, 200, { web: 'x', bimUi: f.stagingUi });
    if (p === '/www/') return send(res, f.homeStatus, html(f.prodUi), 'text/html');
    if (p === '/www/book-index') return send(res, f.bookIndexStatus, html(f.prodUi), 'text/html');
    if (p === '/www/api/feedback') return send(res, 200, { success: true, items: f.feedbackItems });
    if (p === '/www/api/auth/me') return send(res, f.authMeStatus, { error: 'x' });
    if (p === '/www/oauth/authorize') {
      return send(res, f.oauthStatus, f.oauthStatus === 503 ? { error: 'temporarily_unavailable' } : { error: 'invalid_client' });
    }
    if (p === '/www/api/track-error') {
      if (!f.errorSummary) return send(res, 503, { success: false });
      if (req.headers.authorization !== 'Bearer tok') return send(res, 401, { success: false });
      return send(res, 200, { success: true, ...f.errorSummary });
    }
    // ── data
    if (p === '/data/latest.json') {
      return send(res, f.latestStatus, { commitId: COMMIT, fullCommitId: 'd'.repeat(40), productionCommitId: 'p'.repeat(40), textCommitId: 't'.repeat(40) });
    }
    // 照线上形态：version.json 写 40 位全哈希，latest.json 写 12 位短哈希
    if (p === '/data/current/version.json') return send(res, 200, { commitId: f.versionCommit === COMMIT ? `${COMMIT}${'0'.repeat(28)}` : f.versionCommit });
    if (p.startsWith('/data/current/entry/')) return send(res, 200, f.entryTombstone ? { _promoted_to: 'zzz' } : { id: 'x' });
    if (p === '/data/h1/manifest-root.json') return send(res, 200, f.manifestRootBody);
    if (p === `/data/v/${COMMIT}/search/meta.json`) {
      const indices = ['work', 'book', 'collection', 'entity'].filter((t) => t !== f.l2Missing).map((type) => ({ type, docCount: 100 }));
      return send(res, 200, { indices });
    }
    // ── 搜索：站点 /api/search（PG，Meili 形状）与 /api/fulltext（Manticore）
    if (p === '/www/api/search') {
      if (f.searchStatus !== 200) return send(res, f.searchStatus, { error: 'upstream' });
      if (f.searchDelayMs) await new Promise((r) => setTimeout(r, f.searchDelayMs));
      const idx = (uid) => ({ indexUid: uid, hits: f.searchHits ? [{ title: '史記' }] : [], estimatedTotalHits: f.searchHits });
      return send(res, 200, { results: ['works', 'books', 'entities', 'collections'].map(idx) });
    }
    if (p === '/www/api/fulltext') {
      const op = u.searchParams.get('op');
      if (op === 'status') return send(res, 200, f.ftEnabled ? { enabled: true } : { enabled: false, reason: '维护' });
      if (op === 'fetch') return send(res, f.ftFetchStatus, f.ftFetchStatus === 200 ? { passages: [] } : { error: 'upstream' });
      if (u.searchParams.get('mode') === 'near') return send(res, f.ftNearStatus, f.ftNearStatus === 200 ? { groups: [] } : { error: 'timeout' });
      if (f.ftDelayMs) await new Promise((r) => setTimeout(r, f.ftDelayMs));
      if (f.ftStatus !== 200) return send(res, f.ftStatus, { error: f.ftErr, message: 'x' });
      const g = { book_id: 'b1', hit_count: 1, hits: [{ id: 'guji:b1.default:001.1' }] };
      if (f.ftTitle) g.title = f.ftTitle;
      return send(res, 200, { total: { passages: f.ftTotal, books: 1 }, groups: [g] });
    }
    // ── 搜索机 /v1/health（FULLTEXT_ORIGIN 指向 ${base}/ft）
    if (p === '/ft/v1/health') {
      if (req.headers['x-ft-token'] !== 'mt') return send(res, 404, { error: 'nf' });
      if (f.ftHealthStatus !== 200) return send(res, f.ftHealthStatus, { error: 'x' });
      return send(res, 200, f.ftHealth || {
        ok: true, index: { searchd: 'ok', passages_indexed: 10, passages_store: 10 },
        host: { mem_available_mb: 2500, disk_free_mb: 22000, load_1m: 1 },
        requests: { endpoints: { search: { count: 40, codes: { 200: 40 }, p50_ms: 80, p95_ms: 300 } } } });
    }
    // ── staging
    if (p === '/stg/') return send(res, f.stagingStatus, html(f.stagingUi), 'text/html');
    if (p === '/stg/robots.txt') return send(res, 200, f.robots, 'text/plain');
    if (p.startsWith('/stg/item/')) return item(f.stagingUi, f.itemTitle);
    // ── GitHub API
    if (p.startsWith('/gh/repos/')) {
      gh.calls.push(`${req.method} ${p}`);
      if (p.includes('/compare/')) return send(res, 200, f.compare);
      if (p.endsWith('/labels') && req.method === 'POST') return send(res, 422, { message: 'exists' });
      if (p.endsWith('/issues') && req.method === 'GET') {
        return send(res, 200, [...gh.issues.values()].filter((i) => i.state === 'open'));
      }
      if (p.endsWith('/issues') && req.method === 'POST') {
        const b = JSON.parse(body);
        const it = { number: gh.nextId++, state: 'open', comments: [], ...b };
        gh.issues.set(it.number, it);
        return send(res, 201, it);
      }
      const cm = /\/issues\/(\d+)\/comments$/.exec(p);
      if (cm) { gh.issues.get(Number(cm[1])).comments.push(JSON.parse(body).body); return send(res, 201, {}); }
      const im = /\/issues\/(\d+)$/.exec(p);
      if (im && req.method === 'PATCH') { Object.assign(gh.issues.get(Number(im[1])), JSON.parse(body)); return send(res, 200, {}); }
    }
    return send(res, 404, { error: 'not found', p });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  const tlsConnect = (opts, cb) => {
    const s = new EventEmitter();
    s.getPeerCertificate = () => ({ valid_to: new Date(Date.now() + faults.tlsDays * 86400000 + 3600000).toUTCString() });
    s.end = () => {};
    s.destroy = () => {};
    s.authorized = true;
    setImmediate(cb);
    return s;
  };

  return {
    base, faults, gh, tlsConnect,
    reset() { Object.assign(faults, defaultFaults()); },
    close: () => new Promise((r) => server.close(r)),
  };
}
