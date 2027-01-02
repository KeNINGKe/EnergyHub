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
const LLM_TIMEOUT_MS = 120_000;
const ARTICLE_SCHEMA_VERSION = 1;
const DEFAULT_CONCURRENCY = 3;
const DEFAULT_KEEP_DAYS = 30;
const MIN_TRANSLATED_RATIO = 0.8;

const BLOCK_TAGS = new Set(['p', 'h2', 'h3', 'h4', 'li', 'blockquote']);
const CONTAINER_RE = /^(p|h[1-6]|li|blockquote|ul|ol|div|section|article|table|figure|pre)$/i;
const MAX_TABLE_ROWS = 60;
const MAX_IMAGES_PER_ARTICLE = 10;
const NON_ARTICLE_IMG_RE = /(?:logo|icon|avatar|gravatar|favicon|sprite|badge|pixel|spacer|tracking|doubleclick|googlesyndication|1x1|blank\.gif|\.svg(?:$|\?))/i;
const AUTH_PATH = /(?:^|\/)(?:login|log-in|log_in|signin|sign-in|sign_in|register|signup|sign-up|sign_up|authorize|oauth2?|sso|auth|wp-login(?:\.php)?)(?:\/|$|\.(?:php|aspx?|html?|jsp))/i;
const NOISE_CLASS_RE = /\b(newsletter|signup|sign-up|subscribe|related|recommend|comment|share|social|promo|affiliate|advert|ad-slot|sidebar|author-bio|breadcrumb|pagination|tag-list|cookie|consent)\b/i;
const NOISE_TEXT_RE = /^(when you purchase through links on our site|stay on the cutting edge|get .* newsletter|sign up for .* newsletter|subscribe to get the latest|contact me with news and offers|receive email from us|follow .* on google news|download the .* app|ftc:\s*we use income earning|this content is protected by copyright|read more:|also read:|related articles?|advertisement|sponsored content)|straight to your inbox\.?$/i;

// 拦截反爬/人机验证页（HTTP 200 或 Jina 抓回的 Anubis / Cloudflare / WAF 验证与排障提示，不能当新闻翻译）
const BOT_CHALLENGE_RE = /(?:measure against bots|anubis requires the use of modern javascript|checking if the site connection is secure|verify you are human|enable javascript and cookies to continue|please enable cookies|just a moment\.\.\.|attention required!\s*\|\s*cloudflare|ddos protection by cloudflare|cloudflare.{0,40}troubleshoot|disable browser extensions|performance\s*&\s*security by cloudflare|sorry,\s*you have been blocked|please complete the security check|ray id:\s*[0-9a-f]+)/i;

export function isBotChallengeText(text) {
  const s = String(text || '');
  return s.length < 4000 && BOT_CHALLENGE_RE.test(s);
}

// 借鉴 AIHOT sanitize.ts TRAILING_CHROME：只从文章末尾逐块剥离无句号的导流/推荐/订阅尾块
const TRAILING_CHROME_RE = [
  /^topics$/i,
  /^tags?$/i,
  /^latest in [\p{L}\s&-]{1,30}$/iu,
  /^latest (?:news|stories)$/i,
  /^most (?:popular|read)$/i,
  /^related (?:articles|posts|stories|content|reading|coverage)$/i,
  /^more (?:stories|articles|news)$/i,
  /^(?:keep reading|read next|up next)$/i,
  /^(?:you (?:might|may) also like|recommended(?: for you)?)$/i,
  /^(?:subscribe|sign up)\b.{0,80}$/i,
  /^share (?:this|on)\b.{0,40}$/i,
  /^follow us\b.{0,40}$/i,
  /^advertisement$/i,
  /^[←<-]\s*back to (?:all )?news$/i,
  /^open free account$/i,
  /^view .{1,40}['’]s profile$/i,
  /^©\s*.{1,60}$/,
  /^next story\b/i,
  /^(?:增值电信业务经营许可证|.*(?:ICP备|公网安备)).{0,80}$/,
  /^[\p{Emoji}\s]*explore related coverage$/iu,
];
const AUTHOR_WORD_RE = /^(?:authors?|byline|dateline|writtenby)$/;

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
  if (['pre', 'code', 'script', 'style', 'nav', 'aside', 'footer', 'header', 'form', 'noscript', 'svg', 'iframe', 'button', 'template', 'textarea', 'select'].includes(tag)) {
    return true;
  }
  if (node?.hasAttribute?.('hidden')) return true;
  // aria-hidden="true" 只跳过非正文容器（如装饰图标/菜单）；部分媒体（如 Tom's Hardware）会给正文 <p class="kiosq-b"> 标 aria-hidden
  if (!BLOCK_TAGS.has(tag) && node?.getAttribute?.('aria-hidden') === 'true') return true;
  const style = String(node?.getAttribute?.('style') || '').replace(/\s+/g, '').toLowerCase();
  if (/(?:^|;)(?:display:none|visibility:hidden)(?:;|$)/.test(style)) return true;
  const cls = String(node?.getAttribute?.('class') || '');
  const id = String(node?.getAttribute?.('id') || '');
  if (NOISE_CLASS_RE.test(cls) || NOISE_CLASS_RE.test(id)) return true;
  // 借鉴 AIHOT readable.ts dropAuthorCards：正文流里的短作者名片块（<1000 字）不入正文
  const words = `${cls} ${id}`.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/);
  if (tag !== 'p' && words.some(w => AUTHOR_WORD_RE.test(w)) && cleanText(node?.textContent).length < 1000) {
    return true;
  }
  return false;
}

