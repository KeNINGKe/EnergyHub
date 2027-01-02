const $ = (sel) => document.querySelector(sel);

function escapeHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatDateTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return String(iso);
  return d.toLocaleString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

function statusMeta(status) {
  if (status === 'translated') return { label: '全文双语', cls: 'badge-full', note: '', ctaLabel: '查看原文' };
  if (status === 'partial') return {
    label: '节选双语',
    cls: 'badge-partial',
    note: '原文较长，已翻译前部核心章节；完整内容请点击上方「阅读原文」查看。',
    ctaLabel: '前往原文阅读完整内容 ↗',
  };
  return {
    label: '摘要对照',
    cls: 'badge-excerpt',
    note: '该信源存在付费墙或防爬限制，当前仅展示摘要对照；请点击「阅读原文」查看完整报道。',
    ctaLabel: '前往原文阅读完整内容 ↗',
  };
}

function setMode(mode) {
  const valid = ['bilingual', 'zh', 'en'].includes(mode) ? mode : 'bilingual';
  document.body.classList.remove('mode-bilingual', 'mode-zh', 'mode-en');
  document.body.classList.add(`mode-${valid}`);
  document.querySelectorAll('.article-mode-btn').forEach(btn => {
    const active = btn.dataset.mode === valid;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  });
  try { localStorage.setItem('energyhub_reader_mode', valid); } catch { /* ignore */ }
}

function bindModeSwitch() {
  document.querySelectorAll('.article-mode-btn').forEach(btn => {
    btn.addEventListener('click', () => setMode(btn.dataset.mode));
  });
  try {
    const saved = localStorage.getItem('energyhub_reader_mode');
    if (saved) setMode(saved);
  } catch { /* ignore */ }
}

function renderBlock(b) {
  if (b.type === 'img' && b.src) {
    const alt = escapeHtml(b.alt || '');
    return `<figure class="bilingual-block block-img"><img src="${escapeHtml(b.src)}" alt="${alt}" loading="lazy" referrerpolicy="no-referrer" onerror="this.closest('.bilingual-block').remove()">${alt ? `<figcaption>${alt}</figcaption>` : ''}</figure>`;
  }
  if (b.type === 'table' && Array.isArray(b.rows)) {
    const hZh = Array.isArray(b.headersZh) ? b.headersZh : (b.headersEn || []);
    const hEn = Array.isArray(b.headersEn) ? b.headersEn : hZh;
    const thead = hZh.map((zh, i) => {
      const en = hEn[i] && hEn[i] !== zh ? `<span class="th-en">${escapeHtml(hEn[i])}</span>` : '';
      return `<th><span class="th-zh">${escapeHtml(zh)}</span>${en}</th>`;
    }).join('');
    const tbody = b.rows.map(r =>
      `<tr>${(Array.isArray(r) ? r : []).map(c => `<td>${escapeHtml(c)}</td>`).join('')}</tr>`
    ).join('');
    const note = b.truncated ? '<div class="table-trunc-note">表格行数较多，此处展示前 60 行；完整数据请点击查看原文。</div>' : '';
    return `<div class="bilingual-block block-table"><div class="article-table-wrap"><table class="article-table"><thead><tr>${thead}</tr></thead><tbody>${tbody}</tbody></table></div>${note}</div>`;
  }
  const type = ['h2', 'h3', 'p', 'li', 'blockquote'].includes(b.type) ? b.type : 'p';
  const zh = b.zh ? `<div class="bilingual-zh">${escapeHtml(b.zh)}</div>` : '';
  const en = b.en ? `<div class="bilingual-en">${escapeHtml(b.en)}</div>` : '';
  return `<div class="bilingual-block block-${type}">${zh}${en}</div>`;
}

