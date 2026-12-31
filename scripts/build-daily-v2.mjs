#!/usr/bin/env node
/**
 * V2 daily.json + featured.json 生成器（B-10 / B-11 / B-12 / B-13）。
 *
 * 管线：抓取 → 翻译 → 确定性去重(B-05) → 相关性硬过滤(B-01/B-02) →
 *       提取(B-04) → 来源类型(B-03) → 相似事件合并(B-06) → 主条目(B-07) →
 *       重要性评分+单来源限制(B-08) → 摘要/推荐理由(B-09) → 今日观察+精选(B-10) →
 *       人工覆盖(B-11) → 临时文件+原子替换(B-12) → 统计日志(B-13)。
 *
 * 用法:
 *   node scripts/build-daily-v2.mjs                     # 线上抓取
 *   node scripts/build-daily-v2.mjs --replay [日期]      # 用 samples/daily 回放
 *   node scripts/build-daily-v2.mjs --dry-run           # 只生成临时/预览，不写正式文件
 *   node scripts/build-daily-v2.mjs --activate          # 同时覆盖 feeds/daily.json（V2 上线用）
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { loadEnums, validateDailyV2, validateFeatured } from './lib/schema.mjs';
import { loadFilters, classifyItem, keywordHit } from './lib/filter.mjs';
import { jevConfigured, reviewRejected, shouldRescue, reviewTopics, reviewPairs, needsTopicArbitration, fallbackConfigured } from './lib/jev.mjs';
import { runShadowScoring } from './lib/selection-score.mjs';
import { generateObservations, runShadowObservation } from './lib/observe.mjs';
import { translateSelectedArticles } from './lib/translate-article.mjs';
import { loadSourceTypes, loadSourceMap, classifySourceType } from './lib/source.mjs';
import { resolveSourceId, loadSourceAliases, articleId } from './lib/identity.mjs';
import { extractItem } from './lib/extract.mjs';
import { dedupItems } from './lib/dedup.mjs';
import { mergeEvents, clusterUnionBlocked } from './lib/merge.mjs';
import { pickPrimary } from './lib/select.mjs';
import { importance, capPerSource } from './lib/score.mjs';
import { cleanSummary, generateWhyItMatters } from './lib/clean.mjs';
import { loadOverrides, applyOverrides } from './lib/overrides.mjs';
import { loadEventOverrides, toLinks } from './lib/event-overrides.mjs';
import { isRecentlyExposed, exposedUrlSet, exposedUrlAgeMap, recordExposure, pruneExposure, eventFingerprint } from './lib/exposure.mjs';
import { hashId, canonicalUrl } from './lib/compat.mjs';
import {
  toISODate, loadSources, collectFeeds, fetchAllFeeds, translateTitles,
  loadWechatSeeds, fetchWechatSeeds
} from './lib/fetch.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const DAILY_MAX_AGE_DAYS = 7;
const EXPOSURE_HISTORY_PATH = path.join(ROOT, 'feeds', 'exposure-history.json');

function eventId(it) {
  const key = canonicalUrl(it.url) || it.originalTitle || it.title;
  return `evt_${hashId(key).slice(0, 12)}`;
}

/**
 * 「榜单不可用」事件：精选/热点榜的条目必须既真是今日新闻、又点得开。
 * ① 旧文翻出：Google News 检索源会把陈年旧文重新翻出（RSS pubDate 是重新抓取
 *    时间，不是文章日期，2026-09-07 energynow 一篇 3 月旧文因此登顶热点榜）。
 *    URL 路径内嵌 /YYYY/MM/ 且比发布时间早 60 天以上视为旧文。
 * ② 大陆不可达域名（enums.cnBlockedDomains）：源站对大陆 IP 返回 403（真实浏览器
 *    同样被拒），进了榜单同事也点不开。
 * 两类都只挡榜单，保留在全量列表（内容本身仍可能重要）。
 */
export function isUnlistableEvent(ev, enums) {
  try {
    const u = new URL(ev.url);
    const host = u.hostname.replace(/^www\./, '');
    if ((enums?.cnBlockedDomains || []).includes(host)) return true;
    const m = /^\/(\d{4})\/(\d{1,2})\//.exec(u.pathname);
    if (m && ev.publishedAt) {
      const urlMs = new Date(+m[1], +m[2] - 1, 15).getTime();
      const pubMs = new Date(ev.publishedAt).getTime();
      if (Number.isFinite(urlMs) && Number.isFinite(pubMs) && pubMs - urlMs > 60 * 86400e3) return true;
    }
  } catch { /* 非法 URL 交给其他环节处理 */ }
  return false;
}

/**
 * 精选选择：重要性降序 + 主题多样性 + 来源多样性 + 质量门槛 + 时效窗口。
 * 微信来源事件（wechat:true）在主题/来源配额上保底入选（默认 1 条），
 * 保证公众号内容可靠地进入精选，而非只靠重要性竞争。
 * 时效窗口：只接受 now 之前 maxAgeHours（默认 72h）内发布的事件，
 * 无日期或更早的旧文章不进精选（PRD：精选是"今日精选"，不是全局历史榜）。
 *
 * 今日观察（observations）在全部选择完成后，从最终入选集合按重要性取前 3 条，
 * 而非沿用选择过程中的遇到顺序——否则微信/优先主题保底项会劫持头条位，
 * 当天真正最高分的大事件反而进不了「今日观察」。
 */
