/**
 * ui.js — 标记/隐藏 UI + 悬浮控制面板 + 设置持久化
 *
 * 标记模式：给评论加红色边框与「⚠️ 负面 xx%」徽标；
 * 隐藏模式：把评论替换为可点击展开的占位卡片，点击恢复原文。
 * 样式通过 adoptedStyleSheets（或 <style> 兜底）注入，规避 CSP。
 */

/* global module, document, CSSStyleSheet */

// ============================ 设置持久化 ============================

function hasGM() {
  return typeof GM_getValue !== 'undefined' && typeof GM_setValue !== 'undefined';
}

const DEFAULT_SETTINGS = {
  enabled: true,
  mode: 'mark',          // 'mark' | 'hide' | 'off'
  threshold: 0.5,
  useHeuristic: true,    // 未知站点是否启用启发式扫描
  loadTransformer: true, // 是否加载 MobileBERT（英文增强）
};

function loadSettings() {
  const s = { ...DEFAULT_SETTINGS };
  try {
    if (hasGM()) {
      const raw = GM_getValue('sb_settings', null);
      if (raw) Object.assign(s, JSON.parse(raw));
    } else {
      const raw = localStorage.getItem('sb_settings');
      if (raw) Object.assign(s, JSON.parse(raw));
    }
  } catch (e) { /* ignore */ }
  return s;
}

function saveSettings(s) {
  const raw = JSON.stringify(s);
  try {
    if (hasGM()) GM_setValue('sb_settings', raw);
    else localStorage.setItem('sb_settings', raw);
  } catch (e) { /* ignore */ }
}

// ============================ 样式注入 ============================

const UI_CSS = `
[data-sb-ui]{all:initial;box-sizing:border-box;font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif;line-height:1.4;z-index:2147483000}
.sb-flag-badge{display:inline-flex;align-items:center;gap:4px;margin:2px 4px 2px 0;padding:1px 7px;border-radius:10px;font-size:11px;font-weight:600;color:#fff;cursor:default;user-select:none;vertical-align:middle}
.sb-flag-badge.neg{background:linear-gradient(135deg,#f5222d,#fa8c16)}
.sb-flag-badge.pos{background:linear-gradient(135deg,#00b42a,#52c41a)}
.sb-flag-badge.neu{background:linear-gradient(135deg,#8c8c8c,#bfbfbf)}
.sb-flagged-comment{outline:1.5px dashed rgba(245,34,45,.55)!important;outline-offset:2px;border-radius:4px}
.sb-hide-card{display:block;margin:4px 0;padding:8px 12px;border:1px dashed rgba(245,34,45,.5);border-radius:8px;background:rgba(245,34,45,.06);color:#c41d2d;font-size:13px;cursor:pointer;transition:background .15s}
.sb-hide-card:hover{background:rgba(245,34,45,.12)}
.sb-hide-card .sb-hide-score{opacity:.75;font-size:11px}
.sb-fab{position:fixed;right:18px;bottom:18px;width:44px;height:44px;border-radius:50%;background:#1f2329;color:#fff;font-size:22px;display:flex;align-items:center;justify-content:center;cursor:pointer;box-shadow:0 4px 16px rgba(0,0,0,.25);user-select:none}
.sb-fab:hover{background:#2b3038}
.sb-panel{position:fixed;right:18px;bottom:70px;width:280px;padding:14px 16px;background:#fff;color:#1f2329;border:1px solid #e5e6eb;border-radius:12px;box-shadow:0 8px 32px rgba(0,0,0,.18);font-size:13px;display:none}
.sb-panel.open{display:block}
.sb-panel h3{margin:0 0 10px;font-size:14px;font-weight:700}
.sb-row{display:flex;align-items:center;justify-content:space-between;gap:8px;margin:8px 0}
.sb-row label{color:#4e5969;flex-shrink:0}
.sb-row select,.sb-row input[type=range]{flex:1;min-width:0}
.sb-row select{padding:3px 6px;border:1px solid #d9d9d9;border-radius:6px;background:#fff}
.sb-status{font-size:11px;color:#86909c;word-break:break-all}
.sb-status .ok{color:#00b42a}.sb-status .err{color:#f53f3f}.sb-status .busy{color:#ff7d00}
.sb-tag{display:inline-block;padding:1px 6px;border-radius:4px;font-size:11px;margin-right:6px}
.sb-tag.ngram{background:#e8f3ff;color:#165dff}
.sb-tag.mobilebert{background:#f0f0f0;color:#4e5969}
`;

