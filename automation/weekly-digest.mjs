#!/usr/bin/env node
// 📅 주간 결산 (2026-12-23 신설, 매주 토 15:00, LLM 0회)
//
// 왜: 사용자 지시 — "매일 텔레그램 알림을 보내지 말고, 매주 토요일 오후에 일주일 결과를 결산해서 보내줘."
//     매일 성과 리포트(analyst)·월 SEO 감시·월 색인 점검·목 품질 검토의 launchd 를 끄고,
//     네 점검을 여기서 차례로 돌려 요약만 보낸다. 한국·호주는 메시지를 나눈다(🇦🇺 따로).
//
// 읽기 전용 — 발행·커밋·config 변경 없음. 자동 발행 재개 조건도 '알림만' 한다(켜는 건 사람).
// 한 점검이 실패해도 나머지는 보낸다. 실패한 항목은 결산에 '확인 못 함'으로 적는다.
//
// 실행: node weekly-digest.mjs [--dry-run]   (--dry-run = 전송·이력 저장 없이 출력만)
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadEnv, AUTO_DIR } from './lib/env.mjs';
import { sendMessage } from './lib/telegram.mjs';
import * as gsc from './lib/gsc.mjs';
import { runAnalyst } from './analyst.mjs';
import { runSeoWatch } from './seo-watch.mjs';
import { runQualityReview } from './quality-review.mjs';
import { runIndexWatch } from './index-watch.mjs';

loadEnv();
const DRY = process.argv.includes('--dry-run');
const ALARM_LOG = path.join(AUTO_DIR, 'logs', 'ALARM.log');
const NAVER = 'https://searchadvisor.naver.com/console/site/diagnosis';

const n = (x) => Number(x || 0).toLocaleString('ko-KR');
const diff = (cur, prev) => {
  if (prev === null || prev === undefined) return '';
  const d = cur - prev;
  return d === 0 ? ' (변화 없음)' : ` (${d > 0 ? '+' : ''}${n(d)})`;
};
const cut = (s, len) => (s.length > len ? s.slice(0, len) + '…' : s);

// 최근 7일 봇 장애 횟수(워치독이 남긴 기록).
export function countAlarms(text, now = Date.now()) {
  return text.split('\n').filter((l) => {
    const t = Date.parse((l.match(/^\[(.+?)\]/) || [])[1] || '');
    return t && now - t < 7 * 86400000;
  }).length;
}