export function selectFeatured(events, enums, opts = {}) {
  const { threshold = 3, maxPerTopic = 2, maxPerSource = 2, maxFeatured = 12, wechatQuota = 1,
          priorityQuota = 1, maxAgeHours = 72, priorityMaxAgeHours = 168, now = new Date().toISOString() } = opts;
  const nowMs = new Date(now).getTime();
  const isFresh = (ev) => {
    if (!ev.publishedAt) return false;
    const t = new Date(ev.publishedAt).getTime();
    if (isNaN(t)) return false;
    const ageH = (nowMs - t) / 3600e3;
    return ageH >= 0 && ageH <= maxAgeHours;
  };
  // 优先主题（SST/PCS/EMS 等）时效窗放宽到 7 天：细分领域新闻稀疏，
  // 不能因 72h 内无新事件就让重点方向在精选长期为 0。
  const isFreshPriority = (ev) => {
    if (!ev.publishedAt) return false;
    const t = new Date(ev.publishedAt).getTime();
    if (isNaN(t)) return false;
    const ageH = (nowMs - t) / 3600e3;
    return ageH >= 0 && ageH <= priorityMaxAgeHours;
  };
  const selected = [];
  const topicCount = {};
  const srcCount = {};
  const reserved = new Set();
  // C-01 selectionTrace：逐事件记录入选阶段/落选原因（内部诊断，不入公开协议，
  // 人工覆盖前的自动选择口径；人工 hotEventIds/featuredIds 整体替换另见 overrides）
  const outcome = new Map();
  const note = (ev, stage, reason) => outcome.set(ev.id, {
    selectionStage: stage,
    ...(reason ? { rejectReason: reason } : {}),
  });
  const unlistable = [];
  events = events.filter(ev => { // 旧文翻出/大陆不可达不进精选
    if (isUnlistableEvent(ev, enums)) { unlistable.push(ev); return false; }
    return true;
  });
  for (const ev of unlistable) note(ev, 'not-selected', 'unlistable');
  const admit = (ev, stage) => {
    reserved.add(ev.id);
    note(ev, stage);
    selected.push(ev);
    const t = ev.topic || 'other-energy';
    topicCount[t] = (topicCount[t] || 0) + 1;
    srcCount[ev.source.name] = (srcCount[ev.source.name] || 0) + 1;
  };

  // 预选：微信事件保底。重要性降序里权重最高的前 wechatQuota 条先占位，
  // 跨过主题/来源配额（它们不参与后面的主选），保证公众号内容可靠进精选。
  for (const ev of events) {
    if (ev.importance < threshold) break;
    if (selected.length >= wechatQuota) break;
    if (!(ev.wechat === true) || reserved.has(ev.id)) continue;
    if (!isFresh(ev)) continue;
    admit(ev, 'wechat-quota');
  }

  // 预选：优先主题保底（enums.priorityTopics，如 SST/PCS）。每个优先主题各占
  // priorityQuota 席，跨过主题/来源配额——保证重点方向在精选稳定可见，而不是被
  // 当日高分大事件挤掉。仍要求 ≥threshold、72h 内（质量与时效应有底线）。
  const priorityTopics = enums.priorityTopics || [];
  const priorityUsed = {};
  for (const ev of events) {
    if (selected.length >= maxFeatured) break;
    if (!priorityTopics.includes(ev.topic)) continue;
    if ((priorityUsed[ev.topic] || 0) >= priorityQuota) continue;
    if (ev.importance < threshold) continue;
    if (reserved.has(ev.id)) continue;
    if (!isFreshPriority(ev)) continue;   // 优先主题用 7 天窗（见上）
    admit(ev, 'priority-quota');
    priorityUsed[ev.topic] = (priorityUsed[ev.topic] || 0) + 1;
  }

  // 主选：其余事件按重要性降序 + 主题/来源配额（已预选的微信/优先主题事件跳过）
  // 跨日曝光记忆：近 N 天上过榜的事件先靠后——新事件选满 maxFeatured 才轮到
  // 它们按原配额回填（防止同一新闻连续几天霸榜，见 lib/exposure.mjs 头注）。
  const runMainSelect = (list, stage) => {
    for (const ev of list) {
      if (ev.importance < threshold) { // 已按重要性降序，低于门槛即可停
        if (!outcome.has(ev.id)) note(ev, 'not-selected', 'below-threshold');
        break;
      }
      if (selected.length >= maxFeatured) break;
      if (reserved.has(ev.id)) continue;
      if (!isFresh(ev)) { // 超过时效窗口的旧事件不进精选
        if (!outcome.has(ev.id)) note(ev, 'not-selected', 'stale');
        continue;
      }
      const t = ev.topic || 'other-energy';
      if ((topicCount[t] || 0) >= maxPerTopic) {
        if (!outcome.has(ev.id)) note(ev, 'not-selected', 'topic-quota');
        continue;
      }
      if ((srcCount[ev.source.name] || 0) >= maxPerSource) {
        if (!outcome.has(ev.id)) note(ev, 'not-selected', 'source-quota');
        continue;
      }
      admit(ev, stage);
    }
  };
  if (opts.exposedUrls?.size) {
    runMainSelect(events.filter(ev => !isRecentlyExposed(ev, opts.exposedUrls)), 'main');
    runMainSelect(events.filter(ev => isRecentlyExposed(ev, opts.exposedUrls)), 'exposure-backfill'); // 回填
  } else {
    runMainSelect(events, 'main');
  }

  const featuredEventIds = selected.map(ev => ev.id);
  // 今日观察：从最终入选集合按重要性降序取前 3（稳定排序，同分保持入选顺序）。
  // B-04（AIHOT_IMPLEMENTATION_PLAN §5）：不再 .slice(0, 60) 硬截——截断会切坏
  // 数字与单位（如「1.06GW」→「1.0」）；完整性优先，前端超长用可展开排版兜底。
  const observations = [...selected]
    .sort((a, b) => (b.importance || 0) - (a.importance || 0))
    .slice(0, 3)
    .map(ev => {
      const t = ev.topic || 'other-energy';
      const topicLabel = enums.topics.find(x => x.id === t)?.label || t;
      return `【${topicLabel}】${ev.title}`;
    });

  // selectionTrace：全部候选（含不可上榜者）的逐事件诊断快照。signals 与
  // score.mjs importance 的判定材料同源（priorityCompany/policyBoost 用同一
  // keywordHit 语义重查），保证「为什么这条没进精选」可回答。
  const companies = Array.isArray(enums.priorityCompanies) ? enums.priorityCompanies : [];
  const pb = enums.policyBoost;
  const boosts = enums.importanceBoosts || null;
  const sourceBoostOf = (ev) => {
    const v = ev.source?.name ? boosts?.sources?.[ev.source.name] : undefined;
    return Number.isFinite(v) ? v : 0;
  };
  const companyBoostOf = (ev) => {
    let m = 0;
    for (const e of ev.entities || []) {
      const v = boosts?.companies?.[e];
      if (Number.isFinite(v) && v > m) m = v;
    }
    return m;
  };
  const regionGroups = enums?.hot?.regionGroups || {};
  const regionGroupOf = (region) => {
    for (const [g, names] of Object.entries(regionGroups)) {
      if (names.includes(region)) return g;
    }
    return null;
  };
  const ageH = (ev) => {
    const t = new Date(ev.publishedAt).getTime();
    return Number.isFinite(t) ? Math.round(((nowMs - t) / 3600e3) * 10) / 10 : null;
  };
  const traceOf = (ev) => {
    const o = outcome.get(ev.id) || { selectionStage: 'not-selected', rejectReason: 'quota-full' };
    const text = [ev.title, ev.originalTitle, ev.summary].filter(Boolean).join(' ');
    return {
      eventId: ev.id,
      title: String(ev.title || '').slice(0, 120),
      ruleScore: ev.importance,
      selected: reserved.has(ev.id),
      selectionStage: o.selectionStage,
      ...(o.rejectReason ? { rejectReason: o.rejectReason } : {}),
      signals: {
        topic: ev.topic || 'other-energy',
        sourceType: ev.source?.type ?? null,
        sourceName: ev.source?.name ?? null,
        region: ev.region || null,
        regionGroup: regionGroupOf(ev.region),
        priorityTopic: priorityTopics.includes(ev.topic),
        priorityCompany: companies.length > 0 && (ev.entities || []).some(e => companies.includes(e)),
        sourceBoost: sourceBoostOf(ev),
        companyBoost: companyBoostOf(ev),
        policyBoost: Boolean(pb && Array.isArray(pb.actions) && Array.isArray(pb.techs)
          && pb.actions.some(k => keywordHit(text, k)) && pb.techs.some(k => keywordHit(text, k))),
        independentSourceCount: Number.isFinite(ev.independentSourceCount) ? ev.independentSourceCount : null,
        scaleTier: scaleScore(ev, enums?.hot?.scaleTiers),
        ageH: ageH(ev),
        wechat: ev.wechat === true,
        recentlyExposed: Boolean(opts.exposedUrls?.size && isRecentlyExposed(ev, opts.exposedUrls)),
      },
    };
  };
  // 兜底：主选因 maxFeatured 提前 break 而未评估的高分事件（quota-full），
  // 以及循环短路没碰到的 below-threshold
  for (const ev of events) {
    if (!outcome.has(ev.id)) note(ev, 'not-selected', ev.importance < threshold ? 'below-threshold' : 'quota-full');
  }
  const trace = [...unlistable, ...events].map(traceOf);
  return { featuredEventIds, observations, trace };
}

