import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  isMostlyChinese,
  isSignInUrl,
  isBotChallengeText,
  extractBlocksFromHtml,
  extractBlocksFromMarkdown,
  trimTrailingChrome,
  parseTranslateContent,
  selectArticleTargets,
  translateSelectedArticles,
  pruneArticles,
} from '../scripts/lib/translate-article.mjs';
import { buildHotMessage } from '../scripts/lib/dingtalk.mjs';
import { createReceiptStore, createUsageLedger, createBudgetGuard } from '../scripts/lib/ai-receipts.mjs';

async function tempDir() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'translate-article-'));
}

test('isMostlyChinese: 区分中英文文本', () => {
  assert.equal(isMostlyChinese('比亚迪宣布投建 2GWh 储能基地'), true);
  assert.equal(isMostlyChinese('Eaton launches first UL-certified medium-voltage solid-state transformer'), false);
  assert.equal(isMostlyChinese('Tesla Megapack 3.9MWh project in Texas'), false);
});

test('isSignInUrl: 识别登录/注册路径，不误伤普通文章', () => {
  assert.equal(isSignInUrl('https://example.com/login?next=/post'), true);
  assert.equal(isSignInUrl('https://example.com/users/sign_in'), true);
  assert.equal(isSignInUrl('https://example.com/wp-login.php'), true);
  assert.equal(isSignInUrl('https://example.com/news/sso-products-update'), false);
  assert.equal(isSignInUrl('https://example.com/authors/jane-doe'), false);
});

test('isBotChallengeText: 拦截 Anubis/Cloudflare 人机验证页与排障提示，不误杀正常长文', () => {
  assert.equal(isBotChallengeText('This is a measure against bots and malicious requests. Please note that Anubis requires the use of modern JavaScript features.'), true);
  assert.equal(isBotChallengeText('Checking if the site connection is secure. Enable JavaScript and cookies to continue.'), true);
  assert.equal(isBotChallengeText('If the steps above fail, please refer to Cloudflare troubleshooting documentation on how to disable browser extensions.'), true);
  assert.equal(isBotChallengeText('Eaton launched a 13.8 kV solid-state transformer for AI data centers.'), false);
});

test('extractBlocksFromHtml: Readability 提取正文段落与小标题', () => {
  const html = `<!doctype html><html><head><title>Test</title></head><body>
    <header><nav><a href="/">Home</a></nav></header>
    <article>
      <h1>Eaton Launches Medium-Voltage SST</h1>
      <p>Eaton has introduced the industry first UL-certified medium-voltage solid-state transformer designed for AI data centers requiring 800VDC power distribution.</p>
      <h2>Technical Highlights</h2>
      <p>The new 13.8 kV platform delivers 98.5% conversion efficiency while cutting substation footprint by 40 percent compared with legacy iron-core transformers.</p>
      <ul><li>Supports direct 800VDC bus architectures for next-generation GPU racks.</li></ul>
    </article>
  </body></html>`;
  const blocks = extractBlocksFromHtml(html, 'https://example.com/eaton-sst');
  assert.ok(blocks.length >= 3);
  assert.ok(blocks.some(b => b.type === 'p' && /UL-certified medium-voltage/.test(b.text)));
  assert.ok(blocks.some(b => b.type === 'h2' && b.text.includes('Technical Highlights')));
  assert.ok(blocks.some(b => b.type === 'li' && b.text.includes('800VDC')));
});

test('extractBlocksFromHtml: 提取数据表格与配图（不丢弃大表与图表）', () => {
  const html = `<!doctype html><html><body><article>
    <p>Comprehensive tracker of 4,066 U.S. data center facilities and power demand across all 50 states.</p>
    <img src="https://example.com/chart.png" width="800" height="400" alt="US Data Center Load">
    <table>
      <thead><tr><th>State</th><th>Data Centers</th><th>Electricity Consumption</th></tr></thead>
      <tbody>
        <tr><td>Virginia</td><td>558</td><td>24 TWh/yr</td></tr>
        <tr><td>Texas</td><td>492</td><td>17 TWh/yr</td></tr>
      </tbody>
    </table>
  </article></body></html>`;
  const blocks = extractBlocksFromHtml(html, 'https://example.com/datacenters');
  const tb = blocks.find(b => b.type === 'table');
  const im = blocks.find(b => b.type === 'img');
  assert.ok(tb, '应提取出 table 块');
  assert.deepEqual(tb.headers, ['State', 'Data Centers', 'Electricity Consumption']);
  assert.equal(tb.rows.length, 2);
  assert.deepEqual(tb.rows[0], ['Virginia', '558', '24 TWh/yr']);
  assert.ok(im && im.src === 'https://example.com/chart.png', '应保留正文配图');
});

