#!/usr/bin/env node
/**
 * 精选/热点英文文章双语全文翻译（借鉴 AIHOT readable.ts + translate.ts）。
 *
 * 管线位置：build-daily-v2 选出热点榜与精选之后、正式写盘之前执行。
 * 原则：
 *   1. 只译「热点榜 + 科研前 3 + 精选」中的英文文章（每天约 10–15 篇），中文原生跳过；
 *   2. 正文提取两级通道：直接 fetch + @mozilla/readability/linkedom，失败/不足 200 字回退 Jina Reader；
 *   3. 遇到登录墙/付费墙/提取不足 200 字，诚实标记 excerpt_only（仅展示中英摘要 + 原文链接）；
 *   4. 按语义段落数组分批送 OpenAI 兼容网关（复用 fallbackConfig），经 ai-receipts 缓存与额度守卫；
 *   5. 输出单篇静态 JSON 到 feeds/articles/<eventId>.json，供 article.html 上下中英对照阅读。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Readability } from '@mozilla/readability';
import { parseHTML } from 'linkedom';
import { canonicalJson, sha256String } from './digest.mjs';
import { fallbackConfig, fallbackConfigured, fallbackEndpoint } from './jev.mjs';
import { withReceipts, receiptsEnabled, defaultStoreInstance, defaultGuardInstance } from './ai-receipts.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');
export const DEFAULT_ARTICLES_DIR = path.join(ROOT, 'feeds', 'articles');

export const MIN_BODY_CHARS = 200;
export const MAX_BODY_CHARS = 30_000;
const BATCH_CHARS = 3_000;
const MAX_BLOCKS_PER_BATCH = 8;
const FETCH_TIMEOUT_MS = 15_000;
const JINA_TIMEOUT_MS = 20_000;
const LLM_TIMEOUT_MS = 90_000;
const ARTICLE_SCHEMA_VERSION = 1;
const DEFAULT_CONCURRENCY = 3;
const DEFAULT_KEEP_DAYS = 30;
const MIN_TRANSLATED_RATIO = 0.8;

const BLOCK_TAGS = new Set(['p', 'h2', 'h3', 'h4', 'li', 'blockquote']);
const CONTAINER_RE = /^(p|h[1-6]|li|blockquote|ul|ol|div|section|article|table|figure|pre)$/i;
const AUTH_PATH = /(?:^|\/)(?:login|log-in|log_in|signin|sign-in|sign_in|register|signup|sign-up|sign_up|authorize|oauth2?|sso|auth|wp-login(?:\.php)?)(?:\/|$|\.(?:php|aspx?|html?|jsp))/i;
const NOISE_CLASS_RE = /\b(newsletter|signup|sign-up|subscribe|related|recommend|comment|share|social|promo|affiliate|advert|ad-slot|sidebar|author-bio|breadcrumb|pagination|tag-list|cookie|consent)\b/i;
const NOISE_TEXT_RE = /^(when you purchase through links on our site|stay on the cutting edge|get .* newsletter|sign up for .* newsletter|contact me with news and offers|receive email from us|follow .* on google news|download the .* app|read more:|also read:|related articles?|advertisement|sponsored content)|straight to your inbox\.?$/i;

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

/** 文本是否主要为中文（中文原生新闻跳过全文翻译，保持直达原文）。 */
export function isMostlyChinese(text) {
  const s = String(text || '');
  const cjk = (s.match(/[\u4e00-\u9fff]/g) || []).length;
  const latin = (s.match(/[a-zA-Z]/g) || []).length;
  if (cjk === 0) return false;
  return cjk / (cjk + latin) >= 0.25;
}

/** 目标路径是否像登录/注册页（AIHOT readable.ts 同款路径段判定）。 */
export function isSignInUrl(url) {
  try {
    return AUTH_PATH.test(new URL(url).pathname);
  } catch {
    return false;
  }
}

function cleanText(s) {
  return String(s || '')
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t\r\n]+/g, ' ')
    .trim();
}

function isNoiseNode(node) {
  const tag = String(node?.tagName || '').toLowerCase();
  if (['pre', 'code', 'script', 'style', 'nav', 'aside', 'footer', 'header', 'form', 'noscript', 'svg', 'iframe', 'button'].includes(tag)) {
    return true;
  }
  const cls = String(node?.getAttribute?.('class') || '');
  const id = String(node?.getAttribute?.('id') || '');
  return NOISE_CLASS_RE.test(cls) || NOISE_CLASS_RE.test(id);
}

