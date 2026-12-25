#!/usr/bin/env node
/**
 * TMDB 片库快照抓取脚本
 * 由 GitHub Actions 在境外机器上运行，把 TMDB 数据固化成 JSON，
 * 前端再通过 jsDelivr 拉取这份 JSON —— 全程不直连 TMDB。
 *
 * 每部片额外请求 /videos，取官方 YouTube 预告片 ID 存进 yt 字段。
 * 预告片标注多为英文（en-US），中文（zh-CN）仅作兜底，否则会大量漏检。
 */

const fs = require('fs');
const path = require('path');

const KEY = (process.env.TMDB_KEY || '').trim();
const LANG = (process.env.TMDB_LANG || 'zh-CN').trim();
const OUT_DIR = path.join(__dirname, '..', 'data');
const OUT_FILE = path.join(OUT_DIR, 'tmdb-snapshot.json');

if (!KEY) {
  console.error('[x] 缺少 TMDB_KEY 环境变量。请在仓库 Settings -> Secrets 里添加 TMDB_KEY。');
  process.exit(1);
}

const GENRE = {
  28: '动作', 12: '冒险', 16: '动画', 35: '喜剧', 80: '犯罪', 99: '纪录',
  18: '剧情', 10751: '家庭', 14: '奇幻', 36: '历史', 27: '恐怖', 10402: '音乐',
  9648: '悬疑', 10749: '爱情', 878: '科幻', 10770: '电视电影', 53: '惊悚',
  10752: '战争', 37: '西部', 10759: '动作', 10765: '奇幻', 10768: '战争'
};

const LANG_REGION = {
  en: '美国', zh: '中国大陆', ja: '日本', ko: '韩国', fr: '法国',
  es: '西班牙', it: '意大利', de: '德国', hi: '印度', th: '泰国',
  ru: '俄罗斯', cn: '中国大陆', tw: '中国台湾', hk: '中国香港',
  da: '丹麦', sv: '瑞典', no: '挪威', pt: '葡萄牙', tr: '土耳其'
};

const POSTER = {
  剧情: 'https://media.doubao.com/space/api/box/stream/download/all_by_mount_point/BZ87bXJ1gojhoGxZypQcvZ4SnZe',
  爱情: 'https://media.doubao.com/space/api/box/stream/download/all_by_mount_point/SRZYb13yEoJosWxACTDcy9O6nyh',
  犯罪: 'https://media.doubao.com/space/api/box/stream/download/all_by_mount_point/BJDwbYFI8oxK7zxtJyScIpgVns1',
  悬疑: 'https://media.doubao.com/space/api/box/stream/download/all_by_mount_point/D1CpbVKcqoNqsZxwlFHcnMrln4b',
  喜剧: 'https://media.doubao.com/space/api/box/stream/download/all_by_mount_point/IcYPbraVJo6arLx9kmRcgxbXnWc',
  动作: 'https://media.doubao.com/space/api/box/stream/download/all_by_mount_point/PrUBbUatNoD81DxcP6mcrPFEnmc',
  科幻: 'https://media.doubao.com/space/api/box/stream/download/all_by_mount_point/GWEQbhmW8opU5exuFlicQtgDnqc',
  动画: 'https://media.doubao.com/space/api/box/stream/download/all_by_mount_point/HGIFbCxIso9xjfxsposc9UYRnfe',
  战争: 'https://media.doubao.com/space/api/box/stream/download/all_by_mount_point/RfcSb1TENo5AV3x6dovcYclznAf',
  奇幻: 'https://media.doubao.com/space/api/box/stream/download/all_by_mount_point/R7DxbhLovo4NEwxdk0uczIoMntv'
};
const POSTER_DEFAULT = POSTER['剧情'];

async function api(pathname, params) {
  const u = new URL('https://api.themoviedb.org/3' + pathname);
  u.searchParams.set('api_key', KEY);
  u.searchParams.set('language', LANG);
  Object.entries(params || {}).forEach(([k, v]) => u.searchParams.set(k, v));
  const r = await fetch(u, { headers: { accept: 'application/json' } });
  if (!r.ok) {
    const body = await r.text().catch(() => '');
    throw new Error(pathname + ' -> HTTP ' + r.status + ' ' + body.slice(0, 120));
  }
  return r.json();
}

function pickTrailer(list) {
  const vids = (list || []).filter(v => v && v.key && String(v.site || '').toLowerCase().indexOf('youtube') >= 0);
  if (!vids.length) return '';
  const score = v => {
    let s = 0;
    if (v.type === 'Trailer') s += 100;
    else if (v.type === 'Teaser') s += 60;
    else s += 20;
    if (v.official) s += 30;
    if (v.iso_639_1 === 'zh') s += 25;
    else if (v.iso_639_1 === 'en') s += 10;
    return s;
  };
  vids.sort((a, b) => score(b) - score(a));
  return vids[0].key;
}