/** 借鉴 AIHOT sanitize.ts trimTrailingChrome：从末尾逐块剥离非句子的导流/推荐/订阅块。 */
export function trimTrailingChrome(blocks) {
  const out = [...blocks];
  while (out.length > 1) {
    const last = out[out.length - 1];
    if (last?.type === 'table' || last?.type === 'img') break;
    const t = cleanText(last?.text);
    if (!t) { out.pop(); continue; }
    const endsWithStop = /[.。!！?？:：]$/.test(t);
    if (!endsWithStop && TRAILING_CHROME_RE.some(re => re.test(t))) {
      out.pop();
      continue;
    }
    break;
  }
  return out;
}

function resolveAbsUrl(raw, baseUrl) {
  const s = String(raw || '').trim();
  if (!s || /^data:/i.test(s)) return '';
  try {
    const u = new URL(s, baseUrl);
    return (u.protocol === 'http:' || u.protocol === 'https:') ? u.href : '';
  } catch {
    return '';
  }
}

function extractTableBlock(tableNode) {
  const trNodes = Array.from(tableNode.querySelectorAll('tr'));
  if (trNodes.length < 2) return null;
  const parsedRows = [];
  for (const tr of trNodes) {
    const cells = Array.from(tr.querySelectorAll('th, td')).map(c => cleanText(c.textContent));
    if (cells.length >= 2 && cells.some(Boolean)) parsedRows.push(cells);
  }
  if (parsedRows.length < 2) return null;
  const headers = parsedRows[0];
  const dataRows = parsedRows.slice(1, 1 + MAX_TABLE_ROWS);
  const truncated = parsedRows.length - 1 > MAX_TABLE_ROWS;
  return {
    type: 'table',
    headers,
    rows: dataRows,
    truncated,
    text: headers.join(' | '),
  };
}

function extractImageBlock(imgNode, baseUrl) {
  const raw = imgNode.getAttribute('data-src')
    || imgNode.getAttribute('data-lazy-src')
    || imgNode.getAttribute('data-original')
    || imgNode.getAttribute('src')
    || '';
  const src = resolveAbsUrl(raw, baseUrl);
  if (!src || NON_ARTICLE_IMG_RE.test(src)) return null;
  const w = Number(imgNode.getAttribute('width') || 0);
  const h = Number(imgNode.getAttribute('height') || 0);
  if ((w > 0 && w < 140) || (h > 0 && h < 80)) return null;
  const alt = cleanText(imgNode.getAttribute('alt') || '');
  return { type: 'img', src, alt, text: '' };
}