function collectBlocksFromRoot(root) {
  if (!root) return [];
  const blocks = [];
  const seen = new Set();
  const walk = (node, depth = 0) => {
    if (!node || node.nodeType !== 1) return;
    if (depth > 0 && isNoiseNode(node)) return;
    const tag = String(node.tagName || '').toLowerCase();

    const children = Array.from(node.children || []);
    const hasBlockChild = children.some(c => CONTAINER_RE.test(String(c.tagName || '')));
    if (BLOCK_TAGS.has(tag) && !hasBlockChild) {
      const text = cleanText(node.textContent);
      if (text.length >= 12 && /[a-zA-Z\u4e00-\u9fff]/.test(text) && !NOISE_TEXT_RE.test(text) && !seen.has(text)) {
        seen.add(text);
        blocks.push({ type: tag === 'h4' ? 'h3' : tag, text });
      }
      return;
    }
    for (const c of children) walk(c, depth + 1);
  };
  walk(root, 0);
  return blocks;
}

function blocksCharLen(blocks) {
  return blocks.reduce((sum, b) => sum + b.text.length, 0);
}

/** 从清洗后的 HTML 文本中提取有序语义段落块（Readability + 语义正文容器防截断兜底）。 */
export function extractBlocksFromHtml(html, url = 'https://example.com') {
  if (!html || typeof html !== 'string') return [];

  let readabilityBlocks = [];
  try {
    const { document } = parseHTML(html);
    try {
      if (!document.URL) Object.defineProperty(document, 'documentURI', { value: url, configurable: true });
    } catch { /* ignore */ }
    const parsed = new Readability(document).parse();
    if (parsed?.content) {
      const { document: frag } = parseHTML(`<!doctype html><html><body>${parsed.content}</body></html>`);
      readabilityBlocks = collectBlocksFromRoot(frag.body);
    }
  } catch { /* ignore */ }

  // 现代媒体站（如 Tom's Hardware / Future plc）常在第二段后插入 newsletter/广告块，
  // 导致 Readability 误判截断正文。同时对语义正文容器直提一份，若明显更完整则择优使用。
  let semanticBlocks = [];
  try {
    const { document: doc2 } = parseHTML(html);
    const selectors = ['#article-body', '[itemprop="articleBody"]', '.article-body', '.article__body', '.entry-content', '.post-content', 'article'];
    for (const sel of selectors) {
      const el = doc2.querySelector(sel);
      if (!el) continue;
      const cand = collectBlocksFromRoot(el);
      if (blocksCharLen(cand) > blocksCharLen(semanticBlocks)) semanticBlocks = cand;
    }
  } catch { /* ignore */ }

  const rLen = blocksCharLen(readabilityBlocks);
  const sLen = blocksCharLen(semanticBlocks);
  if (sLen >= 600 && sLen >= rLen * 1.5) return semanticBlocks;
  return readabilityBlocks.length ? readabilityBlocks : semanticBlocks;
}

