// 📡 주간 색인 점검 (2026-12-12 신설, 매주 월 10:00, LLM 0회)
//
// 왜: 11/25~12/11 자동 발행 38편(한국 28 · 호주 10)이 URL 검사에서 전부 '발견됨/모르는 URL'이었고
//     크롤된 글이 한 편도 없었다. 그래서 자동 발행을 멈추고(config autopilot·auAutopilot enabled:false,
//     launchd bootout+disable) 색인이 풀리는지만 매주 본다.
//
// 하는 일(읽기 전용 — 발행·커밋·config 변경 없음):
//   1) 11/25 이후 자동 발행 글 전부 + 기존 상위 글(구글 90일 노출순, 사이트별 최대 20편) URL 검사
//   2) 최근 7일 구글 노출·클릭(GSC 지연 3일 감안: 3~9일 전)
//   3) 텔레그램 요약 — 한국·호주는 메시지를 나눈다(🇦🇺 따로)
//   4) 다시 켤 조건 판정 → 충족 시 '알림만'. 🔴 자동으로 다시 켜지 않는다.
//
// 다시 켤 조건(사용자 지시 2026-12-12):
//   ① 2주 연속(최근 2회 점검 모두) 자동 발행 글 색인 수 ≥ 3편 (한국+호주 합계)
//   ② 최근 7일 구글 노출(한국+호주 합계) > 100회
//
// 실행: node index-watch.mjs [--dry-run]   (--dry-run = 전송·이력 저장 없이 출력만)
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadEnv, AUTO_DIR } from './lib/env.mjs';
import { sendMessage } from './lib/telegram.mjs';
import * as gsc from './lib/gsc.mjs';
import { fetchSitemapUrls, resolveUrl } from './lib/sitemap.mjs';

loadEnv();
const DRY = process.argv.includes('--dry-run');
const SINCE = '2026-11-25';
const HIST = path.join(AUTO_DIR, 'state/index-watch.json');
const RULE = { minIndexed: 3, weeks: 2, minImpr: 100 };
const SITES = [
  { id: 'KR', flag: '🇰🇷', url: 'https://allexishere.com/', state: 'state/autopilot.json' },
  { id: 'AU', flag: '🇦🇺', url: 'https://au.allexishere.com/', state: 'state/au/autopilot.json' },
];