function collectBlocksFromRoot(root, baseUrl = 'https://example.com') {
  if (!root) return [];
  const blocks = [];
  const seen = new Set();
  const seenImgs = new Set();
  let imgCount = 0;
  const walk = (node, depth = 0) => {
    if (!node || node.nodeType !== 1) return;
    if (depth > 0 && isNoiseNode(node)) return;
    const tag = String(node.tagName || '').toLowerCase();

    if (tag === 'table') {
      const tb = extractTableBlock(node);
      if (tb) {
        const key = `table:${tb.headers.join('|')}:${tb.rows.length}`;
        if (!seen.has(key)) {
          seen.add(key);
          blocks.push(tb);
        }
      }
      return;
    }

    if (tag === 'img') {
      if (imgCount < MAX_IMAGES_PER_ARTICLE) {
        const im = extractImageBlock(node, baseUrl);
        if (im && !seenImgs.has(im.src)) {
          seenImgs.add(im.src);
          imgCount++;
          blocks.push(im);
        }
      }
      return;
    }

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
  return blocks.reduce((sum, b) => {
    if (b.type === 'table') {
      const rowChars = (b.rows || []).reduce((rs, r) => rs + r.join(' ').length, 0);
      return sum + (b.headers || []).join(' ').length + rowChars;
    }
    return sum + (b.text || '').length;
  }, 0);
}

/** 从清洗后的 HTML 文本中提取有序语义段落块（Readability + 语义正文容器防截断兜底，含表格与配图）。 */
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
      readabilityBlocks = collectBlocksFromRoot(frag.body, url);
    }
  } catch { /* ignore */ }

  // 现代媒体站（如 Tom's Hardware / Future plc）常在第二段后插入 newsletter/广告块，
  // 数据追踪页（如 ElectricChoice）常把核心表格放在无 <article> 包裹的正文容器中。
  // 同时对语义正文容器直提一份，若明显更完整则择优使用。
  let semanticBlocks = [];
  try {
    const { document: doc2 } = parseHTML(html);
    const selectors = ['#article-body', '[itemprop="articleBody"]', '.article-body', '.article__body', '.entry-content', '.post-content', 'article', 'main'];
    for (const sel of selectors) {
      const el = doc2.querySelector(sel);
      if (!el) continue;
      const cand = collectBlocksFromRoot(el, url);
      if (blocksCharLen(cand) > blocksCharLen(semanticBlocks)) semanticBlocks = cand;
    }
    // 兜底：若页面无标准语义容器（如独立数据追踪页）但 body 含大型数据表，则从 body 提取并与 Readability 对比
    if (!semanticBlocks.length && doc2.querySelectorAll('table tr').length >= 10) {
      semanticBlocks = collectBlocksFromRoot(doc2.body, url);
    }
  } catch { /* ignore */ }

  const rLen = blocksCharLen(readabilityBlocks);
  const sLen = blocksCharLen(semanticBlocks);
  const chosen = (sLen >= 600 && sLen >= rLen * 1.5)
    ? semanticBlocks
    : (readabilityBlocks.length ? readabilityBlocks : semanticBlocks);
  return trimTrailingChrome(chosen);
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
  return trimTrailingChrome(blocks);
}