/** 从 Jina Reader 返回的 Markdown 中解析有序段落块。 */
export function extractBlocksFromMarkdown(md) {
  if (!md || typeof md !== 'string') return [];
  let body = md;
  const marker = body.indexOf('Markdown Content:');
  if (marker !== -1) body = body.slice(marker + 'Markdown Content:'.length);

  const lines = body.split(/\r?\n/);
  const blocks = [];
  const seen = new Set();
  let para = [];

  const flushPara = () => {
    if (!para.length) return;
    const raw = para.join(' ');
    para = [];
    // 剥离 markdown 链接为纯文字，移除纯图片/导航杂项
    const text = cleanText(
      raw
        .replace(/!\[[^\]]*\]\([^)]+\)/g, '')
        .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
        .replace(/[*_`~]/g, '')
    );
    if (text.length >= 20 && /[a-zA-Z\u4e00-\u9fff]/.test(text) && !seen.has(text)) {
      seen.add(text);
      blocks.push({ type: 'p', text });
    }
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) {
      flushPara();
      continue;
    }
    if (/^!\[[^\]]*\]\([^)]+\)$/.test(line) || /^[-=_*]{3,}$/.test(line)) {
      flushPara();
      continue;
    }
    const hm = /^(#{1,4})\s+(.+)$/.exec(line);
    if (hm) {
      flushPara();
      const text = cleanText(hm[2].replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/[*_`]/g, ''));
      if (text.length >= 4 && !seen.has(text)) {
        seen.add(text);
        blocks.push({ type: hm[1].length <= 2 ? 'h2' : 'h3', text });
      }
      continue;
    }
    const bm = /^>\s+(.+)$/.exec(line);
    if (bm) {
      flushPara();
      const text = cleanText(bm[1].replace(/\[([^\]]+)\]\([^)]+\)/g, '$1'));
      if (text.length >= 15 && !seen.has(text)) {
        seen.add(text);
        blocks.push({ type: 'blockquote', text });
      }
      continue;
    }
    const lm = /^[-*+]\s+(.+)$/.exec(line);
    if (lm) {
      flushPara();
      const text = cleanText(lm[1].replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/[*_`]/g, ''));
      if (text.length >= 15 && !seen.has(text)) {
        seen.add(text);
        blocks.push({ type: 'li', text });
      }
      continue;
    }
    para.push(line);
  }
  flushPara();
  return blocks;
}

/** 截断超出 MAX_BODY_CHARS 的段落列表，防止超长文耗尽预算。 */
export function capBlocks(blocks, maxChars = MAX_BODY_CHARS) {
  const out = [];
  let chars = 0;
  let truncated = false;
  for (const b of blocks) {
    if (chars + b.text.length > maxChars && out.length > 0) {
      truncated = true;
      break;
    }
    out.push(b);
    chars += b.text.length;
  }
  return { blocks: out, totalChars: chars, truncated };
}

/** 两级正文抓取：直接 fetch + Readability，失败或不足 200 字回退 Jina Reader。 */
export async function fetchArticleBlocks(url, opts = {}) {
  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  const maxChars = opts.maxChars ?? MAX_BODY_CHARS;
  const useJinaFallback = opts.useJinaFallback !== false;

  // 第一跳：直接抓取 + Readability
  try {
    const res = await fetchImpl(url, {
      headers: {
        'User-Agent': UA,
        'Accept': 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (res.ok && !isSignInUrl(res.url || url)) {
      const ct = String(res.headers?.get?.('content-type') || '');
      if (!ct || /html|xml|text/i.test(ct)) {
        const html = await res.text();
        const rawBlocks = extractBlocksFromHtml(html, res.url || url);
        const { blocks, totalChars, truncated } = capBlocks(rawBlocks, maxChars);
        if (totalChars >= MIN_BODY_CHARS) {
          return { blocks, via: 'readability', truncated };
        }
      }
    }
  } catch { /* 进入 Jina 兜底 */ }

  // 第二跳：Jina Reader 兜底
  if (useJinaFallback) {
    try {
      const jinaUrl = `https://r.jina.ai/${url}`;
      const res = await fetchImpl(jinaUrl, {
        headers: {
          'User-Agent': UA,
          'Accept': 'text/plain,text/markdown;q=0.9,*/*;q=0.8',
        },
        signal: AbortSignal.timeout(JINA_TIMEOUT_MS),
      });
      if (res.ok) {
        const md = await res.text();
        const rawBlocks = extractBlocksFromMarkdown(md);
        const { blocks, totalChars, truncated } = capBlocks(rawBlocks, maxChars);
        if (totalChars >= MIN_BODY_CHARS) {
          return { blocks, via: 'jina', truncated };
        }
      }
    } catch { /* 落入 excerpt_only */ }
  }

  return { blocks: [], via: 'excerpt', truncated: false };
}