function injectStyles() {
  try {
    if (typeof CSSStyleSheet !== 'undefined' && document.adoptedStyleSheets) {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(UI_CSS);
      document.adoptedStyleSheets.push(sheet);
      return;
    }
  } catch (e) { /* fallthrough */ }
  const style = document.createElement('style');
  style.setAttribute('data-sb-ui', '');
  style.textContent = UI_CSS;
  (document.head || document.documentElement).appendChild(style);
}

// ============================ 标记 / 隐藏 ============================

const hiddenOriginals = new WeakMap(); // wrapper -> original element

function findContainer(el, config) {
  if (!config || !config.containerSelectors) return el;
  for (const sel of config.containerSelectors) {
    const c = el.closest(sel);
    if (c) return c;
  }
  return el;
}

/** 标记模式：加性质徽标（负面/中性/正面）+ 描边 */
function markElement(el, result, config) {
  const target = findContainer(el, config);
  if (target.getAttribute('data-sb-flagged')) return;
  target.setAttribute('data-sb-flagged', '1');
  if (result.label === 'negative' || result.label === 'toxic') {
    target.classList.add('sb-flagged-comment');
  }

  const badge = document.createElement('span');
  badge.setAttribute('data-sb-ui', '');
  let text, cls, score;
  if (result.label === 'negative' || result.label === 'toxic') {
    // 负面/攻击：显示负面概率作为置信度
    text = result.label === 'toxic' ? '攻击' : '负面';
    cls = 'neg';
    score = Math.round(result.score * 100) + '%';
  } else if (result.label === 'positive') {
    text = '正面';
    cls = 'pos';
    score = ''; // 中性/正面不显示百分比（score 为负面概率，避免误导）
  } else {
    text = '中性';
    cls = 'neu';
    score = '';
  }
  badge.className = 'sb-flag-badge ' + cls;
  badge.textContent = '🔖 ' + text + (score ? ' ' + score : '');
  const isAI = result.engine === 'mobilebert' || result.engine === 'multilingual';
  const engine = document.createElement('span');
  engine.className = 'sb-tag ' + (isAI ? 'mobilebert' : 'ngram');
  engine.textContent = isAI ? 'AI' : '轻量';
  badge.appendChild(engine);

  target.insertBefore(badge, target.firstChild);
}

/** 隐藏模式：替换为占位卡片，点击展开/收起 */
function hideElement(el, result, config) {
  const target = findContainer(el, config);
  if (target.getAttribute('data-sb-hidden')) return;
  target.setAttribute('data-sb-hidden', '1');

  const pct = Math.round(result.score * 100);
  const card = document.createElement('div');
  card.setAttribute('data-sb-ui', '');
  card.className = 'sb-hide-card';
  card.innerHTML = '';
  const label = document.createElement('span');
  label.textContent = `🛡️ 已隐藏可疑内容（${result.label === 'toxic' ? '攻击' : '负面'} ${pct}%）· 点击查看`;
  const score = document.createElement('span');
  score.className = 'sb-hide-score';
  score.textContent = `  [${result.engine === 'mobilebert' ? 'AI' : '轻量'}]`;
  card.appendChild(label);
  card.appendChild(score);

  hiddenOriginals.set(card, target);
  target.style.display = 'none';
  target.parentNode.insertBefore(card, target);

  card.addEventListener('click', () => {
    const original = hiddenOriginals.get(card);
    if (!original) return;
    if (original.style.display === 'none') {
      original.style.display = '';
      card.style.display = 'none';
    }
    card.addEventListener('click', () => toggleHide(card), { once: true });
  }, { once: true });
}

function toggleHide(card) {
  const original = hiddenOriginals.get(card);
  if (!original) return;
  if (original.style.display === 'none') {
    original.style.display = '';
    card.style.display = 'none';
  } else {
    original.style.display = 'none';
    card.style.display = '';
  }
}

// ============================ 悬浮控制面板 ============================

let panelState = null; // { settings, onSettingsChange }