test('extractBlocksFromMarkdown: 解析 Jina Reader 返回正文并去头部元信息', () => {
  const md = [
    'Title: Grid Storage Boom',
    'URL Source: https://example.com/grid',
    'Markdown Content:',
    '## Record Deployments in 2026',
    '',
    'Utility-scale battery energy storage deployments in Texas reached [4.2 GW](https://example.com/data) in Q4, driven by hyperscaler data center loads.',
    '',
    '> "Grid-forming PCS is now mandatory for new interconnections," the operator said.',
    '',
    '- Total pipeline exceeds 18 GWh across ERCOT.',
  ].join('\n');
  const blocks = extractBlocksFromMarkdown(md);
  assert.equal(blocks.length, 4);
  assert.deepEqual(blocks.map(b => b.type), ['h2', 'p', 'blockquote', 'li']);
  assert.match(blocks[1].text, /4\.2 GW/);
  assert.ok(!blocks[1].text.includes('https://example.com/data'));
});

test('parseTranslateContent: 容忍围栏、校验长度匹配', () => {
  const ok = parseTranslateContent('```json\n{"t": ["段落一", "段落二"]}\n```', 2);
  assert.deepEqual(ok, ['段落一', '段落二']);
  assert.equal(parseTranslateContent('{"t": ["只有一段"]}', 2), null);
  assert.equal(parseTranslateContent('not json', 1), null);
});

test('selectArticleTargets: 只选热点+科研+精选中的英文非微信文章', () => {
  const daily = {
    date: '2026-12-31',
    items: [
      { id: 'e1', title: '中文翻译标题', originalTitle: 'Eaton SST launch', url: 'https://a.com/1', importance: 90 },
      { id: 'e2', title: '比亚迪储能项目开工', originalTitle: '比亚迪储能项目开工', url: 'https://b.com/2', importance: 88 },
      { id: 'e3', title: '公众号英文标题', originalTitle: 'WeChat English', url: 'https://mp.weixin.qq.com/s/1', wechat: true, importance: 85 },
      { id: 'e4', title: '科研英文', originalTitle: 'arXiv SST topology paper', url: 'https://arxiv.org/abs/1', research: true, importance: 75 },
      { id: 'e5', title: '长尾英文', originalTitle: 'Long tail English news', url: 'https://c.com/5', importance: 40 },
    ],
  };
  const featured = { date: '2026-12-31', hotEventIds: ['e1', 'e2'], featuredEventIds: ['e1', 'e3'] };
  const targets = selectArticleTargets(featured, daily);
  assert.deepEqual(targets.map(t => t.id), ['e1', 'e4']);
});