async function fetchTrailer(f, stats) {
  const kind = f.kind === '剧集' ? '/tv/' : '/movie/';
  const langs = ['en-US', 'zh-CN'];
  let lastErr = null;
  for (let li = 0; li < langs.length; li++) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const d = await api(kind + f.tmdbId + '/videos', { language: langs[li] });
        const hit = pickTrailer(d.results);
        if (hit) { stats.ok++; return hit; }
        lastErr = null;
        break;
      } catch (e) {
        lastErr = e;
        if (attempt === 0) await new Promise(r => setTimeout(r, 300));
      }
    }
    if (lastErr) continue;
  }
  if (lastErr) {
    stats.fail++;
    if (stats.errors.length < 6) stats.errors.push(String((lastErr && lastErr.message) || lastErr).slice(0, 90));
  } else {
    stats.empty++;
  }
  return '';
}

function mapItem(m, i, isTv) {
  const raw = isTv ? (m.name || m.original_name || '未命名') : (m.title || m.original_title || '未命名');
  const orig = isTv ? (m.original_name || '') : (m.original_title || '');
  const date = isTv ? (m.first_air_date || '') : (m.release_date || '');
  const year = date ? Number(date.slice(0, 4)) : new Date().getFullYear();
  const genres = (m.genre_ids || []).map(id => GENRE[id]).filter(Boolean);
  if (!genres.length) genres.push('剧情');
  const lang = m.original_language || 'en';
  const popularity = Number(m.popularity || 0);
  const vote = Number(m.vote_average || 0);

  return {
    id: 'snap_' + (isTv ? 'tv' : 'mv') + '_' + m.id,
    tmdbId: m.id,
    title: raw,
    en: orig,
    year: year,
    rating: Number(vote.toFixed(1)),
    duration: isTv ? '剧集' : '待补',
    kind: isTv ? '剧集' : '电影',
    episodes: 0,
    genres: genres.slice(0, 3),
    region: LANG_REGION[lang] || '海外',
    director: '—',
    cast: [],
    tags: ['TMDB'],
    badge: '',
    desc: m.overview || '（TMDB 暂无中文简介）',
    poster: m.poster_path
      ? 'https://image.tmdb.org/t/p/w500' + m.poster_path
      : (POSTER[genres[0]] || POSTER_DEFAULT),
    videoSrc: '',
    yt: '',
    bili: '',
    vip: popularity > 120,
    status: 'published',
    heat: Math.max(100, Math.round(popularity * 10)),
    createdAt: 0
  };
}

(async () => {
  const MAX_FILMS = 130;
  const groups = [
    { path: '/trending/movie/week', tv: false, label: '本周热门电影' },
    { path: '/movie/popular', tv: false, label: '热门电影 第 1 页', params: { page: '1' } },
    { path: '/movie/popular', tv: false, label: '热门电影 第 2 页', params: { page: '2' } },
    { path: '/movie/now_playing', tv: false, label: '正在上映' },
    { path: '/movie/top_rated', tv: false, label: '高分电影', params: { page: '1' } },
    { path: '/trending/tv/week', tv: true, label: '本周热门剧集' },
    { path: '/tv/popular', tv: true, label: '热门剧集 第 1 页', params: { page: '1' } },
    { path: '/tv/popular', tv: true, label: '热门剧集 第 2 页', params: { page: '2' } },
    { path: '/tv/on_the_air', tv: true, label: '在播剧集' },
    { path: '/tv/top_rated', tv: true, label: '高分剧集', params: { page: '1' } }
  ];

  const seen = new Set();
  const films = [];

  for (const g of groups) {
    try {
      const data = await api(g.path, g.params);
      const results = data.results || [];
      let n = 0;
      results.slice(0, 20).forEach(m => {
        if (!m || !m.id || seen.has(m.id)) return;
        seen.add(m.id);
        films.push(mapItem(m, films.length, g.tv));
        n++;
      });
      console.log('[ok] ' + g.label + ': +' + n);
    } catch (e) {
      console.warn('[warn] ' + g.label + ' 失败: ' + e.message);
    }
  }

  if (!films.length) {
    console.error('[x] 一条数据都没拿到，检查 Key 是否有效');
    process.exit(1);
  }

  if (films.length > MAX_FILMS) films.length = MAX_FILMS;
  console.log('[ok] 片库共 ' + films.length + ' 部（上限 ' + MAX_FILMS + '）');

  const stats = { ok: 0, empty: 0, fail: 0, errors: [] };
  let cursor = 0;
  async function worker() {
    while (cursor < films.length) {
      const f = films[cursor++];
      const key = await fetchTrailer(f, stats);
      if (key) f.yt = key;
      await new Promise(r => setTimeout(r, 60));
    }
  }
  await Promise.all([worker(), worker()]);
  console.log('[ok] 预告片 ok=' + stats.ok + ' empty=' + stats.empty + ' fail=' + stats.fail);
  if (stats.errors.length) console.log('[warn] 样例错误: ' + stats.errors.join(' | '));

  const now = Date.now();
  films.forEach((f, i) => { f.createdAt = now - i * 60000; });

  const payload = {
    exportedAt: new Date().toISOString(),
    source: 'tmdb',
    lang: LANG,
    count: films.length,
    trailers: stats.ok,
    trailerStats: stats,
    films: films
  };

  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(OUT_FILE, JSON.stringify(payload, null, 1), 'utf8');
  console.log('[done] 共 ' + films.length + ' 部 -> ' + path.relative(process.cwd(), OUT_FILE));
})().catch(e => {
  console.error('[x] ' + e.message);
  process.exit(1);
});