// 결과 → 메시지. 점검이 실패한 자리는 { error } 가 온다.
export function buildDigest({ today, perf, index, seo, quality, alarms }) {
  const failed = [['성과', perf], ['색인 점검', index], ['SEO 점검', seo], ['품질 점검', quality]].filter(([, r]) => r.error);
  const hasPerf = !perf.error && !perf.empty;
  const K = [`📅 주간 결산 ${today.slice(5).replace('-', '/')}`, '자동 발행은 꺼져 있습니다.'];

  K.push('', '📈 구글 검색 성과');
  if (hasPerf) {
    K.push(`  기간 ${perf.start.slice(5)}~${perf.end.slice(5)} · 괄호는 그 전 7일 대비`);
    K.push(`  노출 ${n(perf.totals.impressions)}회${diff(perf.totals.impressions, perf.prevTotals.impressions)}`);
    K.push(`  클릭 ${n(perf.totals.clicks)}회${diff(perf.totals.clicks, perf.prevTotals.clicks)}`);
    if (perf.posts.length) {
      K.push(`  검색에 나온 글 ${n(perf.posts.length)}편, 많이 나온 순:`);
      for (const p of perf.posts.slice(0, 3)) K.push(`   • ${cut(p.title, 26)} — 노출 ${n(p.impressions)} · 클릭 ${n(p.clicks)}`);
    }
    if (perf.risers.length) K.push(`  📈 클릭 는 글: ${perf.risers.map((r) => `${cut(r.title, 18)} ${r.prevClicks}→${r.clicks}`).join(', ')}`);
    if (perf.fallers.length) K.push(`  🔻 클릭 준 글: ${perf.fallers.map((r) => `${cut(r.title, 18)} ${r.prevClicks}→${r.clicks}`).join(', ')}`);
  } else K.push(perf.empty ? '  구글에 아직 데이터가 없습니다.' : '  확인 못 함');

  K.push('', '🔎 구글 색인');
  if (seo.error && index.error && quality.error) K.push('  확인 못 함');
  if (!seo.error && seo.indexedCount !== null) K.push(`  전체: ${n(seo.inspectedCount)}편 중 ${n(seo.indexedCount)}편 색인${diff(seo.indexedCount, seo.prevIndexed)}`);
  if (!index.error) {
    const kr = index.sites.KR;
    K.push(`  자동 발행한 글(11/25~): ${kr.autoTotal}편 중 ${kr.autoIndexed}편 색인 · 구글이 읽어 간 글 ${kr.autoCrawled}편`);
    K.push(`  기존 상위 ${kr.topTotal}편: ${kr.topIndexed}편 색인`);
    if (kr.topDropped.length) K.push(`   ⚠️ 빠진 글: ${kr.topDropped.slice(0, 5).join(', ')}`);
  }
  if (!quality.error) K.push(`  구글이 읽고도 색인 안 한 글 ${quality.rejected.length}편${diff(quality.rejected.length, quality.prevRejected)}`);

  const issues = [...(perf.alerts || []), ...(seo.problemList || [])];
  if (!quality.error && quality.noClicks.length) issues.push(`노출은 많은데 클릭이 없는 글 ${quality.noClicks.length}편`);
  if (alarms) issues.push(`텔레그램 봇이 ${alarms}번 멈췄음(맥 절전 포함, 워치독이 재시작 시도)`);
  const inspectErrors = (seo.inspectErrors || 0) + (index.error ? 0 : index.sites.KR.errors);
  if (inspectErrors) issues.push(`URL 검사 오류 ${inspectErrors}건 — 위 색인 수는 일부만 반영`);
  if (issues.length) {
    K.push('', '📌 눈여겨볼 것');
    for (const i of issues.slice(0, 8)) K.push(`  · ${i.replace(/^(🚨|⚠️)\s*/u, '')}`);
    if (issues.length > 8) K.push(`  · 외 ${issues.length - 8}건`);
  }

  if (!index.error) {
    K.push('', '🔁 자동 발행을 다시 켤 조건 (한국+호주 합계)', ...index.condLines.map((l) => '  ' + l));
    K.push(index.thisWeek.condMet ? '  🟢 조건 충족 — 다시 켤지 판단해 주세요. 자동으로 켜지 않습니다.' : '  → 아직 미충족');
  }
  if (failed.length) K.push('', `❌ 이번 주 확인 못 한 항목: ${failed.map(([k, r]) => `${k}(${cut(String(r.error), 80)})`).join(', ')}`);
  K.push('', `네이버는 자동으로 볼 수 없어 직접 확인이 필요합니다: ${NAVER}`);

  const A = [`🇦🇺 주간 결산 ${today.slice(5).replace('-', '/')}`, '신규 발행은 꺼져 있고 사이트는 그대로입니다.', ''];
  if (index.error) A.push('이번 주는 확인하지 못했습니다(색인 점검 실패).');
  else {
    const au = index.sites.AU;
    if (hasPerf) A.push(`기간 ${perf.start.slice(5)}~${perf.end.slice(5)} · 괄호는 그 전 7일 대비`);
    A.push(`노출 ${n(au.week.impressions)}회${diff(au.week.impressions, au.week.prevImpressions)} · 클릭 ${n(au.week.clicks)}회${diff(au.week.clicks, au.week.prevClicks)}`);
    A.push(`자동 발행한 글(11/25~): ${au.autoTotal}편 중 ${au.autoIndexed}편 색인 · 구글이 읽어 간 글 ${au.autoCrawled}편`);
    A.push(`기존 상위 ${au.topTotal}편: ${au.topIndexed}편 색인`);
    if (au.errors) A.push(`⚠️ URL 검사 오류 ${au.errors}건 — 일부만 반영됐습니다.`);
  }
  return { kr: K.join('\n'), au: A.join('\n') };
}

async function main() {
  gsc.enableInspectCache();
  const opt = { dry: DRY, silent: true };
  const run = async (name, fn) => {
    // 맥이 절전에서 막 깨어 네트워크가 안 붙은 채 시작될 수 있다. 주 1회뿐이라 1분 간격으로 3번까지 시도한다.
    for (let attempt = 1; ; attempt++) {
      const t0 = Date.now();
      try { const r = await fn(); console.log(`[digest] ${name} 완료 (${Math.round((Date.now() - t0) / 1000)}초)`); return r; }
      catch (e) {
        console.error(`[digest] ${name} 실패(${attempt}/3):`, e);
        if (attempt >= 3) return { error: e.message || String(e) };
        await new Promise((res) => setTimeout(res, 60000));
      }
    }
  };
  const perf = await run('성과', () => runAnalyst(opt));
  const seo = await run('SEO', () => runSeoWatch(opt));
  const quality = await run('품질', () => runQualityReview(opt));
  const index = await run('색인', () => runIndexWatch({ ...opt, end: perf.end }));
  let alarms = 0;
  try { alarms = countAlarms(fs.readFileSync(ALARM_LOG, 'utf8')); } catch { /* 기록 없음 = 장애 없음 */ }

  const { kr, au } = buildDigest({ today: gsc.kstDaysAgo(0), perf, index, seo, quality, alarms });
  console.log('\n' + kr + '\n\n' + au);
  if (DRY) return console.log('\n[dry-run] 전송·저장 안 함');
  await sendMessage(process.env.TELEGRAM_CHAT_ID, kr);
  await sendMessage(process.env.TELEGRAM_CHAT_ID, au);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => { console.error('[digest] 실패:', e); process.exit(1); });
}