test('translateSelectedArticles: 端到端抓取→翻译→写盘→复用缓存 + 付费墙降级', async () => {
  const dir = await tempDir();
  const articlesDir = path.join(dir, 'articles');
  const aiDir = path.join(dir, 'ai');
  const store = createReceiptStore(aiDir);
  const ledger = createUsageLedger(aiDir);
  const guard = createBudgetGuard({ ledger });

  const daily = {
    date: '2026-12-31',
    items: [
      {
        id: 'evt_full',
        title: '伊顿发布固态变压器',
        originalTitle: 'Eaton launches solid-state transformer',
        url: 'https://news.example.com/eaton',
        summary: 'Eaton launched a new SST.',
        source: { name: 'Power News' },
        publishedAt: '2026-12-30T10:00:00Z',
        importance: 90,
      },
      {
        id: 'evt_paywall',
        title: '付费墙文章',
        originalTitle: 'Paywalled BESS forecast',
        url: 'https://paywall.example.com/report',
        summary: 'Global BESS deployments are forecast to hit 120 GWh in 2027.',
        source: { name: 'Paid Media' },
        publishedAt: '2026-12-30T12:00:00Z',
        importance: 85,
      },
    ],
  };
  const featured = { date: '2026-12-31', hotEventIds: ['evt_full', 'evt_paywall'], featuredEventIds: ['evt_full', 'evt_paywall'] };

  let llmCalls = 0;
  let articleFetches = 0;
  const fetchImpl = async (url, init) => {
    const u = String(url);
    if (u.includes('/chat/completions')) {
      llmCalls++;
      const body = JSON.parse(init.body);
      const m = body.messages[0].content.match(/\{"segments":(\[[\s\S]*?\])\}/);
      const segs = JSON.parse(m[1]);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          choices: [{ message: { content: JSON.stringify({ t: segs.map((_, i) => `中文译文段落${i + 1}`) }) } }],
          usage: { prompt_tokens: 100, completion_tokens: 80 },
        }),
      };
    }
    articleFetches++;
    if (u === 'https://news.example.com/eaton') {
      return {
        ok: true,
        url: u,
        headers: { get: () => 'text/html' },
        text: async () => `<!doctype html><html><body><article>
          <p>Eaton has launched its first UL-certified medium-voltage solid-state transformer aimed at hyperscale AI data center power distribution architectures worldwide.</p>
          <p>The modular 13.8 kV system achieves 98.5% efficiency and integrates seamlessly with 800VDC rack-level power shelves and battery energy storage systems.</p>
        </article></body></html>`,
      };
    }
    // 付费墙直接 403
    return { ok: false, status: 403, url: u, headers: { get: () => 'text/html' }, text: async () => 'Forbidden' };
  };

  const cfg = { baseUrl: 'https://llm.example.com/v1', apiKey: 'test-key', model: 'test-model' };
  const s1 = await translateSelectedArticles(featured, daily, {
    articlesDir, cfg, fetchImpl, store, guard, useReceipts: true, useJinaFallback: false,
  });

  assert.equal(s1.targeted, 2);
  assert.equal(s1.translated, 1);
  assert.equal(s1.excerptOnly, 1);
  assert.equal(s1.failed, 0);
  assert.equal(daily.items[0].hasArticle, true);
  // 抓不到真实正文时不再生成空壳双语页，保留直链原文（hasArticle 不为 true）
  assert.equal(Boolean(daily.items[1].hasArticle), false);
  assert.equal(llmCalls, 1);

  const docFull = JSON.parse(await fs.readFile(path.join(articlesDir, 'evt_full.json'), 'utf8'));
  assert.equal(docFull.status, 'translated');
  assert.equal(docFull.blocks.length, 2);
  assert.equal(docFull.titleZh, '中文译文段落1');
  assert.equal(daily.items[0].title, '中文译文段落1');
  assert.equal(docFull.blocks[0].zh, '中文译文段落2');
  assert.match(docFull.blocks[0].en, /UL-certified/);

  const paywallExists = await fs.access(path.join(articlesDir, 'evt_paywall.json')).then(() => true, () => false);
  assert.equal(paywallExists, false, '抓不到正文时不落盘空壳文件');

  // MyMemory 漏翻标题（ev.title 仍是英文）时，顺带用同一批 LLM 补翻并回填 ev.title
  const dailyMissedTitle = {
    date: '2026-12-31',
    items: [{
      id: 'evt_en_title',
      title: 'NRG Energy to build $3.2 billion Texas plant for AI data center',
      originalTitle: 'NRG Energy to build $3.2 billion Texas plant for AI data center',
      url: 'https://news.example.com/eaton',
      summary: 'NRG Energy will invest $3.2 billion.',
      source: { name: 'DC Power Infra' },
      importance: 92,
    }],
  };
  await translateSelectedArticles(
    { date: '2026-12-31', hotEventIds: ['evt_en_title'], featuredEventIds: ['evt_en_title'] },
    dailyMissedTitle,
    { articlesDir, cfg, fetchImpl, store, guard, useReceipts: true, useJinaFallback: false },
  );
  assert.equal(dailyMissedTitle.items[0].title, '中文译文段落1');
  const docTitleFix = JSON.parse(await fs.readFile(path.join(articlesDir, 'evt_en_title.json'), 'utf8'));
  assert.equal(docTitleFix.titleZh, '中文译文段落1');
  assert.equal(docTitleFix.blocks.length, 2);

  // 保守重试：首轮返回段落数不匹配时，用保守提示词重试一次并成功
  let retryCount = 0;
  const retryFetch = async (url, init) => {
    const u = String(url);
    if (u.includes('/chat/completions')) {
      retryCount++;
      const body = JSON.parse(init.body);
      const m = body.messages[0].content.match(/\{"segments":(\[[\s\S]*?\])\}/);
      const segs = JSON.parse(m[1]);
      if (retryCount === 1) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ choices: [{ message: { content: '{"t": ["条数少了"]}' } }] }),
        };
      }
      assert.match(body.messages[0].content, /重要修正/);
      return {
        ok: true,
        status: 200,
        json: async () => ({ choices: [{ message: { content: JSON.stringify({ t: segs.map((_, i) => `重试译文${i + 1}`) }) } }] }),
      };
    }
    return fetchImpl(url, init);
  };
  const dailyRetry = {
    date: '2026-12-31',
    items: [{
      id: 'evt_retry_test',
      title: 'Retry test',
      originalTitle: 'Retry test article',
      url: 'https://news.example.com/eaton',
      source: { name: 'Power News' },
      importance: 90,
    }],
  };
  const sr = await translateSelectedArticles(
    { date: '2026-12-31', hotEventIds: ['evt_retry_test'], featuredEventIds: ['evt_retry_test'] },
    dailyRetry,
    { articlesDir, cfg, fetchImpl: retryFetch, useReceipts: false, useJinaFallback: false },
  );
  assert.equal(retryCount, 2);
  assert.equal(sr.translated, 1);
  assert.equal(dailyRetry.items[0].title, '重试译文1');

  // 二次运行：evt_full 直接复用落盘文件，0 新增文章抓取、0 新增 LLM 调用
  const beforeFetches = articleFetches;
  const beforeLlm = llmCalls;
  const s2 = await translateSelectedArticles(
    { date: '2026-12-31', hotEventIds: ['evt_full'], featuredEventIds: ['evt_full'] },
    daily,
    { articlesDir, cfg, fetchImpl, store, guard, useReceipts: true, useJinaFallback: false },
  );
  assert.equal(s2.reused, 1);
  assert.equal(articleFetches, beforeFetches);
  assert.equal(llmCalls, beforeLlm);

  // 二分拆批兜底：单批 > 2 段时强制失败，拆小后全部成功，不留空译文
  const splitFetch = async (url, init) => {
    const u = String(url);
    if (u.includes('/chat/completions')) {
      const body = JSON.parse(init.body);
      const m = body.messages[0].content.match(/\{"segments":(\[[\s\S]*?\])\}/);
      const segs = JSON.parse(m[1]);
      if (segs.length > 2) {
        return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: 'bad json' } }] }) };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ choices: [{ message: { content: JSON.stringify({ t: segs.map((_, i) => `拆批译文${i + 1}`) }) } }] }),
      };
    }
    return fetchImpl(url, init);
  };
  const dailySplit = {
    date: '2026-12-31',
    items: [{
      id: 'evt_split_test',
      title: 'Split test',
      originalTitle: 'Split test article',
      url: 'https://news.example.com/eaton',
      source: { name: 'Power News' },
      importance: 90,
    }],
  };
  const ss = await translateSelectedArticles(
    { date: '2026-12-31', hotEventIds: ['evt_split_test'], featuredEventIds: ['evt_split_test'] },
    dailySplit,
    { articlesDir, cfg, fetchImpl: splitFetch, useReceipts: false, useJinaFallback: false },
  );
  assert.equal(ss.translated, 1);
  const docSplit = JSON.parse(await fs.readFile(path.join(articlesDir, 'evt_split_test.json'), 'utf8'));
  assert.equal(docSplit.blocks.every(b => b.zh.startsWith('拆批译文')), true);

  // 尾部导流剥离（AIHOT trimTrailingChrome）
  const trimmed = trimTrailingChrome([
    { type: 'p', text: 'Eaton launched a 13.8 kV solid-state transformer.' },
    { type: 'h2', text: 'Related Articles' },
    { type: 'p', text: 'Subscribe for daily energy news' },
    { type: 'p', text: 'Topics' },
  ]);
  assert.equal(trimmed.length, 1);
  assert.match(trimmed[0].text, /13\.8 kV/);

  // 偷懒原样照抄长英文 → 第二轮定向补译修复
  let echoCalls = 0;
  const echoFetch = async (url, init) => {
    const u = String(url);
    if (u.includes('/chat/completions')) {
      echoCalls++;
      const body = JSON.parse(init.body);
      const m = body.messages[0].content.match(/\{"segments":(\[[\s\S]*?\])\}/);
      const segs = JSON.parse(m[1]);
      if (echoCalls === 1) {
        // 第 2 段原样照抄英文
        return {
          ok: true,
          status: 200,
          json: async () => ({ choices: [{ message: { content: JSON.stringify({ t: ['标题译文', segs[1], '第二段正常译文'] }) } }] }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ choices: [{ message: { content: JSON.stringify({ t: segs.map(() => '补译成功段落') }) } }] }),
      };
    }
    return fetchImpl(url, init);
  };
  const dailyEcho = {
    date: '2026-12-31',
    items: [{
      id: 'evt_echo_test',
      title: 'Echo test',
      originalTitle: 'Echo test article',
      url: 'https://news.example.com/eaton',
      source: { name: 'Power News' },
      importance: 90,
    }],
  };
  const se = await translateSelectedArticles(
    { date: '2026-12-31', hotEventIds: ['evt_echo_test'], featuredEventIds: ['evt_echo_test'] },
    dailyEcho,
    { articlesDir, cfg, fetchImpl: echoFetch, useReceipts: false, useJinaFallback: false },
  );
  assert.equal(se.translated, 1);
  assert.equal(echoCalls, 2);
  const docEcho = JSON.parse(await fs.readFile(path.join(articlesDir, 'evt_echo_test.json'), 'utf8'));
  assert.equal(docEcho.blocks[0].zh, '补译成功段落');
  assert.equal(docEcho.blocks[1].zh, '第二段正常译文');
});