/**
 * selectionTrace 摘要（基线报告用，纯函数）：落选原因分布 + 最高分落选清单
 * （人工审查「高分为什么没进精选」的第一入口）。
 */
export function summarizeSelectionTrace(trace) {
  const rows = trace || [];
  const byStage = {};
  const byReason = {};
  for (const t of rows) {
    byStage[t.selectionStage] = (byStage[t.selectionStage] || 0) + 1;
    if (t.rejectReason) byReason[t.rejectReason] = (byReason[t.rejectReason] || 0) + 1;
  }
  const topRejected = rows
    .filter(t => !t.selected)
    .sort((a, b) => (b.ruleScore || 0) - (a.ruleScore || 0))
    .slice(0, 10)
    .map(t => ({ eventId: t.eventId, title: t.title, ruleScore: t.ruleScore, rejectReason: t.rejectReason || null }));
  return {
    total: rows.length,
    selected: rows.filter(t => t.selected).length,
    byStage,
    byReason,
    topRejected,
  };
}

/**
 * 今日热点榜（构建端产出 featured.hotEventIds，前端只渲染）。
 *
 * 第一性原理：热点榜 5 席要回答「今天储能/AIDC 圈最重要的几件事」——
 * 像报纸头版，要 覆盖（全球主要市场）+ 重要（事件规模）+ 不重复（防霸榜），
 * 而不是「欧洲行业媒体今天的产量流」。2026-09-16 重构前的三个结构性缺陷：
 *   ① importance 只度量信息完整度（有数字/摘要/实体），候选池大面积平分，
 *      170MWh 小项目与 3GWh 大单同分 → 加 scaleTiers 规模分区分；
 *   ② 平局落回稳定输入序=信源抓取序，欧洲媒体高产 → 同分裁决改为
 *      多源报道数、发布时间（确定性且与媒体产量无关）；
 *   ③ 曝光惩罚 -1000 一刀切沉底 3 天，大事件次日清场、席位被小新闻填满
 *      → 改 exposurePenaltyByAge 按天龄衰减的软惩罚；
 *   ④ 地区白名单（regionGroups×allowedRegionGroups）+ 单源上限（maxPerSource）：
 *      用户决策（2026-09-16）——热点榜只收 北美/中国/中东 三组，欧洲/亚太/
 *      全球/未知一律不入候选，候选不足 maxItems 就少展示、不用其他地区回填；
 *      单一媒体最多 2 席不包场，源配额导致不满时第二轮忽略源配额回填。
 * 配置取 data/enums.json 的 hot 段；topics=最高优先档，exclude 排除核电。
 * regionBoostTiers 地区分档软加分（用户决策 2026-10-21 定稿：美国 1.5 > 中国 1.0 >
 * 中东/加拿大 0.5，先命中先得；旧扁平 regionBoost+regionBoostScore 兼容为单档）。
 * 人工可通过 editorial-overrides 的 hotEventIds 整体替换。
 * @returns {string[]} 事件 id 列表（≤ hot.maxItems）
 */

// 单位归一表（extractMetrics 产出单位的子集；价格类 $/MWh、亿元、% 不参与规模分）
const ENERGY_UNIT_MWH = { GWh: 1000, MWh: 1, kWh: 0.001, TWh: 1e6, 吉瓦时: 1000, 兆瓦时: 1, 万千瓦时: 10, 亿千瓦时: 1e5 };
const POWER_UNIT_MW = { GW: 1000, MW: 1, kW: 0.001, TW: 1e6, 吉瓦: 1000, 兆瓦: 1, 万千瓦: 10 };

/** 事件规模分：能量/功率各自归一后对照阈值档取最高档加分，两者取 max（≤ +1.5）。 */
export function scaleScore(ev, tiers) {
  if (!tiers) return 0;
  let energyMWh = 0;
  let powerMW = 0;
  for (const m of ev.metrics || []) {
    const u = String(m.unit || '').trim();
    if (ENERGY_UNIT_MWH[u] && Number.isFinite(m.value)) {
      energyMWh = Math.max(energyMWh, m.value * ENERGY_UNIT_MWH[u]);
    } else if (POWER_UNIT_MW[u] && Number.isFinite(m.value)) {
      powerMW = Math.max(powerMW, m.value * POWER_UNIT_MW[u]);
    }
  }
  const tier = (v, list) => {
    for (const [min, s] of list) if (v >= min) return s; // 阈值降序排列，先命中先得
    return 0;
  };
  return Math.max(tier(energyMWh, tiers.energyMWh || []), tier(powerMW, tiers.powerMW || []));
}

/** 地区 → 地区组（enums.hot.regionGroups 精确匹配；未配置/未匹配归「其他」）。 */
export function regionGroup(region, groups) {
  for (const [g, regions] of Object.entries(groups || {})) {
    if ((regions || []).includes(region)) return g;
  }
  return '其他';
}

export function selectHot(events, enums, opts = {}) {
  const cfg = enums.hot || {};
  const topics = new Set(cfg.topics || []);
  if (!topics.size) return [];
  const exclTopics = new Set(cfg.exclude?.topics || []);
  const exclKws = cfg.exclude?.keywords || [];
  // 地区加分档：regionBoostTiers 先命中先得；未配置时回退旧扁平 regionBoost（单档 0.5）。
  const flatBoost = (cfg.regionBoost || []).length
    ? [{
        regions: cfg.regionBoost,
        score: typeof cfg.regionBoostScore === 'number' ? cfg.regionBoostScore : 0.5
      }]
    : [];
  const boostTiers = (Array.isArray(cfg.regionBoostTiers) ? cfg.regionBoostTiers : [])
    .filter(t => t && Array.isArray(t.regions) && t.regions.length && typeof t.score === 'number');
  const tiersInUse = boostTiers.length ? boostTiers : flatBoost;
  const regionBoostOf = (region) => {
    const r = String(region || '');
    for (const t of tiersInUse) {
      if (t.regions.some(name => r.includes(name))) return t.score;
    }
    return 0;
  };
  const maxItems = cfg.maxItems ?? 5;
  const penalties = Array.isArray(cfg.exposurePenaltyByAge) ? cfg.exposurePenaltyByAge : [];
  const groups = cfg.regionGroups && Object.keys(cfg.regionGroups).length ? cfg.regionGroups : null;
  const allowedGroups = Array.isArray(cfg.allowedRegionGroups) && cfg.allowedRegionGroups.length
    ? new Set(cfg.allowedRegionGroups) : null;
  const srcMax = typeof cfg.maxPerSource === 'number' ? cfg.maxPerSource : 0;

  // 曝光天龄：事件指纹 URL 里取最近一次上榜距今天数（0=同日），未上榜 -1
  const ageOf = (ev) => {
    if (!opts.exposedAges?.size) return -1;
    let age = -1;
    for (const u of eventFingerprint(ev)) {
      const a = opts.exposedAges.get(u);
      if (a !== undefined && (age < 0 || a < age)) age = a;
    }
    return age;
  };

  const candidates = [];
  for (const ev of events) {
    if (isUnlistableEvent(ev, enums)) continue; // 旧文翻出/大陆不可达不进热点榜
    if (!topics.has(ev.topic) || exclTopics.has(ev.topic)) continue;
    // 地区白名单：只收 allowedRegionGroups 三组（北美/中国/中东），其余不进候选
    if (allowedGroups && !allowedGroups.has(regionGroup(ev.region, groups))) continue;
    const hay = [ev.title, ev.originalTitle, ev.summary, (ev.entities || []).join(' ')]
      .filter(Boolean).join(' ');
    if (exclKws.some(k => keywordHit(hay, k))) continue;
    const boost = regionBoostOf(ev.region);
    const age = ageOf(ev);
    const penalty = age >= 0 && penalties.length ? penalties[Math.min(age, penalties.length - 1)] : 0;
    candidates.push({ ev, score: (ev.importance || 0) + scaleScore(ev, cfg.scaleTiers) + boost - penalty });
  }
  // 确定性排序：score 降序 → 多源报道数降序 → 发布时间降序（不再落回抓取序）。
  // B-03：同分裁决改用独立来源数（含主来源）；开关关或字段缺失回退旧口径。
  const srcTie = (ev) => (enums.features?.independentSources !== false && Number.isFinite(ev.independentSourceCount))
    ? ev.independentSourceCount
    : (ev.relatedSources?.length || 0);
  candidates.sort((a, b) =>
    b.score - a.score ||
    (srcTie(b.ev) - srcTie(a.ev)) ||
    ((new Date(b.ev.publishedAt || 0)).getTime() - (new Date(a.ev.publishedAt || 0)).getTime())
  );

  // 两轮选择：第一轮带单源配额（单一媒体不包场），不足额第二轮忽略源配额回填（不缺岗）。
  // 注意：地区白名单在候选阶段已过滤，回填也只用白名单内事件——候选不足就少展示。
  const picked = [];
  const pickedIds = new Set();
  const srcCount = {};
  const take = (c, enforceQuotas) => {
    const src = c.ev.source?.name;
    if (enforceQuotas && srcMax && (srcCount[src] || 0) >= srcMax) return false;
    picked.push(c.ev.id);
    pickedIds.add(c.ev.id);
    srcCount[src] = (srcCount[src] || 0) + 1;
    return true;
  };
  for (const c of candidates) {
    if (picked.length >= maxItems) break;
    take(c, true);
  }
  if (picked.length < maxItems) {
    for (const c of candidates) {
      if (picked.length >= maxItems) break;
      if (pickedIds.has(c.ev.id)) continue;
      take(c, false);
    }
  }
  return picked;
}