/** 构建逐段翻译提示词（借鉴 AIHOT translate-body + 能源/储能/AIDC 术语与单位规范）。 */
export function buildTranslatePrompt(segments, meta = {}) {
  return [
    '你是资深能源、储能与 AI 数据中心行业科技新闻译者。请把下面 JSON 数组中的英文段落逐条翻译成简体中文。',
    meta.titleEn ? `文章原标题（供语境参考，不要额外放进输出数组）：${meta.titleEn}` : '',
    '',
    '要求：',
    '1. 译文要读起来像中文专业能源/科技媒体直接写的稿件：按中文习惯组织语序，长句可以拆开，从句可以前后调整，不逐词对译，不留翻译腔（成串的“的”、生硬的被动句、照搬英文语序）；意思、语气和信息与原文一致，不增删信息，不加解释或译注。',
    `2. 严格按原顺序输出恰好 ${segments.length} 条译文，放在 JSON 的 t 数组里：{"t": ["译文1", "译文2", ...]}，不要输出任何额外文字。`,
    '3. 数字、日期、价格与单位严格照原文，不得增删、四舍五入或臆测；GW、MW、MWh、GWh、kV、VDC、Hz 等电力/储能国际单位统一保留英文符号（不要译成“吉瓦时/兆瓦时”）。',
    '4. 行业术语全篇前后一致：solid-state transformer 译作固态变压器、PCS 译作储能变流器、BESS 译作电池储能系统、grid-forming 译作构网型、CSP 译作光热发电、IPP 译作独立发电商、interconnection 译作并网、hyperscaler 译作超大规模云厂商；公司、产品、项目与人名可保留英文原名。',
    '5. 片段本身已是中文，或只有符号、数字时原样返回。',
    '',
    '【待翻译段落】',
    JSON.stringify({ segments }),
  ].filter(Boolean).join('\n');
}

/** 格式或条数不匹配时的保守重试提示词（借鉴 AIHOT translate-body-retry.md）。 */
export function buildTranslateRetryPrompt(segments, meta = {}) {
  return [
    buildTranslatePrompt(segments, meta),
    '',
    `【重要修正】上一次输出的 JSON 格式非法或译文条数不等于 ${segments.length}。这次宁可贴近原文语序，也要保证严格输出合法 JSON 对象 {"t": [...]}，且数组长度必须恰好为 ${segments.length}，与输入逐条一一对应。`,
  ].join('\n');
}

/** 解析翻译 JSON，要求数组长度与输入严格一致。 */
export function parseTranslateContent(content, expectedLen) {
  const m = String(content || '').match(/\{[\s\S]*\}/);
  if (!m) return null;
  let obj;
  try { obj = JSON.parse(m[0]); } catch { return null; }
  if (!Array.isArray(obj?.t) || obj.t.length !== expectedLen) return null;
  if (!obj.t.every(x => typeof x === 'string')) return null;
  return obj.t.map(s => s.trim());
}

/** 把段落数组按字符上限切分成若干批次。 */
export function batchBlocks(blocks, batchChars = BATCH_CHARS, maxPerBatch = MAX_BLOCKS_PER_BATCH) {
  const batches = [];
  let cur = [];
  let chars = 0;
  for (const b of blocks) {
    if (cur.length && (chars + b.text.length > batchChars || cur.length >= maxPerBatch)) {
      batches.push(cur);
      cur = [];
      chars = 0;
    }
    cur.push(b);
    chars += b.text.length;
  }
  if (cur.length) batches.push(cur);
  return batches;
}

const EXTRACTOR_VERSION = 'v3';
const PROMPT_VERSION = `${sha256String(buildTranslatePrompt(['sample'], { titleEn: 't' })).slice(0, 12)}-${EXTRACTOR_VERSION}`;