test('pruneArticles: 清理超期双语文件、保留近期文件', async () => {
  const dir = await tempDir();
  await fs.writeFile(path.join(dir, 'evt_old.json'), JSON.stringify({ date: '2026-11-20' }));
  await fs.writeFile(path.join(dir, 'evt_new.json'), JSON.stringify({ date: '2026-12-25' }));
  const removed = await pruneArticles(dir, 30, '2026-12-31');
  assert.deepEqual(removed, ['evt_old.json']);
  assert.deepEqual(await fs.readdir(dir), ['evt_new.json']);
});

test('dingtalk buildHotMessage: hasArticle=true 自动指向双语阅读页，其余保留原文链接', () => {
  const featured = { date: '2026-12-31', hotEventIds: ['evt_en', 'evt_zh'] };
  const daily = {
    items: [
      { id: 'evt_en', title: '伊顿发布 SST', url: 'https://orig.example.com/sst', source: { name: 'PEN' }, hasArticle: true },
      { id: 'evt_zh', title: '比亚迪储能签约', url: 'https://cn.example.com/byd', source: { name: '北极星' } },
    ],
  };
  const { text } = buildHotMessage(featured, daily, { siteUrl: 'https://energyhub.example.com/' });
  assert.ok(text.includes('[伊顿发布 SST](https://energyhub.example.com/article.html?id=evt_en)'));
  assert.ok(text.includes('[比亚迪储能签约](https://cn.example.com/byd)'));
});