function createPanel({ settings, onSettingsChange, getStats, getModelStatus }) {
  panelState = { settings, onSettingsChange };

  const fab = document.createElement('div');
  fab.setAttribute('data-sb-ui', '');
  fab.className = 'sb-fab';
  fab.textContent = '🛡️';
  fab.title = 'SmartBlock 智能评论屏蔽';

  const panel = document.createElement('div');
  panel.setAttribute('data-sb-ui', '');
  panel.className = 'sb-panel';
  panel.innerHTML = `
    <h3>🛡️ SmartBlock 智能屏蔽</h3>
    <div class="sb-row"><label>开关</label>
      <select id="sb-mode">
        <option value="mark">标记负面</option>
        <option value="hide">隐藏负面</option>
        <option value="off">关闭</option>
      </select>
    </div>
    <div class="sb-row"><label>阈值 ${Math.round(settings.threshold * 100)}%</label>
      <input type="range" id="sb-threshold" min="30" max="95" step="5" value="${Math.round(settings.threshold * 100)}">
    </div>
    <div class="sb-row"><label>未知站点</label>
      <select id="sb-heuristic">
        <option value="1">启发式扫描</option>
        <option value="0">仅已知站点</option>
      </select>
    </div>
    <div class="sb-row"><label>AI 引擎</label>
      <select id="sb-transformer">
        <option value="1">下载 MobileBERT（25MB）</option>
        <option value="0">仅轻量模型</option>
      </select>
    </div>
    <div class="sb-status" id="sb-status"></div>
  `;

  const modeSel = panel.querySelector('#sb-mode');
  const thresholdInput = panel.querySelector('#sb-threshold');
  const heuristicSel = panel.querySelector('#sb-heuristic');
  const transformerSel = panel.querySelector('#sb-transformer');
  const statusEl = panel.querySelector('#sb-status');

  modeSel.value = settings.mode;
  heuristicSel.value = settings.useHeuristic ? '1' : '0';
  transformerSel.value = settings.loadTransformer ? '1' : '0';

  const apply = () => {
    settings.mode = modeSel.value;
    settings.threshold = parseInt(thresholdInput.value, 10) / 100;
    settings.useHeuristic = heuristicSel.value === '1';
    settings.loadTransformer = transformerSel.value === '1';
    saveSettings(settings);
    if (onSettingsChange) onSettingsChange(settings);
    thresholdInput.parentNode.querySelector('label').textContent =
      `阈值 ${Math.round(settings.threshold * 100)}%`;
    renderStatus();
  };

  const renderStatus = () => {
    const st = getStats ? getStats() : {};
    const ms = getModelStatus ? getModelStatus() : 'idle';
    let modelHtml = '';
    if (ms === 'ready') modelHtml = '<span class="ok">● MobileBERT 就绪</span>';
    else if (ms === 'loading') modelHtml = '<span class="busy">● MobileBERT 下载中…（约25MB，仅首次）</span>';
    else if (ms === 'error') modelHtml = '<span class="err">● MobileBERT 不可用，已用轻量模型</span>';
    else modelHtml = '<span class="busy">● 轻量模型就绪</span>';
    statusEl.innerHTML =
      `<div>评论 已处理 ${st.processed || 0} 条 · 命中 ${st.flagged || 0} 条</div>` +
      (st.dmAsked ? `<div>弹幕 判定 ${st.dmAsked} 条 · 拦截 ${st.dmFiltered || 0} 条</div>` : '') +
      `<div>${modelHtml}</div>`;
  };

  modeSel.addEventListener('change', apply);
  thresholdInput.addEventListener('input', apply);
  heuristicSel.addEventListener('change', apply);
  transformerSel.addEventListener('change', apply);

  fab.addEventListener('click', () => panel.classList.toggle('open'));
  document.documentElement.appendChild(fab);
  document.documentElement.appendChild(panel);

  renderStatus();
  // 每 3s 刷新一次状态
  const timer = setInterval(renderStatus, 3000);
  return {
    el: panel,
    dispose: () => { clearInterval(timer); fab.remove(); panel.remove(); },
    refresh: renderStatus,
  };
}

module.exports = {
  DEFAULT_SETTINGS, loadSettings, saveSettings, injectStyles,
  markElement, hideElement, createPanel, UI_CSS,
};