/**
 * 核心管线：把去重前的原始条目处理为 V2 daily + featured。
 * @param {Array} rawItems 原始条目 { title, link, guid, pubDate, summary, source, translatedTitle }
 * @param {object} ctx { date, now, filters, enums, sourceTypes, sourceMap, overridesForDate }
 * @returns {{ daily, featured, stats }}
 */
export function resolveReplayNow(date, generatedAt) {
  const fromSample = generatedAt ? new Date(generatedAt) : null;
  if (fromSample && Number.isFinite(fromSample.getTime())) return fromSample;
  return new Date(`${date}T23:59:59+08:00`);
}

export function ensureNonEmptyBuild(stats, { dryRun = false } = {}) {
  if (stats.events === 0 && !dryRun) {
    throw new Error(`本次构建 0 个事件（原始 ${stats.raw} 条），已中止且保留既有日报。`);
  }
}

export async function processItems(rawItems, ctx) {
  const { date, now, filters, enums, sourceTypes, sourceMap, overridesForDate, globalHiddenIds, exposedUrls, exposedAges, editorialPolicy } = ctx;
  const stats = { raw: rawItems.length, staleFiltered: 0, duplicatesRemoved: 0, filteredOut: 0, events: 0, featured: 0, hot: 0 };
  // B-03 来源身份解析上下文：ctx.identityCtx 可注入（回放/测试），否则现加载别名表
  const identityCtx = ctx.identityCtx || { sourceMap, aliases: await loadSourceAliases() };

  // 0. 全部动态只保留最近 7 天。无发布时间的页面型来源继续保留，交给后续
  // 精选时效规则和前端降级处理；非法、未来或超窗的明确日期直接剔除。
  const maxAgeMs = DAILY_MAX_AGE_DAYS * 24 * 60 * 60 * 1000;
  const nowMs = now.getTime();
  const timelyItems = rawItems.filter(it => {
    if (!it.pubDate) return true;
    const publishedMs = new Date(it.pubDate).getTime();
    if (!Number.isFinite(publishedMs)) return false;
    const ageMs = nowMs - publishedMs;
    return ageMs >= 0 && ageMs <= maxAgeMs;
  });
  stats.staleFiltered = rawItems.length - timelyItems.length;

  // 1. 确定性去重
  const { kept: deduped, removed: dupRemoved } = dedupItems(timelyItems);
  stats.duplicatesRemoved = dupRemoved.length;

  // 2. 相关性硬过滤（记录原因）；被拒条目暂存，供 Jev 复审
  const passed = [];
  const rejected = [];
  for (const it of deduped) {
    const r = classifyItem(it, filters);
    if (r.relevant) passed.push(it);
    else rejected.push(it);
  }

  // 2b. Jev 复审捞回误杀（TypeSafe AI 决策模型，直连 api.typesafe.ai）。
  //     关键词零命中 ≠ 必然无关；配置 TYPESAFE_API_KEY 后自动启用，
  //     JEV_REVIEW=off 显式关闭，未配置时行为与旧版完全一致。
  //     只有 relevant 概率 ≥ 阈值（默认 0.8）才捞回；失败/超时维持被拒。
  if (rejected.length && jevConfigured()) {
    const verdicts = await reviewRejected(rejected, enums);
    let rescued = 0;
    for (let i = 0; i < rejected.length; i++) {
      if (shouldRescue(verdicts[i])) {
        rejected[i]._jev = verdicts[i]; // 捞回条目主题用 Jev 判定（关键词没命中，extract 主题不可靠）
        passed.push(rejected[i]);
        rescued++;
      }
    }
    stats.jevReviewed = rejected.length;
    stats.jevRescued = rescued;
    if (rescued > 0) console.log(`Jev 复审: 被拒 ${rejected.length} 条中捞回 ${rescued} 条`);
  }
  stats.filteredOut = rejected.length - (stats.jevRescued || 0);

  // 3. 提取 + 来源类型
  const enriched = [];
  const arbIdx = []; // 需要主题仲裁的条目下标（关键词主题为空/兜底档）
  for (const it of passed) {
    const ex = await extractItem(it, enums);
    const src = sourceMap.get(it.source) || { name: it.source, tags: [] };
    const st = classifySourceType(src, sourceTypes);
    // B-03 来源身份（协议 §10 规则 3）：配置 id/别名表 > 公众号独立身份 > 域名兜底 > unknown
    const sid = resolveSourceId(
      { name: it.source, url: it.link || it.url, wechat: it.wechat },
      identityCtx
    );
    if (needsTopicArbitration(ex, it)) arbIdx.push(enriched.length);
    enriched.push({
      title: it.translatedTitle || it.title || '无标题',
      originalTitle: it.title || '',
      url: it.link || it.url || '',
      guid: it.guid || null,
      summary: it.summary || '',
      publishedAt: it.pubDate || null,
      discoveredAt: now.toISOString(),
      source: it.source || '未知来源',
      sourceId: sid.id,
      sourceBasis: sid.basis,
      sourceType: st.type,
      topic: it._jev?.topic || ex.topics[0] || null,
      region: ex.region,
      entities: ex.entities,
      metrics: ex.metrics,
      wechat: it.wechat || false,
      // 科研标记：来源属 research-intel「科研前沿检索」分类（arXiv/IEEE Spectrum/
      // SST·PCS 科研检索源）。事件簇任一成员来自科研源即标记（见下方 cluster 汇总）。
      research: src.category === 'research-intel'
    });
  }

  // 3b. Jev 主题仲裁：关键词主题提取给出空主题或 other-energy 兜底档的条目，
  //     交 Jev Choice 归入具体主题（约 2 成条目，多为关键词覆盖不到的表述方式）。
  //     失败/超时维持原主题（other-energy）；有具体关键词命中的条目不仲裁。
  if (arbIdx.length && jevConfigured()) {
    const verdicts = await reviewTopics(arbIdx.map(i => enriched[i]), enums);
    let assigned = 0;
    for (let k = 0; k < arbIdx.length; k++) {
      if (verdicts[k]) {
        enriched[arbIdx[k]].topic = verdicts[k];
        assigned++;
      }
    }
    stats.jevTopicArbitrated = arbIdx.length;
    stats.jevTopicAssigned = assigned;
    if (assigned > 0) console.log(`Jev 主题仲裁: ${arbIdx.length} 条中 ${assigned} 条归入具体主题`);
  }

  // 4. 相似事件合并（B-01 mergeV2：人工约束 → 召回 → 冲突否决 → 强证据 → 灰区，
  //    簇级一致性检查阻断链式误合；features.mergeV2=false 回退旧评分口径）。
  //    人工约束 links 由 ctx.eventLinks 注入（C4：data/event-overrides.json）。
  const eventLinks = ctx.eventLinks || { mustLink: [], cannotLink: [] };
  const mergeResult = mergeEvents(enriched, { cfg: enums, links: eventLinks });
  // legacy 回退口径无 pairLog/grayPairs（空数组兜底，两跑对比实测曾在此抛
  // TypeError——mergeV2=false 开关形同虚设）
  const { clusters, pairLog } = mergeResult;
  const gray = mergeResult.grayPairs || [];
  const manualLog = {
    mustLinkGroups: eventLinks.mustLink?.length || 0,
    cannotLinkPairs: eventLinks.cannotLink?.length || 0,
  };
  let jevMergeLog = [];
  let graySent = 0;

  // 4b. Jev 语义合并仲裁：mergeV2 判定落灰区（有召回信号但证据不足——多为跨语言
  //     改写/实体提取不一致的漏合）且最终分属不同簇的配对，交 Jev 判「是否同一
  //     事件」。误合比漏合伤害大（丢失独立事件），判定阈值取保守 0.75（未校准，
  //     积累标注后复核）；每日配对上限 JEV_MERGE_PAIRS（默认 30）控成本。
  //     B-01：簇级 union 前过 clusterUnionBlocked——人工 cannotLink 或冲突否决
  //     命中即拦截（防第三篇绕过单对判定），拦截记入 mergeLog 供排查。
  if (jevConfigured() && enriched.length > 1 && gray.length) {
    const memberCluster = new Array(enriched.length);
    clusters.forEach((c, ci) => c.members.forEach(m => { memberCluster[m] = ci; }));
    const cap = Number(process.env.JEV_MERGE_PAIRS) || 30;
    const pairs = gray.slice(0, cap);
    graySent = pairs.length;
    const verdicts = await reviewPairs(pairs.map(p => [enriched[p.i], enriched[p.j]]));
    const roots = clusters.map((_, ci) => ci);
    const find = (x) => { while (roots[x] !== x) { roots[x] = roots[roots[x]]; x = roots[x]; } return x; };
    const liveMembers = clusters.map(c => [...c.members]);
    const enrichedIds = enriched.map(it => articleId(it));
    let mergedPairs = 0;
    for (let k = 0; k < pairs.length; k++) {
      if (!(verdicts[k] != null && verdicts[k] >= 0.75)) continue;
      const ra = find(memberCluster[pairs[k].i]);
      const rb = find(memberCluster[pairs[k].j]);
      if (ra === rb) continue;
      const blocked = clusterUnionBlocked(enriched, liveMembers[ra], liveMembers[rb], {
        links: eventLinks, ids: enrichedIds, cfg: enums,
      });
      if (blocked) {
        jevMergeLog.push({ action: 'rejected-by-constraint', pair: [pairs[k].i, pairs[k].j], verdict: verdicts[k], blockedBy: blocked });
        continue;
      }
      roots[ra] = rb;
      liveMembers[rb].push(...liveMembers[ra]);
      mergedPairs++;
      jevMergeLog.push({ action: 'merge', pair: [pairs[k].i, pairs[k].j], verdict: verdicts[k] });
    }
    stats.jevMergePairs = pairs.length;
    stats.jevMergedPairs = mergedPairs;
    if (pairs.length > 0) {
      const byRoot = new Map();
      clusters.forEach((c, ci) => {
        const r = find(ci);
        if (!byRoot.has(r)) byRoot.set(r, { reason: c.reason, evidence: c.evidence, members: [] });
        byRoot.get(r).members.push(...c.members);
      });
      const before = clusters.length;
      const mergedClusters = [...byRoot.values()]
        .map(c => ({ reason: c.reason, evidence: c.evidence, members: c.members.sort((a, b) => a - b) }));
      clusters.length = 0;
      clusters.push(...mergedClusters);
      if (mergedPairs > 0) {
        console.log(`Jev 语义合并: 灰区 ${pairs.length} 对中 ${mergedPairs} 对确认同一事件（${jevMergeLog.filter(e => e.action === 'rejected-by-constraint').length} 对被约束拦截），事件簇 ${before} → ${clusters.length}`);
      } else {
        console.log(`Jev 语义合并: 灰区 ${pairs.length} 对均未达合并线或被约束拦截，无合并`);
      }
    }
  }

  // 合并决策日志（B-01）：过程理由（确定性 pairLog / 人工约束 / Jev 灰区仲裁）
  // + 汇总计数。MERGE_LOG_DIR 设置时可选落盘 <dir>/<date>.json（默认不落——
  // feeds/ 是部署目录）；legacy 口径无过程日志，记 null。
  stats.mergeLog = pairLog ? {
    summary: {
      merges: pairLog.filter(p => p.action === 'merge').length,
      rejects: pairLog.filter(p => p.action === 'reject').length,
      clusterConflicts: pairLog.filter(p => p.action === 'cluster-conflict').length,
      grayCandidates: gray.length,
      graySent,
      grayMerged: jevMergeLog.filter(e => e.action === 'merge').length,
      grayRejectedByConstraint: jevMergeLog.filter(e => e.action === 'rejected-by-constraint').length,
    },
    manual: manualLog,
    deterministic: pairLog,
    jev: jevMergeLog,
  } : null;
  if (stats.mergeLog && process.env.MERGE_LOG_DIR) {
    try {
      await fs.mkdir(process.env.MERGE_LOG_DIR, { recursive: true });
      await fs.writeFile(
        path.join(process.env.MERGE_LOG_DIR, `${date}.json`),
        JSON.stringify({ date, mergeLog: stats.mergeLog }, null, 2) + '\n'
      );
    } catch (e) {
      console.warn(`  [合并日志] 落盘失败（不影响构建）：${e.message}`);
    }
  }

  // 5. 逐簇选主条目 → 构建事件
  const events = [];
  const idSeen = new Set();
  for (const cluster of clusters) {
    const members = cluster.members.map(i => enriched[i]);
    const { index } = pickPrimary(members);
    const primary = members[index];
    const relatedSources = members
      .filter((m, i) => i !== index)
      .map(m => ({
        name: m.source,
        url: m.url,
        // B-03 协议 §10 可选字段：来源身份与发布时间（未知 null，不伪造）
        sourceId: m.sourceId || null,
        publishedAt: m.publishedAt || null
      }));
    // B-03 独立来源数：按来源身份去重后计数，主来源计入总数。
    // unknown 无法确认身份不进 distinct——宁可低估加分，不虚高（协议 §10 规则 3）。
    const primarySourceId = primary.sourceId || 'unknown';
    const distinct = new Set(
      members.map(m => m.sourceId).filter(id => id && id !== 'unknown' && id !== primarySourceId)
    );
    const independentSourceCount = 1 + distinct.size;
    const id = eventId(primary);
    if (idSeen.has(id)) continue; // 极端兜底：ID 冲突则丢弃
    idSeen.add(id);
    events.push({
      id,
      title: primary.title,
      originalTitle: primary.originalTitle,
      url: primary.url,
      summary: cleanSummary(primary.summary),
      whyItMatters: generateWhyItMatters(primary, enums),
      topic: primary.topic || 'other-energy',
      tags: [],
      region: primary.region || '未知',
      entities: primary.entities,
      metrics: primary.metrics.map(m => ({ label: m.label || m.unit || '关键数字', value: m.value, unit: m.unit })),
      impact: 'unknown',
      importance: 0,
      source: { name: primary.source, type: primary.sourceType, isPrimary: primary.sourceType === 'primary', id: primarySourceId },
      independentSourceCount,
      publishedAt: primary.publishedAt,
      discoveredAt: primary.discoveredAt,
      relatedSources,
      wechat: primary.wechat || false,
      research: members.some(m => m.research)
    });
  }

  // 6. 重要性评分 + 单来源限制（priorityTopics 让 sst-pcs 等优先主题有机会进精选；
  //    priorityCompanies 让重点公司动态同享 +1；policyBoost 政策标准落地加分）
  for (const ev of events) ev.importance = importance(ev, {
    now: now.toISOString(),
    priorityTopics: enums.priorityTopics || [],
    priorityCompanies: enums.priorityCompanies || [],
    importanceBoosts: enums.importanceBoosts || null,
    policyBoost: enums.policyBoost || null,
    // B-03 开关：false 回退 relatedSources 条目数旧口径（回滚/新旧对比）
    independentSources: enums.features?.independentSources !== false
  });
  events.sort((a, b) => b.importance - a.importance);
  const capped = capPerSource(events, { max: 6 });
  stats.events = capped.length;

  // 7. 今日观察 + 精选候选 + 今日热点榜（时效窗口相对本次构建时间 now；
  //    exposedUrls/exposedAges 为跨日曝光记忆：精选用布尔视角靠后/回填，
  //    热点榜用天龄视角做衰减软惩罚，均可为空）
  let { featuredEventIds, observations, trace: selectionTrace } = selectFeatured(capped, enums, { now: now.toISOString(), exposedUrls, exposedAges });
  const hotEventIds = selectHot(capped, enums, { exposedAges });
  // C-01 selectionTrace 可选落盘（内部诊断，不进 feeds；人工覆盖前的自动口径）
  if (process.env.SELECTION_TRACE_DIR && selectionTrace?.length) {
    try {
      await fs.mkdir(process.env.SELECTION_TRACE_DIR, { recursive: true });
      await fs.writeFile(
        path.join(process.env.SELECTION_TRACE_DIR, `${date}.json`),
        JSON.stringify({ date, generatedAt: now.toISOString(), selectionTrace }, null, 2) + '\n'
      );
    } catch (e) {
      console.warn(`  [选择轨迹] 落盘失败（不影响构建）：${e.message}`);
    }
  }

  const daily = {
    schemaVersion: 2,
    date,
    generatedAt: now.toISOString(),
    status: 'ok',
    stats: {
      sourcesTotal: ctx.sourcesTotal ?? 0,
      sourcesSucceeded: ctx.sourcesSucceeded ?? 0,
      articlesFetched: stats.raw,
      eventsPublished: capped.length
    },
    items: capped
  };

  // 7b. C-01 影子业务价值评分（selectionMode=shadow）：只写 .state/shadow/
  //     （或调用方指定 outDir），不进 feeds、不改榜单、不动曝光、不推钉钉。
  //     夹具模式（SHADOW_REPLAY/RECORD_FILE，基线 --shadow-value）优先；
  //     无备胎网关且非夹具模式时跳过（影子是增益，不阻断构建）。
  let shadowReport = null;
  if (editorialPolicy?.selectionMode === 'shadow') {
    const shadowFixtures = process.env.SHADOW_REPLAY_FILE || process.env.SHADOW_RECORD_FILE;
    if (shadowFixtures || fallbackConfigured()) {
      const outDir = process.env.SHADOW_DIR
        ? path.join(process.env.SHADOW_DIR, `selection-${date}.json`)
        : path.join(ROOT, '.state', 'shadow', `selection-${date}.json`);
      shadowReport = await runShadowScoring({
        date, events: capped, featuredEventIds,
        policy: editorialPolicy, outDir, now: now.toISOString(),
      });
      stats.shadowScored = shadowReport.counts.scored;
      stats.shadowFailed = shadowReport.counts.failed;
      console.log(`  [影子评分] scored ${shadowReport.counts.scored} failed ${shadowReport.counts.failed}（分歧 ${shadowReport.disagreements.length}）→ ${path.relative(ROOT, outDir)}`);
    } else {
      console.warn('  [影子评分] selectionMode=shadow 但备胎网关未配置（JEV_FALLBACK_*），本次跳过');
      stats.shadowSkipped = true;
    }
  }

  // 7c. 阶段 D 观察生成（observationMode）：
  //   title（默认）= 纯标题摘录（selectFeatured 已产出 observations，行为不变）；
  //   shadow = LLM 结构化观察只写 .state/shadow/observation-*.json，不碰 feeds/钉钉；
  //   active = LLM 结构化观察替换 observations 并写 observationDetails。
  //   夹具模式（OBSERVATION_REPLAY/RECORD_FILE）优先；无备胎网关且非夹具模式跳过。
  let observationDetails = null;
  const observationMode = editorialPolicy?.observationMode || 'title';
  if (observationMode === 'shadow' || observationMode === 'active') {
    const obsFixtures = process.env.OBSERVATION_REPLAY_FILE || process.env.OBSERVATION_RECORD_FILE;
    if (obsFixtures || fallbackConfigured()) {
      if (observationMode === 'shadow') {
        const outDir = process.env.SHADOW_DIR
          ? path.join(process.env.SHADOW_DIR, `observation-${date}.json`)
          : path.join(ROOT, '.state', 'shadow', `observation-${date}.json`);
        const obsReport = await runShadowObservation({
          date, events: capped, featuredEventIds, outDir, now: now.toISOString(),
        });
        stats.observationTargeted = obsReport.counts.targeted;
        stats.observationFallback = obsReport.counts.fallback;
        console.log(`  [影子观察] generated ${obsReport.counts.generated} fallback ${obsReport.counts.fallback} failed ${obsReport.counts.failed} → ${path.relative(ROOT, outDir)}`);
      } else { // active
        const { observations: obsList, counts } = await generateObservations(capped, featuredEventIds);
        observationDetails = obsList;
        // 派生 observations 字符串（旧前端/校验兼容）：【主题】fact（回退则 fact=标题）
        observations = obsList.map((o) => {
          const t = o.topic || 'other-energy';
          const topicLabel = enums.topics.find((x) => x.id === t)?.label || t;
          const body = o.fact || o.title || '';
          return `【${topicLabel}】${body}`;
        });
        stats.observationGenerated = counts.generated;
        stats.observationFallback = counts.fallback;
      }
    } else {
      console.warn(`  [观察] observationMode=${observationMode} 但备胎网关未配置（JEV_FALLBACK_*），本次回退标题摘录`);
      stats.observationSkipped = true;
    }
  }

  const featured = {
    schemaVersion: 1,
    date,
    generatedAt: now.toISOString(),
    observations,
    featuredEventIds,
    hotEventIds,
    ...(observationDetails ? { observationDetails } : {})
  };
  stats.featured = featuredEventIds.length;
  stats.hot = hotEventIds.length;

  // 8. 人工覆盖（B-11）：全局永久黑名单总是应用；当日配置存在时叠加应用
  {
    const { errors, warnings } = applyOverrides(daily, featured, overridesForDate || {}, enums, globalHiddenIds || [], eventLinks);
    if (errors.length) console.error(`  [覆盖错误] ${errors.join('; ')}`);
    if (warnings.length) console.warn(`  [覆盖警告] ${warnings.join('; ')}`);
    stats.overrideErrors = errors.length;
  }

  return { daily, featured, stats, selectionTrace, shadowReport };
}