async function callTranslateBatch(segments, meta, opts = {}) {
  const cfg = opts.cfg || fallbackConfig();
  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  const prompt = buildTranslatePrompt(segments, meta);

  const doLive = async () => {
    const endpoint = fallbackEndpoint(cfg.baseUrl);
    const sendOnce = async (promptText) => {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const res = await fetchImpl(endpoint, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Authorization': `Bearer ${cfg.apiKey}`,
            },
            body: JSON.stringify({
              model: cfg.model,
              messages: [{ role: 'user', content: promptText }],
              temperature: 0.2,
            }),
            signal: AbortSignal.timeout(opts.timeoutMs ?? LLM_TIMEOUT_MS),
          });
          if (!res.ok) {
            const err = new Error(`HTTP ${res.status}`);
            err.status = res.status;
            throw err;
          }
          const json = await res.json();
          const content = json?.choices?.[0]?.message?.content;
          const usage = json?.usage ? {
            promptTokens: json.usage.prompt_tokens,
            completionTokens: json.usage.completion_tokens,
          } : undefined;
          return { content, usage };
        } catch (e) {
          const retryable = e?.status === 429 || (e?.status >= 500 && e?.status < 600) || e?.name === 'AbortError';
          if (attempt === 0 && retryable) {
            await new Promise(r => setTimeout(r, 1500));
            continue;
          }
          throw e;
        }
      }
    };

    const first = await sendOnce(prompt);
    if (parseTranslateContent(first.content, segments.length)) {
      return { value: first.content, usage: first.usage, respondedBy: 'fallback' };
    }
    // AIHOT translate-body-retry 策略：条数/JSON 校验失败时换保守提示词重试一次
    const retryPrompt = buildTranslateRetryPrompt(segments, meta);
    const second = await sendOnce(retryPrompt);
    const totalUsage = (first.usage || second.usage) ? {
      promptTokens: (first.usage?.promptTokens || 0) + (second.usage?.promptTokens || 0),
      completionTokens: (first.usage?.completionTokens || 0) + (second.usage?.completionTokens || 0),
    } : undefined;
    return { value: second.content, usage: totalUsage, respondedBy: 'fallback' };
  };

  const parse = (raw) => {
    const parsed = parseTranslateContent(raw, segments.length);
    if (!parsed) throw new Error('translate-article 响应格式非法或段落数不匹配');
    return parsed;
  };

  const useReceipts = opts.useReceipts !== undefined ? opts.useReceipts : receiptsEnabled();
  if (useReceipts) {
    const store = opts.store || defaultStoreInstance();
    const guard = opts.guard || defaultGuardInstance();
    const inputHash = sha256String(canonicalJson({ segments })).slice(0, 16);
    const { result, fromCache } = await withReceipts(
      {
        task: 'translate-article',
        provider: 'fallback',
        model: cfg.model,
        promptHash: PROMPT_VERSION,
        configHash: 'v1',
        inputHash,
        store,
        guard,
      },
      doLive,
      parse,
    );
    return { translated: result, fromCache };
  }

  const { value } = await doLive();
  return { translated: parse(value), fromCache: false };
}

/** 逐批翻译全部段落；单批失败时自动二分拆小重译（防长批超时/条数错位），预算耗尽立即止损。 */
export async function translateBlocks(blocks, event, opts = {}) {
  const batches = batchBlocks(blocks, opts.batchChars ?? BATCH_CHARS, opts.maxPerBatch ?? MAX_BLOCKS_PER_BATCH);
  const out = [];
  let translatedBatches = 0;
  let cachedBatches = 0;
  let budgetExhausted = false;
  let totalBatches = batches.length;

  const translateChunk = async (chunk, depth = 0) => {
    if (budgetExhausted) {
      for (const b of chunk) out.push({ type: b.type, en: b.text, zh: '' });
      return false;
    }
    if (chunk.every(b => isMostlyChinese(b.text))) {
      for (const b of chunk) out.push({ type: b.type, en: b.text, zh: b.text });
      return true;
    }
    try {
      const { translated, fromCache } = await callTranslateBatch(
        chunk.map(b => b.text),
        { titleEn: event.originalTitle || event.title },
        opts,
      );
      for (let i = 0; i < chunk.length; i++) {
        out.push({ type: chunk[i].type, en: chunk[i].text, zh: translated[i] || '' });
      }
      if (fromCache) cachedBatches++;
      return true;
    } catch (e) {
      if (e?.budgetExhausted) {
        budgetExhausted = true;
        for (const b of chunk) out.push({ type: b.type, en: b.text, zh: '' });
        return false;
      }
      // 二分拆批兜底：单批超过 1 段且尚未拆到底时，对半拆成两小批分别重译
      if (chunk.length > 1 && depth < 2) {
        const mid = Math.ceil(chunk.length / 2);
        const ok1 = await translateChunk(chunk.slice(0, mid), depth + 1);
        const ok2 = await translateChunk(chunk.slice(mid), depth + 1);
        return ok1 && ok2;
      }
      for (const b of chunk) out.push({ type: b.type, en: b.text, zh: '' });
      return false;
    }
  };

  for (const batch of batches) {
    if (await translateChunk(batch, 0)) translatedBatches++;
  }

  return { blocks: out, translatedBatches, cachedBatches, totalBatches, budgetExhausted };
}

