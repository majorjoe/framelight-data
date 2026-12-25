#!/usr/bin/env node
/**
 * 全库搜索索引：让站点「随便搜一部片都能搜到」，不依赖任何中转或代理。
 * 在 GitHub Actions（境外）上用 TMDB discover 按年份扫库，压成一份极轻的索引，
 * 前端从 jsDelivr 拉取后在本地做模糊匹配。
 *
 * 运行：TMDB_KEY=你的key node scripts/build-index.js
 * 输出：data/search-index.json
 * 结构：{ v, exportedAt, lang, count, items: [[title, original, year, id, kind, rating, posterPath], ...] }
 *   kind: m 电影 / t 剧集；posterPath 为 TMDB 相对路径，前端拼 https://image.tmdb.org/t/p/w342
 */
const fs = require('fs');
const path = require('path');

const KEY = (process.env.TMDB_KEY || '').trim();
const LANG = (process.env.TMDB_LANG || 'zh-CN').trim();
const OUT_DIR = path.join(__dirname, '..', 'data');
const OUT_FILE = path.join(OUT_DIR, 'search-index.json');
const YEAR_FROM = Number(process.env.INDEX_YEAR_FROM || 1900);
const YEAR_TO = new Date().getUTCFullYear();
const PAGES_POP = Number(process.env.INDEX_PAGES_POP || 3);
const PAGES_RATE = Number(process.env.INDEX_PAGES_RATE || 3);
const CONC = 4;

if (!KEY) { console.error('[x] 缺少 TMDB_KEY 环境变量'); process.exit(1); }

const seen = new Set();
const items = [];
let reqs = 0;
let fails = 0;

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

async function api(p, params, retry) {
  const u = new URL('https://api.themoviedb.org/3' + p);
  u.searchParams.set('api_key', KEY);
  u.searchParams.set('language', LANG);
  Object.keys(params || {}).forEach(k => u.searchParams.set(k, String(params[k])));
  reqs++;
  let r;
  try {
    r = await fetch(u);
  } catch (e) {
    if ((retry || 0) < 2) { await sleep(600); return api(p, params, (retry || 0) + 1); }
    throw e;
  }
  if (r.status === 429 && (retry || 0) < 3) {
    await sleep(1500 * ((retry || 0) + 1));
    return api(p, params, (retry || 0) + 1);
  }
  if (!r.ok) throw new Error(p + ' -> HTTP ' + r.status);
  return r.json();
}

function toRow(m, kind) {
  if (!m || !m.id) return null;
  const tv = kind === 't';
  const title = tv ? (m.name || m.original_name) : (m.title || m.original_title);
  if (!title) return null;
  const k = kind + m.id;
  if (seen.has(k)) return null;
  seen.add(k);
  const orig = tv ? (m.original_name || '') : (m.original_title || '');
  const date = tv ? (m.first_air_date || '') : (m.release_date || '');
  return [
    title,
    orig && orig !== title ? orig : '',
    date ? Number(date.slice(0, 4)) : 0,
    m.id,
    kind,
    Number(Number(m.vote_average || 0).toFixed(1)),
    m.poster_path || ''
  ];
}

async function grab(p, params, kind) {
  try {
    const d = await api(p, params);
    (d.results || []).forEach(m => {
      const row = toRow(m, kind);
      if (row) items.push(row);
    });
  } catch (e) {
    fails++;
    if (fails <= 8) console.warn('[warn] ' + p + ' -> ' + e.message);
  }
}

async function scanYear(y) {
  const tasks = [];
  for (let i = 1; i <= PAGES_POP; i++) {
    tasks.push(['/discover/movie', { sort_by: 'popularity.desc', primary_release_year: y, 'vote_count.gte': 20, include_adult: 'false', page: i }, 'm']);
  }
  for (let i = 1; i <= PAGES_RATE; i++) {
    tasks.push(['/discover/movie', { sort_by: 'vote_average.desc', primary_release_year: y, 'vote_count.gte': 200, include_adult: 'false', page: i }, 'm']);
  }
  for (let i = 1; i <= Math.max(2, PAGES_POP - 1); i++) {
    tasks.push(['/discover/tv', { sort_by: 'popularity.desc', first_air_date_year: y, 'vote_count.gte': 20, include_adult: 'false', page: i }, 't']);
  }
  for (let i = 1; i <= Math.max(2, PAGES_RATE - 1); i++) {
    tasks.push(['/discover/tv', { sort_by: 'vote_average.desc', first_air_date_year: y, 'vote_count.gte': 200, include_adult: 'false', page: i }, 't']);
  }
  let c = 0;
  async function worker() {
    while (c < tasks.length) {
      const t = tasks[c++];
      await grab(t[0], t[1], t[2]);
    }
  }
  const n = Math.min(CONC, tasks.length);
  const pool = [];
  for (let i = 0; i < n; i++) pool.push(worker());
  await Promise.all(pool);
  await sleep(60);
}

async function scanChinese() {
  // 华语片单独扫一遍：年份循环按 popularity 排序，国产片通常挤不进前几页
  const tasks = [];
  for (let i = 1; i <= 40; i++) {
    tasks.push(['/discover/movie', { with_original_language: 'zh', sort_by: 'popularity.desc', 'vote_count.gte': 5, include_adult: 'false', page: i }, 'm']);
    tasks.push(['/discover/tv', { with_original_language: 'zh', sort_by: 'popularity.desc', 'vote_count.gte': 5, include_adult: 'false', page: i }, 't']);
  }
  for (let i = 1; i <= 20; i++) {
    tasks.push(['/discover/movie', { with_original_language: 'zh', sort_by: 'vote_average.desc', 'vote_count.gte': 50, include_adult: 'false', page: i }, 'm']);
    tasks.push(['/discover/tv', { with_original_language: 'zh', sort_by: 'vote_average.desc', 'vote_count.gte': 50, include_adult: 'false', page: i }, 't']);
  }
  let c = 0;
  async function worker() {
    while (c < tasks.length) {
      const t = tasks[c++];
      await grab(t[0], t[1], t[2]);
    }
  }
  const n = Math.min(CONC, tasks.length);
  const pool = [];
  for (let i = 0; i < n; i++) pool.push(worker());
  await Promise.all(pool);
  console.log('[.] 华语片补充完成，累计 ' + items.length + ' 条');
}

(async () => {
  const t0 = Date.now();
  console.log('[i] 扫描年份 ' + YEAR_FROM + ' - ' + YEAR_TO);
  for (let y = YEAR_TO; y >= YEAR_FROM; y--) {
    await scanYear(y);
    if ((YEAR_TO - y) % 20 === 0) console.log('[.] ' + y + ' 累计 ' + items.length + ' 条（请求 ' + reqs + '）');
  }
  await scanChinese();
  if (items.length < 1000) {
    console.error('[x] 只抓到 ' + items.length + ' 条，异常，放弃写入');
    process.exit(1);
  }
  items.sort((a, b) => (b[2] - a[2]) || (b[5] - a[5]));
  const payload = { v: 1, exportedAt: new Date().toISOString(), lang: LANG, count: items.length, items: items };
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(OUT_FILE, JSON.stringify(payload), 'utf8');
  const mb = (fs.statSync(OUT_FILE).size / 1048576).toFixed(2);
  console.log('[done] ' + items.length + ' 条 / ' + mb + ' MB / 请求 ' + reqs + ' / 失败 ' + fails + ' / 耗时 ' + ((Date.now() - t0) / 1000).toFixed(0) + 's');
})().catch(e => { console.error('[x] ' + e.message); process.exit(1); });