const short = (u) => decodeURIComponent(u).replace(/^https:\/\/[^/]+/, '').replace(/^\/entry\//, '').slice(0, 38);
const isIndexed = (r) => r.verdict === 'PASS' || /색인이 생성되었습니다|Submitted and indexed|Indexed/i.test(r.coverageState || '');
const label = (r) => {
  const s = r.coverageState || r.error || '';
  if (isIndexed(r)) return '색인됨';
  if (/크롤링됨|Crawled/i.test(s)) return '크롤 후 거절';
  if (/발견됨|Discovered/i.test(s)) return '발견·미크롤';
  if (/알려지지 않은|unknown/i.test(s)) return '구글이 모름';
  if (r.verdict === 'ERROR') return '검사 오류';
  return '기타';
};
const tally = (rows) => rows.reduce((m, r) => ((m[label(r)] = (m[label(r)] || 0) + 1), m), {});
const fmtTally = (t) => Object.entries(t).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(' · ') || '—';

// url 이 비어 있는 run(11/26 초기 4건)이 있다 — 슬러그를 사이트맵에서 찾아 채운다(URL 추측 금지, SKILL §8).
async function autoUrls(site) {
  let runs = [];
  try { runs = (JSON.parse(fs.readFileSync(path.join(AUTO_DIR, site.state), 'utf8')).runs || []).filter((r) => r.result === 'published' && (r.day || '') >= SINCE); } catch { return { urls: [], missing: [] }; }
  const missing = [];
  let byKey = null;
  const urls = [];
  for (const r of runs) {
    if (r.url) { urls.push(r.url); continue; }
    if (!byKey) byKey = (await fetchSitemapUrls(site.url.replace(/\/$/, ''), { maxAgeMs: 0 })).byKey;
    const u = r.slug && resolveUrl(byKey, '/entry/' + r.slug);
    if (u) urls.push(u); else missing.push(r.slug || r.keyword);
  }
  return { urls: [...new Set(urls)], missing };
}

async function topExisting(site, exclude) {
  const rows = await gsc.searchAnalytics(site.url, { startDate: gsc.kstDaysAgo(93), endDate: gsc.kstDaysAgo(3), dimensions: ['page'], rowLimit: 500 });
  const ex = new Set(exclude.map((u) => decodeURIComponent(u)));
  return rows
    .filter((r) => /\/entry\//.test(r.keys[0]) && !ex.has(decodeURIComponent(r.keys[0])))
    .sort((a, b) => b.impressions - a.impressions)
    .slice(0, 20)
    .map((r) => r.keys[0]);
}

// end 를 받으면 그날까지의 7일(결산이 성과 구간과 맞춘다). 기본은 GSC 지연 3일을 감안한 3~9일 전.
const minusDays = (d, n) => new Date(new Date(d) - n * 86400000).toISOString().slice(0, 10);
async function week(site, end = gsc.kstDaysAgo(3)) {
  const [r, p] = await Promise.all([
    gsc.totals(site.url, minusDays(end, 6), end),
    gsc.totals(site.url, minusDays(end, 13), minusDays(end, 7)),
  ]);
  return { impressions: r.impressions, clicks: r.clicks, prevImpressions: p.impressions, prevClicks: p.clicks };
}

// silent: 이력은 쌓되 텔레그램은 보내지 않는다(주간 결산용).
export async function runIndexWatch({ dry = false, silent = false, end } = {}) {
  const day = gsc.kstDaysAgo(0);
  const out = { day, sites: {} };
  for (const s of SITES) {
    const { urls: auto, missing } = await autoUrls(s);
    const top = await topExisting(s, auto);
    const autoRes = auto.length ? await gsc.inspectMany(s.url, auto, { concurrency: 6 }) : [];
    const topRes = top.length ? await gsc.inspectMany(s.url, top, { concurrency: 6 }) : [];
    out.sites[s.id] = {
      autoTotal: auto.length,
      autoIndexed: autoRes.filter(isIndexed).length,
      autoTally: tally(autoRes),
      autoIndexedUrls: autoRes.filter(isIndexed).map((r) => r.url),
      autoCrawled: autoRes.filter((r) => r.lastCrawlTime).length,
      topTotal: top.length,
      topIndexed: topRes.filter(isIndexed).length,
      topTally: tally(topRes),
      topDropped: topRes.filter((r) => !isIndexed(r)).map((r) => `${short(r.url)} (${label(r)})`),
      week: await week(s, end),
      missing,
      errors: [...autoRes, ...topRes].filter((r) => r.verdict === 'ERROR').length,
    };
  }

  // 이력·조건 판정
  let hist = [];
  try { hist = JSON.parse(fs.readFileSync(HIST, 'utf8')); } catch {}
  hist = hist.filter((h) => h.day !== day);
  const thisWeek = {
    day,
    autoIndexed: SITES.reduce((n, s) => n + out.sites[s.id].autoIndexed, 0),
    autoTotal: SITES.reduce((n, s) => n + out.sites[s.id].autoTotal, 0),
    impressions: SITES.reduce((n, s) => n + out.sites[s.id].week.impressions, 0),
    clicks: SITES.reduce((n, s) => n + out.sites[s.id].week.clicks, 0),
  };
  const recent = [...hist, thisWeek].slice(-RULE.weeks);
  const condIdx = recent.length >= RULE.weeks && recent.every((h) => h.autoIndexed >= RULE.minIndexed);
  const condImpr = thisWeek.impressions > RULE.minImpr;
  thisWeek.condMet = condIdx && condImpr;
  const prev = hist[hist.length - 1];

  const kr = out.sites.KR, au = out.sites.AU;
  const condLines = [
    `${condIdx ? '✅' : '⬜'} 2주 연속 자동 발행 글 색인 ≥${RULE.minIndexed}편: ${recent.map((h) => `${h.day.slice(5)} ${h.autoIndexed}편`).join(' → ')}${recent.length < RULE.weeks ? ' (이력 1주뿐)' : ''}`,
    `${condImpr ? '✅' : '⬜'} 주간 구글 노출 >${RULE.minImpr}회: ${thisWeek.impressions}회`,
  ];
  const krMsg = [
    `📡 주간 색인 점검 (${day}) — 자동 발행 중지 중`,
    '',
    `🇰🇷 자동 발행 글(11/25~): 색인 ${kr.autoIndexed}/${kr.autoTotal}편${prev ? ` (지난주 합계 ${prev.autoIndexed})` : ''} · 크롤된 글 ${kr.autoCrawled}`,
    `   ${fmtTally(kr.autoTally)}`,
    kr.autoIndexedUrls.length ? `   새로 색인: ${kr.autoIndexedUrls.slice(0, 5).map(short).join(', ')}` : null,
    `🇰🇷 기존 상위 ${kr.topTotal}편: 색인 ${kr.topIndexed}/${kr.topTotal}`,
    kr.topDropped.length ? `   ⚠️ 미색인: ${kr.topDropped.slice(0, 5).join(', ')}` : null,
    `🇰🇷 최근 7일(GSC 3~9일 전): 노출 ${kr.week.impressions} · 클릭 ${kr.week.clicks}`,
    '',
    '🔁 다시 켤 조건 (한국+호주 합계)',
    ...condLines,
    thisWeek.condMet
      ? '\n🟢 조건 충족 — 다시 켤지 판단해 주세요. 자동으로 켜지 않습니다(config enabled + launchctl enable/bootstrap).'
      : '→ 아직 미충족. 자동 발행은 꺼진 채로 둡니다.',
    kr.missing.length + au.missing.length ? `⚠️ 사이트맵에서 못 찾은 자동 발행 글 ${kr.missing.length + au.missing.length}편: ${[...kr.missing, ...au.missing].slice(0, 3).join(', ')}` : null,
    kr.errors + au.errors ? `\n⚠️ URL 검사 오류 ${kr.errors + au.errors}건 — 이번 점검은 일부만 반영됐습니다.` : null,
    '네이버는 API가 없어 확인하지 못했습니다(서치어드바이저 직접 확인).',
  ].filter((x) => x !== null).join('\n');
  const auMsg = [
    `🇦🇺 주간 색인 점검 (${day}) — 신규 발행 중지 중(사이트는 그대로)`,
    `자동 발행 글(11/25~): 색인 ${au.autoIndexed}/${au.autoTotal}편 · 크롤된 글 ${au.autoCrawled}`,
    `   ${fmtTally(au.autoTally)}`,
    `기존 상위 ${au.topTotal}편: 색인 ${au.topIndexed}/${au.topTotal}`,
    `최근 7일: 노출 ${au.week.impressions} · 클릭 ${au.week.clicks}`,
    `다시 켤 조건(한국+호주 합계): ${thisWeek.condMet ? '🟢 충족 — 한국 메시지 참고' : '미충족'}`,
  ].join('\n');

  const result = { ok: true, message: krMsg + '\n\n' + auMsg, sites: out.sites, thisWeek, prev, condLines };
  if (dry) return result;
  hist.push(thisWeek);
  fs.writeFileSync(HIST, JSON.stringify(hist.slice(-52), null, 2));
  if (!silent) {
    await sendMessage(process.env.TELEGRAM_CHAT_ID, krMsg);
    await sendMessage(process.env.TELEGRAM_CHAT_ID, auMsg);
  }
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runIndexWatch({ dry: DRY })
    .then((r) => { console.log(r.message); if (DRY) console.log('\n[dry-run] 전송·저장 안 함'); })
    .catch(async (e) => {
      console.error(e);
      if (!DRY) { try { await sendMessage(process.env.TELEGRAM_CHAT_ID, `❌ 주간 색인 점검 실패: ${String(e.message).slice(0, 200)}`); } catch {} }
      process.exit(1);
    });
}