/** 截断超出 MAX_BODY_CHARS 的段落列表，防止超长文耗尽预算。 */
export function capBlocks(blocks, maxChars = MAX_BODY_CHARS) {
  const out = [];
  let chars = 0;
  let truncated = false;
  for (const b of blocks) {
    const len = b.type === 'img' ? 0 : (b.text || '').length;
    if (chars + len > maxChars && out.length > 0) {
      truncated = true;
      break;
    }
    out.push(b);
    chars += len;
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
        if (totalChars >= MIN_BODY_CHARS && !isBotChallengeText(blocks.map(b => b.text).join(' '))) {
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
        if (totalChars >= MIN_BODY_CHARS && !isBotChallengeText(blocks.map(b => b.text).join(' '))) {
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

const EXTRACTOR_VERSION = 'v6';
const PROMPT_VERSION = `${sha256String(buildTranslatePrompt(['sample'], { titleEn: 't' })).slice(0, 12)}-${EXTRACTOR_VERSION}`;

/** 检测模型是否偷懒把长英文段落原样照抄返回（视为未翻译，交补译兜底）。 */
function isEchoedEnglish(en, zh) {
  const a = cleanText(en);
  const b = cleanText(zh);
  if (!b) return true;
  if (isMostlyChinese(a)) return false;
  const latinLen = (a.match(/[a-zA-Z]/g) || []).length;
  return latinLen >= 25 && a.toLowerCase() === b.toLowerCase();
}

async function callTranslateBatch(segments, meta, opts = {}) {
  const cfg = opts.cfg || fallbackConfig();
  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  const prompt = opts.useRetryPrompt
    ? buildTranslateRetryPrompt(segments, meta)
    : buildTranslatePrompt(segments, meta);
  const charsTotal = segments.reduce((s, x) => s + x.length, 0);
  // 借鉴 AIHOT translate.ts：按输入长度动态给足 max_tokens（兼顾思维链模型余量）
  const maxTokens = Math.min(8000, Math.ceil(charsTotal * 1.5) + 1200);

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
              max_tokens: maxTokens,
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

/**
 * 逐批翻译全部段落（全面对齐 AIHOT translate.ts 容错机制）：
 *   1. 先探针式执行第 0 批：若首批连二分拆批后都彻底失败，直接中止本文不浪费后续并发调用；
 *   2. 其余批次小并发（2）执行，单批失败自动二分拆批（8→4→2）重译；
 *   3. 检出空译文或原样照抄长英文的段落，统一收集后做第二轮定向补译（保守重试提示词）。
 */
export async function translateBlocks(blocks, event, opts = {}) {
  // 仅把需要翻译的文本块送入模型（img 透传；table 仅翻译表头行以保数据零误差）
  const translatable = [];
  const blockToTransIdx = new Map();
  blocks.forEach((b, i) => {
    if (b.type === 'img') return;
    if (b.type === 'table') {
      const headerLine = (b.headers || []).join(' | ');
      if (headerLine) {
        blockToTransIdx.set(i, translatable.length);
        translatable.push({ type: 'table', text: headerLine });
      }
      return;
    }
    blockToTransIdx.set(i, translatable.length);
    translatable.push(b);
  });

  const batches = batchBlocks(translatable, opts.batchChars ?? BATCH_CHARS, opts.maxPerBatch ?? MAX_BLOCKS_PER_BATCH);
  const zhByIdx = new Array(translatable.length).fill('');
  let translatedBatches = 0;
  let cachedBatches = 0;
  let budgetExhausted = false;

  // 计算每批对应的起始索引，保证并发写回原顺序
  const indexedBatches = [];
  let offset = 0;
  for (const batch of batches) {
    indexedBatches.push({ start: offset, batch });
    offset += batch.length;
  }

  const translateChunk = async (startIdx, chunk, depth = 0, extraOpts = {}) => {
    if (budgetExhausted) return false;
    if (chunk.every(b => isMostlyChinese(b.text))) {
      for (let i = 0; i < chunk.length; i++) zhByIdx[startIdx + i] = chunk[i].text;
      return true;
    }
    try {
      const { translated, fromCache } = await callTranslateBatch(
        chunk.map(b => b.text),
        { titleEn: event.originalTitle || event.title },
        { ...opts, ...extraOpts },
      );
      let allClean = true;
      for (let i = 0; i < chunk.length; i++) {
        const candidate = translated[i] || '';
        if (isEchoedEnglish(chunk[i].text, candidate)) {
          zhByIdx[startIdx + i] = '';
          allClean = false;
        } else {
          zhByIdx[startIdx + i] = candidate;
        }
      }
      if (fromCache) cachedBatches++;
      return allClean;
    } catch (e) {
      if (e?.budgetExhausted) {
        budgetExhausted = true;
        return false;
      }
      if (chunk.length > 1 && depth < 2) {
        const mid = Math.ceil(chunk.length / 2);
        const ok1 = await translateChunk(startIdx, chunk.slice(0, mid), depth + 1, extraOpts);
        const ok2 = await translateChunk(startIdx + mid, chunk.slice(mid), depth + 1, extraOpts);
        return ok1 && ok2;
      }
      return false;
    }
  };

  if (indexedBatches.length) {
    // 探针第 0 批：确认网关/模型可用再发后续批次
    const b0 = indexedBatches[0];
    const ok0 = await translateChunk(b0.start, b0.batch, 0);
    const anyB0Done = b0.batch.some((_, i) => Boolean(zhByIdx[b0.start + i]));
    if (ok0) translatedBatches++;

    if (anyB0Done && !budgetExhausted && indexedBatches.length > 1) {
      const rest = indexedBatches.slice(1);
      let cursor = 0;
      const batchConc = Math.min(opts.batchConcurrency ?? 2, rest.length);
      await Promise.all(Array.from({ length: batchConc }, async () => {
        while (cursor < rest.length && !budgetExhausted) {
          const item = rest[cursor++];
          if (await translateChunk(item.start, item.batch, 0)) translatedBatches++;
        }
      }));
    }

    // 第二轮定向补译：收集全部缺失或照抄英文的段落，用保守提示词小批补翻（AIHOT missing pass）
    if (anyB0Done && !budgetExhausted) {
      const missingIdx = [];
      for (let i = 0; i < translatable.length; i++) {
        if (!zhByIdx[i]) missingIdx.push(i);
      }
      if (missingIdx.length > 0 && missingIdx.length <= Math.ceil(translatable.length * 0.5)) {
        for (let p = 0; p < missingIdx.length && !budgetExhausted; p += 2) {
          const sliceIdx = missingIdx.slice(p, p + 2);
          const sliceBlocks = sliceIdx.map(i => translatable[i]);
          try {
            const { translated } = await callTranslateBatch(
              sliceBlocks.map(b => b.text),
              { titleEn: event.originalTitle || event.title },
              { ...opts, useRetryPrompt: true },
            );
            for (let k = 0; k < sliceIdx.length; k++) {
              const cand = translated[k] || '';
              if (!isEchoedEnglish(sliceBlocks[k].text, cand)) {
                zhByIdx[sliceIdx[k]] = cand;
              }
            }
          } catch (e) {
            if (e?.budgetExhausted) budgetExhausted = true;
          }
        }
      }
    }
  }

  const out = blocks.map((b, i) => {
    if (b.type === 'img') {
      return { type: 'img', src: b.src, alt: b.alt || '' };
    }
    const ti = blockToTransIdx.get(i);
    if (b.type === 'table') {
      const rawZh = ti !== undefined ? (zhByIdx[ti] || '') : '';
      const splitZh = rawZh ? rawZh.split(/\s*[|｜]\s*/) : [];
      const headersZh = splitZh.length === b.headers.length ? splitZh : b.headers;
      return {
        type: 'table',
        headersEn: b.headers,
        headersZh,
        rows: b.rows,
        ...(b.truncated ? { truncated: true } : {}),
      };
    }
    return { type: b.type, en: b.text, zh: ti !== undefined ? (zhByIdx[ti] || '') : '' };
  });
  return { blocks: out, translatedBatches, cachedBatches, totalBatches: batches.length, budgetExhausted };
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
        const textOnly = Array.isArray(existing?.blocks)
          ? existing.blocks.filter(b => b?.type !== 'img' && b?.type !== 'table')
          : [];
        const allBlocksTranslated = Array.isArray(existing?.blocks) && existing.blocks.length > 0
          && textOnly.every(b => typeof b?.zh === 'string' && b.zh.trim().length > 0);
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
      const rawBlocks = fetched.blocks;
      const via = fetched.via;
      const truncated = fetched.truncated;

      // 抓不到真实正文（付费墙/强反爬）时不再生成只有一句标题重复的空壳双语页，
      // 直接跳过并保持 hasArticle=false，让钉钉和首页直链原文。
      if (!rawBlocks.length) {
        stats.excerptOnly++;
        continue;
      }

      // 统一把英文原标题捎带进同一批 LLM 翻译（0 额外调用），替代 MyMemory 机翻并统一术语/单位风格
      const titleSrc = cleanText(ev.originalTitle || ev.title || '');
      const needTitleTr = Boolean(titleSrc && !isMostlyChinese(titleSrc));
      const blocksToTranslate = needTitleTr
        ? [{ type: '_title', text: titleSrc }, ...rawBlocks]
        : rawBlocks;

      const tr = await translateBlocks(blocksToTranslate, ev, opts);
      if (tr.budgetExhausted) stats.budgetExhausted = true;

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

      const textBlocks = finalBlocks.filter(b => b.type !== 'img' && b.type !== 'table');
      const translatedBlockCount = textBlocks.filter(b => b.zh && b.zh.trim()).length;
      const translatedRatio = textBlocks.length ? translatedBlockCount / textBlocks.length : 1;
      if ((textBlocks.length > 0 && translatedBlockCount === 0) || translatedRatio < MIN_TRANSLATED_RATIO) {
        stats.failed++;
        continue;
      }

      let status;
      if (truncated || translatedBlockCount < textBlocks.length) status = 'partial';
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