/** 选出需要生成双语页的英文事件（热点榜 5 + 科研前 3 + 精选 12，去重）。 */
export function selectArticleTargets(featured, daily) {
  const items = daily?.items || [];
  const byId = new Map(items.map(it => [it.id, it]));
  const hotIds = (Array.isArray(featured?.hotEventIds) && featured.hotEventIds.length)
    ? featured.hotEventIds.slice(0, 5)
    : (featured?.featuredEventIds || []).slice(0, 5);
  const hotSet = new Set(hotIds);
  const researchIds = items
    .filter(it => it.research === true && !hotSet.has(it.id))
    .sort((a, b) => (b.importance || 0) - (a.importance || 0))
    .slice(0, 3)
    .map(it => it.id);
  const featuredIds = Array.isArray(featured?.featuredEventIds) ? featured.featuredEventIds : [];

  const orderedIds = [...new Set([...hotIds, ...researchIds, ...featuredIds])];
  return orderedIds
    .map(id => byId.get(id))
    .filter(ev => {
      if (!ev || !ev.url || ev.wechat === true) return false;
      const orig = ev.originalTitle || ev.title || '';
      if (isMostlyChinese(orig)) return false;
      return true;
    });
}

async function writeAtomicJson(file, data) {
  const tmp = `${file}.${crypto.randomUUID()}.tmp`;
  await fs.mkdir(path.dirname(file), { recursive: true });
  const text = JSON.stringify(data, null, 2) + '\n';
  await fs.writeFile(tmp, text, 'utf8');
  try {
    await fs.rename(tmp, file);
  } catch (e) {
    await fs.writeFile(file, text, 'utf8');
    await fs.unlink(tmp).catch(() => {});
  }
}

/** 滚动清理超过 keepDays 天的双语文章 JSON，防 feeds/articles/ 无限增长。 */
export async function pruneArticles(articlesDir = DEFAULT_ARTICLES_DIR, keepDays = DEFAULT_KEEP_DAYS, todayStr = new Date().toISOString().slice(0, 10)) {
  const removed = [];
  let files;
  try {
    files = await fs.readdir(articlesDir);
  } catch (e) {
    if (e?.code === 'ENOENT') return removed;
    throw e;
  }
  const todayMs = new Date(`${todayStr}T00:00:00Z`).getTime();
  for (const f of files) {
    if (!f.endsWith('.json')) continue;
    const full = path.join(articlesDir, f);
    let dateStr = null;
    try {
      const doc = JSON.parse(await fs.readFile(full, 'utf8'));
      if (typeof doc?.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(doc.date)) dateStr = doc.date;
    } catch { /* 损坏文件按 mtime 判 */ }
    let ageDays;
    if (dateStr) {
      ageDays = Math.round((todayMs - new Date(`${dateStr}T00:00:00Z`).getTime()) / 86400e3);
    } else {
      const st = await fs.stat(full).catch(() => null);
      ageDays = st ? Math.round((todayMs - st.mtimeMs) / 86400e3) : 0;
    }
    if (Number.isFinite(ageDays) && ageDays >= keepDays) {
      await fs.unlink(full).catch(() => {});
      removed.push(f);
    }
  }
  return removed;
}

/**
 * 为当日热点榜 + 精选英文事件生成静态双语文章页数据（feeds/articles/<id>.json），
 * 并在 daily.items 对应条目上标记 hasArticle = true。
 */