/** 原子写：先写 .tmp，校验通过后 rename 覆盖；失败则删除临时文件。 */
export async function atomicWrite(file, data, validator) {
  const tmp = `${file}.tmp`;
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(tmp, JSON.stringify(data, null, 2) + '\n');
  const { valid, errors } = await validator(data);
  if (!valid) {
    await fs.unlink(tmp).catch(() => {});
    throw new Error(`校验失败，未覆盖 ${file}：\n${errors.slice(0, 10).join('\n')}`);
  }
  await fs.rename(tmp, file);
}

/**
 * 原始输入快照（阶段 A，导出供测试）：items / 曝光历史（构建读取前版本）/
 * 微信种子（抓取后状态）三个 json.gz。只写新目录，不影响构建主流程。
 */
export async function writeRawSnapshot(dir, { date, rawItems, exposureHistory, wechatSeeds }) {
  const outDir = path.join(dir, date);
  await fs.mkdir(outDir, { recursive: true });
  const files = {
    'items.json.gz': rawItems,
    'exposure-history.json.gz': exposureHistory ?? { exposed: {} },
    'wechat-seeds.json.gz': wechatSeeds ?? { articles: [] },
  };
  for (const [name, data] of Object.entries(files)) {
    const tmp = path.join(outDir, `${name}.tmp`);
    await fs.writeFile(tmp, zlib.gzipSync(Buffer.from(JSON.stringify(data), 'utf8')));
    await fs.rename(tmp, path.join(outDir, name));
  }
}