function renderArticle(doc) {
  const root = $('#articleRoot');
  const titleZh = doc.titleZh || doc.titleEn || '未命名文章';
  const titleEn = doc.titleEn && doc.titleEn !== titleZh ? doc.titleEn : '';
  const srcName = (doc.source && doc.source.name) || '外部信源';
  const pub = formatDateTime(doc.publishedAt || doc.date);
  const st = statusMeta(doc.status);

  document.title = `${titleZh} · EnergyHub`;
  const topLink = $('#topOriginalLink');
  if (topLink && doc.url) {
    topLink.href = doc.url;
    topLink.hidden = false;
  }

  const noticeHtml = st.note
    ? `<div class="article-notice">${escapeHtml(st.note)}</div>`
    : '';

  const blocksHtml = Array.isArray(doc.blocks) && doc.blocks.length
    ? doc.blocks.map(renderBlock).join('')
    : '<p class="article-empty">暂无正文内容，请点击下方按钮直接查看原文。</p>';

  root.innerHTML = `
    <article class="article-sheet">
      <header class="article-header">
        <div class="article-meta">
          <span class="article-status ${st.cls}">${st.label}</span>
          <span class="article-source">${escapeHtml(srcName)}</span>
          ${pub ? `<span class="article-time">${escapeHtml(pub)}</span>` : ''}
        </div>
        <h1 class="article-title-zh">${escapeHtml(titleZh)}</h1>
        ${titleEn ? `<p class="article-title-en">${escapeHtml(titleEn)}</p>` : ''}
        ${doc.url ? `
          <div class="article-origin-bar">
            <span class="article-origin-label">原文出处</span>
            <a class="article-origin-url" href="${escapeHtml(doc.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(doc.url)}</a>
          </div>` : ''}
      </header>
      ${noticeHtml}
      <div class="article-body">
        ${blocksHtml}
      </div>
      ${doc.url ? `
        <div class="article-bottom-cta">
          <a class="article-cta-btn" href="${escapeHtml(doc.url)}" target="_blank" rel="noopener noreferrer">${st.ctaLabel}</a>
          <a class="article-cta-back" href="index.html">返回 EnergyHub 日报</a>
        </div>` : ''}
    </article>`;
}

async function fallbackFromDaily(id) {
  try {
    const res = await fetch('feeds/daily-v2.json', { cache: 'no-store' });
    if (!res.ok) return null;
    const daily = await res.json();
    const ev = (daily.items || []).find(it => it.id === id);
    if (!ev) return null;
    return {
      id: ev.id,
      status: 'excerpt_only',
      titleZh: ev.title || ev.originalTitle || '',
      titleEn: ev.originalTitle || '',
      url: ev.url || '',
      source: typeof ev.source === 'string' ? { name: ev.source } : (ev.source || {}),
      publishedAt: ev.publishedAt || daily.date,
      blocks: ev.summary ? [{ type: 'p', zh: ev.summary, en: '' }] : [],
    };
  } catch {
    return null;
  }
}

async function init() {
  bindModeSwitch();
  const root = $('#articleRoot');
  const params = new URLSearchParams(location.search);
  const hashId = String(location.hash || '').replace(/^#/, '').trim();
  const id = (params.get('id') || hashId || '').trim();

  if (!id || !/^[a-zA-Z0-9_-]{4,64}$/.test(id)) {
    root.innerHTML = `<div class="article-error"><h2>缺少文章编号</h2><p>请从 EnergyHub 日报或钉钉推送链接进入。</p><a class="article-cta-back" href="index.html">返回首页</a></div>`;
    return;
  }

  try {
    const res = await fetch(`feeds/articles/${encodeURIComponent(id)}.json`, { cache: 'no-store' });
    if (res.ok) {
      const doc = await res.json();
      renderArticle(doc);
      return;
    }
  } catch { /* 走 daily-v2 兜底 */ }

  const fb = await fallbackFromDaily(id);
  if (fb) {
    renderArticle(fb);
    return;
  }

  root.innerHTML = `
    <div class="article-error">
      <h2>未找到该篇双语译文</h2>
      <p>文章可能尚未部署完成，或已超过 30 天保留期。</p>
      <a class="article-cta-back" href="index.html">返回 EnergyHub 首页</a>
    </div>`;
}

init();