export async function translateSelectedArticles(featured, daily, opts = {}) {
  const articlesDir = opts.articlesDir || DEFAULT_ARTICLES_DIR;
  const date = featured?.date || daily?.date || new Date().toISOString().slice(0, 10);
  const concurrency = opts.concurrency ?? DEFAULT_CONCURRENCY;
  const keepDays = opts.keepDays ?? DEFAULT_KEEP_DAYS;
  const targets = selectArticleTargets(featured, daily);

  const stats = {
    targeted: targets.length,
    translated: 0,
    partial: 0,
    excerptOnly: 0,
    reused: 0,
    failed: 0,
    budgetExhausted: false,
    pruned: 0,
  };

  if (!targets.length) return stats;
  if (!opts.cfg && !fallbackConfigured()) return stats;

  await fs.mkdir(articlesDir, { recursive: true });

  let cursor = 0;
  const worker = async () => {
    while (cursor < targets.length) {
      const ev = targets[cursor++];
      const outPath = path.join(articlesDir, `${ev.id}.json`);

      // 已有同 URL 且同版本的完整双语缓存文件才复用（存在空译文段落的坏 partial 不复用，强制重译）
      try {
        const existing = JSON.parse(await fs.readFile(outPath, 'utf8'));
        const allBlocksTranslated = Array.isArray(existing?.blocks) && existing.blocks.length > 0
          && existing.blocks.every(b => typeof b?.zh === 'string' && b.zh.trim().length > 0);
        if (existing?.url === ev.url && existing?.promptVersion === PROMPT_VERSION && allBlocksTranslated && (existing.status === 'translated' || existing.status === 'partial')) {
          if (existing.titleZh && isMostlyChinese(existing.titleZh)) {
            if (!ev.originalTitle) ev.originalTitle = ev.title;
            ev.title = existing.titleZh;
          }
          ev.hasArticle = true;
          stats.reused++;
          continue;
        }
      } catch { /* 不存在或不可读，继续抓取 */ }

      if (stats.budgetExhausted) continue;

      const fetched = await fetchArticleBlocks(ev.url, opts);
      let rawBlocks = fetched.blocks;
      let via = fetched.via;
      let truncated = fetched.truncated;
      let isExcerpt = false;

      if (!rawBlocks.length) {
        const fallbackText = cleanText(ev.summary || '');
        if (!fallbackText) {
          stats.failed++;
          continue;
        }
        rawBlocks = [{ type: 'p', text: fallbackText }];
        via = 'excerpt';
        isExcerpt = true;
      }

      // 统一把英文原标题捎带进同一批 LLM 翻译（0 额外调用），替代 MyMemory 机翻并统一术语/单位风格
      const titleSrc = cleanText(ev.originalTitle || ev.title || '');
      const needTitleTr = Boolean(titleSrc && !isMostlyChinese(titleSrc));
      const blocksToTranslate = needTitleTr
        ? [{ type: '_title', text: titleSrc }, ...rawBlocks]
        : rawBlocks;

      const tr = await translateBlocks(blocksToTranslate, ev, opts);
      if (tr.budgetExhausted) stats.budgetExhausted = true;
      if (tr.translatedBatches === 0) {
        stats.failed++;
        continue;
      }

      let finalBlocks = tr.blocks;
      let titleZh = ev.title || '';
      if (needTitleTr && titleSrc && finalBlocks[0]?.type === '_title') {
        const [titleBlock, ...rest] = finalBlocks;
        finalBlocks = rest;
        if (titleBlock.zh) {
          titleZh = titleBlock.zh;
          if (!ev.originalTitle) ev.originalTitle = ev.title;
          ev.title = titleZh;
        }
      }

      const translatedBlockCount = finalBlocks.filter(b => b.zh && b.zh.trim()).length;
      const translatedRatio = finalBlocks.length ? translatedBlockCount / finalBlocks.length : 0;
      if (translatedBlockCount === 0 || translatedRatio < MIN_TRANSLATED_RATIO) {
        stats.failed++;
        continue;
      }

      let status;
      if (isExcerpt) status = 'excerpt_only';
      else if (truncated || translatedBlockCount < finalBlocks.length) status = 'partial';
      else status = 'translated';

      const doc = {
        schemaVersion: ARTICLE_SCHEMA_VERSION,
        promptVersion: PROMPT_VERSION,
        id: ev.id,
        date,
        generatedAt: new Date().toISOString(),
        status,
        via,
        titleZh,
        titleEn: ev.originalTitle || ev.title || '',
        url: ev.url,
        source: typeof ev.source === 'string' ? { name: ev.source } : (ev.source || {}),
        topic: ev.topic || null,
        publishedAt: ev.publishedAt || null,
        blocks: finalBlocks,
      };
      await writeAtomicJson(outPath, doc);
      ev.hasArticle = true;

      if (status === 'translated') stats.translated++;
      else if (status === 'partial') stats.partial++;
      else stats.excerptOnly++;
    }
  };

  await Promise.all(Array.from({ length: Math.min(concurrency, targets.length) }, () => worker()));

  const pruned = await pruneArticles(articlesDir, keepDays, date);
  stats.pruned = pruned.length;
  return stats;
}