/** 读取样本回放输入（导出供 build-quality-baseline.mjs 复用，勿复制映射逻辑）。 */
export async function loadReplayItems(date) {
  const file = path.join(ROOT, 'samples', 'daily', `${date}.json`);
  const raw = JSON.parse(await fs.readFile(file, 'utf8'));
  const items = (raw.items || []).map(it => ({
    title: it.title || '',
    link: it.link || it.url || '',
    guid: it.guid || null,
    pubDate: it.pubDate || it.isoDate || null,
    summary: it.summary || '',
    source: it.source || '',
    translatedTitle: it.translatedTitle || null
  }));
  return { items, generatedAt: raw.generatedAt || null };
}

async function main() {
  const args = process.argv.slice(2);
  const replay = args.find(a => a === '--replay');
  const replayDate = args[args.indexOf('--replay') + 1];
  const dryRun = args.includes('--dry-run');
  const activate = args.includes('--activate');

  const [enums, filters, sourceTypes, sourceMapData, overrides, eventOverridesDoc, editorialPolicy] = await Promise.all([
    loadEnums(), loadFilters(), loadSourceTypes(), loadSourceMap(), loadOverrides(), loadEventOverrides(),
    // C-01 编辑政策（selectionMode 等）；文件缺失按 legacy（纯规则，行为不变）
    fs.readFile(path.join(ROOT, 'data', 'editorial-policy.json'), 'utf8').then(s => JSON.parse(s), () => null)
  ]);
  const sourceMap = sourceMapData.byName;
  // 事件级人工约束（B-02）：跨日 articleId 级 mustLink/cannotLink，注入合并判定
  const eventLinks = toLinks(eventOverridesDoc);

  let now = new Date();
  let rawItems = [];
  let sourcesTotal = 0;
  let sourcesSucceeded = 0;

  if (replay) {
    const dates = replayDate ? [replayDate] : (await fs.readdir(path.join(ROOT, 'samples', 'daily'))).filter(f => f.endsWith('.json')).map(f => f.replace('.json', '')).sort();
    for (const d of dates) {
      const replayData = await loadReplayItems(d);
      const items = replayData.items;
      const date = d;
      // 优先使用快照自己的生成时间，确保发布时间晚于中午的条目不会被误判为未来。
      const replayNow = resolveReplayNow(d, replayData.generatedAt);
      console.log(`\n===== 回放 ${date} =====`);
      const { daily, featured, stats } = await processItems(items, {
        date, now: replayNow, filters, enums, sourceTypes, sourceMap,
        overridesForDate: overrides.byDate?.[date],
        globalHiddenIds: overrides.globalHiddenIds || [],
        eventLinks,
        sourcesTotal, sourcesSucceeded,
        editorialPolicy
      });
      await logStats(date, stats, daily, featured);
      const outDir = path.join(ROOT, 'feeds', 'dry-run', date);
      await fs.mkdir(outDir, { recursive: true });
      await fs.writeFile(path.join(outDir, 'daily.json'), JSON.stringify(daily, null, 2) + '\n');
      await fs.writeFile(path.join(outDir, 'featured.json'), JSON.stringify(featured, null, 2) + '\n');
      const v1 = await validateDailyV2(daily, enums);
      const vf = await validateFeatured(featured, daily, enums);
      console.log(`  校验 daily: ${v1.valid ? '✅' : '❌ ' + v1.errors.join('; ')} | featured: ${vf.valid ? '✅' : '❌ ' + vf.errors.join('; ')}`);
      if (v1.warnings.length) console.log(`  警告: ${v1.warnings.join('; ')}`);
    }
    console.log('\n回放完成（dry-run 输出见 feeds/dry-run/）。');
    return;
  }

  // ---- 线上抓取 ----
  const data = await loadSources();
  // 页面型信源（fetchType:'page' 标记，见 data/sources.json 的「电力设备 / SST·PCS」分类）
  // 通过 Jina 页面解析纳入采集。注意：会增加每次构建的抓取时长与 Jina 限流压力，
  // 新增页面源时按需维护 fetchType:'page' 标记，不要给普通无 RSS 源随意打标。
  const feeds = collectFeeds(data, { includePages: true });
  console.log(`发现 ${feeds.length} 个 RSS 源`);
  const fetched = await fetchAllFeeds(feeds);
  rawItems = fetched.items;
  sourcesTotal = fetched.total;
  sourcesSucceeded = fetched.succeeded;

  // 微信公众号文章种子（feeds/wechat-articles.json，可选）：抓未抓取的文章注入 items 流
  const seed = await loadWechatSeeds();
  if (seed.articles?.length) {
    const seedItems = await fetchWechatSeeds(seed);
    if (seedItems.length) rawItems.push(...seedItems);
  }

  // 翻译英文标题（中文标题自动跳过）
  const tr = await translateTitles(rawItems);
  console.log(`翻译: 成功 ${tr.translated} / 跳过 ${tr.skipped} / 失败 ${tr.failed} / 专有名词 ${tr.identity} 条`);

  const date = toISODate(now);
  console.log(`\n===== 生成 ${date} =====`);

  // 跨日曝光记忆：读最近上榜事件的 URL 指纹历史（缺失/损坏按无历史处理）。
  // 近 enums.exposureDays（默认 3）天上过精选/热点榜的事件：精选靠后/仅回填，
  // 热点榜按天龄衰减软惩罚（见 lib/exposure.mjs 头注）。dry-run 只预览不写回。
  const exposureDays = enums.exposureDays ?? 3;
  let exposureHistory = { exposed: {} };
  try {
    const rawHistory = JSON.parse(await fs.readFile(EXPOSURE_HISTORY_PATH, 'utf8'));
    if (rawHistory && typeof rawHistory.exposed === 'object' && rawHistory.exposed) exposureHistory = rawHistory;
  } catch { /* 首次运行或文件损坏：按无历史处理 */ }
  const exposedUrls = exposedUrlSet(exposureHistory, date, exposureDays);
  const exposedAges = exposedUrlAgeMap(exposureHistory, date, exposureDays);
  if (exposedUrls.size) console.log(`曝光记忆: 近 ${exposureDays} 天已上榜 URL ${exposedUrls.size} 条（精选靠后/回填，热点软惩罚）`);

  // 原始输入快照（阶段 A，AIHOT_IMPLEMENTATION_PLAN §4）：CI 设 RAW_SNAPSHOT_DIR 后
  // 把「管线真实输入」（翻译+种子注入后的 rawItems）连同当日跨日状态 gzip 落盘，
  // 为未来基线积累 V2 时代日期——线上构建从不持久化原始输入，事后无法补齐。
  // 快照在 processItems 之前、抓取/翻译之后，回放侧读 samples/raw/<date>/。
  if (process.env.RAW_SNAPSHOT_DIR) {
    await writeRawSnapshot(process.env.RAW_SNAPSHOT_DIR, { date, rawItems, exposureHistory, wechatSeeds: seed });
    console.log(`原始输入快照: ${path.join(process.env.RAW_SNAPSHOT_DIR, date)}/`);
  }

  const { daily, featured, stats } = await processItems(rawItems, {
    date, now, filters, enums, sourceTypes, sourceMap,
    overridesForDate: overrides.byDate?.[date],
    globalHiddenIds: overrides.globalHiddenIds || [],
    eventLinks,
    sourcesTotal, sourcesSucceeded,
    exposedUrls,
    exposedAges,
    editorialPolicy
  });
  await logStats(date, stats, daily, featured);

  // 空结果保护：抓取/过滤全空时保留既有数据，避免用空日报覆盖线上（如全部 RSS 源临时失败）
  ensureNonEmptyBuild(stats, { dryRun });

  // 双语全文翻译（仅正式构建、仅热点榜+精选中的英文文章；失败不阻断日报）
  if (!dryRun && process.env.ARTICLE_TRANSLATE !== 'off') {
    try {
      const trArt = await translateSelectedArticles(featured, daily);
      if (trArt.targeted > 0) {
        console.log(
          `双语译文: 目标 ${trArt.targeted} 篇 → 全文 ${trArt.translated} / 节选 ${trArt.partial} / 摘要 ${trArt.excerptOnly} / 复用 ${trArt.reused} / 失败 ${trArt.failed}` +
          (trArt.budgetExhausted ? '（触发预算止损）' : '') +
          (trArt.pruned ? `（清理过期 ${trArt.pruned} 篇）` : '')
        );
      }
    } catch (e) {
      console.warn(`双语译文生成异常（已降级直链原文）：${e?.message || e}`);
    }
  }

  // 校验
  const v1 = await validateDailyV2(daily, enums);
  const vf = await validateFeatured(featured, daily, enums);
  if (!v1.valid || !vf.valid) {
    console.error('校验失败：');
    if (!v1.valid) v1.errors.forEach(e => console.error('  daily: ' + e));
    if (!vf.valid) vf.errors.forEach(e => console.error('  featured: ' + e));
    process.exit(1);
  }
  if (v1.warnings.length) v1.warnings.forEach(w => console.warn('  [警告] ' + w));

  if (dryRun) {
    const outDir = path.join(ROOT, 'feeds', 'dry-run', date);
    await fs.mkdir(outDir, { recursive: true });
    await fs.writeFile(path.join(outDir, 'daily.json'), JSON.stringify(daily, null, 2) + '\n');
    await fs.writeFile(path.join(outDir, 'featured.json'), JSON.stringify(featured, null, 2) + '\n');
    console.log('--dry-run：已写入 feeds/dry-run/，未覆盖正式文件。');
    return;
  }

  // 正式写入（原子替换）
  if (activate) {
    await atomicWrite(path.join(ROOT, 'feeds', 'daily.json'), daily, (d) => validateDailyV2(d, enums));
    console.log('✅ 已激活 feeds/daily.json（V2）');
  } else {
    await atomicWrite(path.join(ROOT, 'feeds', 'daily-v2.json'), daily, (d) => validateDailyV2(d, enums));
    console.log('✅ 已写入 feeds/daily-v2.json（V2 暂存，--activate 覆盖 daily.json）');
  }
  // daily 先落盘；若 featured 随后写入失败，前端会识别日期不一致并显示明确错误，
  // 避免新 featured 引用尚未落盘的事件 ID。
  await atomicWrite(path.join(ROOT, 'feeds', 'featured.json'), featured, (d) => validateFeatured(d, daily, enums));
  console.log('✅ 已写入 feeds/featured.json');

  // 曝光记忆落盘：按最终榜单（人工覆盖之后）记录——被隐藏的不记、人工置顶的也记。
  // 走到这里说明校验已通过、构建确实发布，校验失败的路径不会污染历史。
  const byId = new Map(daily.items.map(it => [it.id, it]));
  const listedIds = [...new Set([...(featured.hotEventIds || []), ...(featured.featuredEventIds || [])])];
  const listedEvents = listedIds.map(id => byId.get(id)).filter(Boolean);
  const updatedHistory = pruneExposure(recordExposure(exposureHistory, listedEvents, date), date, exposureDays);
  await atomicWrite(EXPOSURE_HISTORY_PATH, updatedHistory,
    (h) => Promise.resolve({ valid: !!(h && typeof h.exposed === 'object' && h.exposed), errors: [] }));
  console.log(`✅ 已更新曝光历史（共 ${Object.keys(updatedHistory.exposed).length} 条 URL，窗口 ${exposureDays} 天）`);
}

async function logStats(date, stats, daily, featured) {
  console.log(`  原始 ${stats.raw} → 过期 ${stats.staleFiltered} → 去重 ${stats.duplicatesRemoved} → 过滤 ${stats.filteredOut} → 事件 ${stats.events}（精选 ${stats.featured}，热点 ${stats.hot ?? 0}）`);
  console.log(`  今日观察 ${featured.observations.length} 条：${featured.observations.join(' | ').slice(0, 120)}`);
  if (stats.overrideErrors) console.log(`  [覆盖] ${stats.overrideErrors} 条错误被记录`);
}

// 仅直接执行时才运行（被测试 import 时不应触发抓取/写盘）
const __filename = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename)) {
  main().catch(err => {
    console.error(err);
    process.exit(1);
  });
}
