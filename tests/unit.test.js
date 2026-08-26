/**
 * unit.test.js — 单元测试（node:test），覆盖率 ≥90%
 * 聚焦：多语言大模型分类器 / 评论监听 / 标记 UI / 装配入口
 *
 * 运行：node --experimental-test-coverage --test tests/unit.test.js
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const { SmartClassifier } = require(path.join(ROOT, 'src/smart_classifier.js'));
const { CommentWatcher, getSiteConfig, extractText, SITE_CONFIGS } = require(path.join(ROOT, 'src/comment_watcher.js'));
const UI = require(path.join(ROOT, 'src/ui.js'));

// ============================ 工具 ============================

/** 假元素工厂 */
function mkEl(tag = 'div') {
  const el = {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    childElementCount: 0,
    style: {},
    dataset: {},
    children: [],
    _listeners: {},
    setAttribute(k, v) { this[k] = v; },
    getAttribute(k) { return this[k] != null ? this[k] : null; },
    hasAttribute(k) { return this[k] != null; },
    classList: {
      _s: new Set(),
      add(...c) { c.forEach((x) => this._s.add(x)); },
      remove(...c) { c.forEach((x) => this._s.delete(x)); },
      toggle(c, force) { if (force === undefined) force = !this._s.has(c); if (force) this._s.add(c); else this._s.delete(c); return force; },
      contains(c) { return this._s.has(c); },
    },
    appendChild(c) { c.parentNode = this; this.children.push(c); this.childElementCount = this.children.length; return c; },
    insertBefore(c, ref) { c.parentNode = this; this.children.push(c); this.childElementCount = this.children.length; return c; },
    removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) { this.children.splice(i, 1); this.childElementCount = this.children.length; } return c; },
    remove() { if (this.parentNode && this.parentNode.removeChild) this.parentNode.removeChild(this); },
    closest() { return null; },
    querySelector() { const q = mkEl('div'); q.value = 'mark'; q.parentNode = { querySelector: () => q }; return q; },
    querySelectorAll() { return []; },
    addEventListener(t, fn) { (this._listeners[t] = this._listeners[t] || []).push(fn); },
    dispatchEvent() {},
    getBoundingClientRect() { return { width: 10, height: 10 }; },
    replaceChildren() {},
    innerHTML: '',
    textContent: '',
    value: '',
    parentNode: null,
  };
  return el;
}

function clearGlobals() {
  delete global.window;
  delete global.location;
  delete global.document;
  delete global.localStorage;
  delete global.MutationObserver;
  delete global.requestIdleCallback;
  delete global.cancelIdleCallback;
  delete global.caches;
  delete global.GM_getValue;
  delete global.GM_setValue;
}

function makeLib(results) {
  // fake transformers 库：text-classification 输出 { label, score }
  return {
    env: {},
    pipeline: async () => async (texts) =>
      (Array.isArray(texts) ? texts : [texts]).map((t) => {
        if (/傻逼|idiot|垃圾|狗/.test(t)) return { label: 'negative', score: results.neg ?? 0.9 };
        if (/棒|love|好|支持/.test(t)) return { label: 'positive', score: results.pos ?? 0.95 };
        return { label: 'neutral', score: 0.8 };
      }),
  };
}

function makeClassifier(opts = {}) {
  return new SmartClassifier({ threshold: 0.5, ...opts });
}

// ============================ 1. smart_classifier ============================

test('smart_classifier: 模型就绪 → 中英文本都走 multilingual，负面才 flagged', async () => {
  let pipelineTask = null;
  const lib = {
    env: {},
    pipeline: async (task, modelId) => {
      pipelineTask = task;
      assert.equal(task, 'text-classification');
      assert.equal(modelId, 'Xenova/distilbert-base-multilingual-cased-sentiments-student');
      return async (texts) => (Array.isArray(texts) ? texts : [texts]).map((t) => {
        if (/傻逼|idiot/.test(t)) return { label: 'negative', score: 0.93 };
        if (/love|棒/.test(t)) return { label: 'positive', score: 0.95 };
        return { label: 'neutral', score: 0.8 };
      });
    },
  };
  const clf = makeClassifier({ loadTransformers: async () => lib });
  await clf.initTransformer();
  assert.equal(clf.transformerStatus, 'ready');
  assert.equal(pipelineTask, 'text-classification');

  const out = await clf.classifyBatch([
    '你这个傻逼',
    '太棒了，支持up主！',
    '请问几点更新',
    '你这个傻逼', // 缓存命中
  ]);
  assert.equal(out[0].engine, 'multilingual');
  assert.equal(out[0].flagged, true, '负面应标记');
  assert.equal(out[1].flagged, false, '正面不标记');
  assert.equal(out[2].flagged, false);
  assert.equal(out[3].engine, 'multilingual');
  assert.ok(clf.stats.cacheSize > 0);

  const single = await clf.classify('You are an idiot');
  assert.equal(single.label, 'negative');
  assert.equal(single.flagged, true);
});

test('smart_classifier: 模型未就绪 → 返回 neutral 不标记', async () => {
  const clf = makeClassifier({ loadTransformers: async () => makeLib({}) });
  // 不调用 initTransformer → idle
  const out = await clf.classifyBatch(['你这个傻逼']);
  assert.equal(out[0].engine, 'pending');
  assert.equal(out[0].flagged, false);
  assert.equal(out[0].label, 'neutral');
});

test('smart_classifier: 加载失败 → error；推理异常 → 不标记', async () => {
  const clf = makeClassifier({ loadTransformers: async () => { throw new Error('net down'); } });
  await clf.initTransformer();
  assert.equal(clf.transformerStatus, 'error');
  assert.match(clf.transformerError, /net down/);

  // 就绪但推理抛错
  const lib2 = { env: {}, pipeline: async () => async () => { throw new Error('inference boom'); } };
  const clf2 = makeClassifier({ loadTransformers: async () => lib2 });
  await clf2.initTransformer();
  const out = await clf2.classifyBatch(['hello']);
  assert.equal(out[0].flagged, false);
});

test('smart_classifier: env 为 getter-only（esbuild IIFE）不报错', async () => {
  const envObj = {};
  const lib = { get env() { return envObj; }, pipeline: async () => async () => [] };
  const clf = makeClassifier({ loadTransformers: async () => lib, localModelPath: '../models' });
  await clf.initTransformer();
  assert.equal(clf.transformerStatus, 'ready');
  assert.equal(envObj.allowLocalModels, true);
  assert.equal(envObj.allowRemoteModels, false);
});

test('smart_classifier: 无加载器 → error；缓存 LRU 淘汰', async () => {
  const clf = makeClassifier({});
  await clf.initTransformer();
  assert.equal(clf.transformerStatus, 'error');
  const clf2 = makeClassifier({ loadTransformers: async () => makeLib({}) });
  clf2.cacheCap = 3;
  await clf2.initTransformer();
  await clf2.classifyBatch(['a', 'b', 'c', 'd']);
  assert.ok(clf2.cache.size <= 3);
});

test('smart_classifier: pending 结果不入缓存，恢复后重新判定', async () => {
  let fail = true;
  const lib = {
    env: {},
    pipeline: async () => async (texts) => {
      if (fail) throw new Error('inference boom');
      return texts.map(() => ({ label: 'negative', score: 0.6 }));
    },
  };
  const clf = makeClassifier({ loadTransformers: async () => lib });
  await clf.initTransformer();

  const r1 = await clf.classifyBatch(['一条测试评论']);
  assert.equal(r1[0].engine, 'pending', '推理失败返回 pending');
  assert.equal(clf.stats.cacheSize, 0, 'pending 结果不缓存');

  fail = false;
  const r2 = await clf.classifyBatch(['一条测试评论']);
  assert.equal(r2[0].engine, 'multilingual', '恢复后对同一文本重新推理');
  assert.equal(r2[0].flagged, true, '0.6 ≥ 0.5 应命中');
});

test('smart_classifier: 阈值调整后缓存命中按新阈值重算 flagged', async () => {
  const clf = makeClassifier({ loadTransformers: async () => makeLib({ neg: 0.6 }) });
  await clf.initTransformer();

  const r1 = await clf.classifyBatch(['你这个傻逼']);
  assert.equal(r1[0].flagged, true, '0.6 ≥ 0.5 命中');

  clf.threshold = 0.9; // 面板调高阈值
  const r2 = await clf.classifyBatch(['你这个傻逼']); // 缓存命中
  assert.equal(r2[0].engine, 'multilingual');
  assert.equal(r2[0].flagged, false, '0.6 < 0.9 不应再命中');

  clf.threshold = 0.5;
  const r3 = await clf.classifyBatch(['你这个傻逼']);
  assert.equal(r3[0].flagged, true);
});

// ============================ 2. comment_watcher ============================

test('comment_watcher: 站点配置 / 文本提取', () => {
  assert.ok(getSiteConfig('www.zhihu.com'));
  assert.ok(getSiteConfig('www.bilibili.com'));
  assert.ok(getSiteConfig('weibo.com'));
  assert.ok(getSiteConfig('m.weibo.com'), '子域名应回退到主域配置');
  assert.equal(getSiteConfig('unknown.example'), null);
  assert.ok(SITE_CONFIGS['www.zhihu.com'].leafSelectors.includes('.CommentContent'));

  const el = mkEl('div');
  el.textContent = '  评论内容  ';
  assert.equal(extractText(el), '评论内容');
  el.textContent = 'x';
  assert.equal(extractText(el), '');
  el.textContent = 'x'.repeat(600);
  assert.equal(extractText(el), '');
});

test('comment_watcher: 生命周期（已知站点 + 启发式 + 处理回调）', async () => {
  const savedRI = global.requestIdleCallback;
  const savedCI = global.cancelIdleCallback;
  const savedMO = global.MutationObserver;
  const savedDoc = global.document;
  const savedLoc = global.location;

  global.location = { hostname: 'www.zhihu.com' };
  let idleCb = null;
  global.requestIdleCallback = (fn) => { idleCb = fn; return 1; };
  global.cancelIdleCallback = () => { idleCb = null; };
  const observed = [];
  global.MutationObserver = class {
    constructor(fn) { this.fn = fn; }
    observe(root, opts) { observed.push(opts); }
    disconnect() { this.disconnected = true; }
  };

  const leaf = mkEl('div');
  leaf.textContent = '这主播就是条狗';
  leaf.childElementCount = 0;
  const batched = [];
  const results = [];
  const flagged = [];
  const watcher = new CommentWatcher({
    classifyBatch: async (texts) => {
      batched.push(...texts);
      return texts.map((t) => ({ text: t, label: 'negative', score: 0.9, flagged: true, engine: 'multilingual' }));
    },
    onResult: (el, res) => results.push(res),
    onFlagged: (el, res) => flagged.push(res),
    useHeuristic: false,
  });
  assert.ok(watcher.config, '知乎有站点配置');

  global.document = {
    body: { getBoundingClientRect: () => ({ width: 10, height: 10 }) },
    documentElement: mkEl('html'),
    querySelectorAll: (sel) => [leaf, mkEl('div')],
    addEventListener() {},
  };
  watcher.start();
  assert.equal(observed.length, 1);
  assert.ok(watcher.queue.length >= 1);
  assert.equal(watcher._tryEnqueue(leaf), false, '去重');

  await idleCb();
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(batched.length >= 1);
  assert.ok(results.length >= 1, 'onResult 每条都触发');
  assert.ok(flagged.length >= 1, '负面触发 onFlagged');
  assert.ok(watcher.stats.processed >= 1);
  assert.ok(watcher.stats.flagged >= 1);

  // classify 抛错 → 不崩溃
  const watcher2 = new CommentWatcher({ classifyBatch: async () => { throw new Error('x'); }, onResult: () => {}, useHeuristic: false });
  await watcher2._tryEnqueue(leaf);
  await watcher2._processSlice();
  assert.equal(watcher2.stats.processed, 1);

  // onResult 抛错 → 不影响
  const watcher3 = new CommentWatcher({ classifyBatch: async (t) => t.map(() => ({ flagged: true })), onResult: () => { throw new Error('ui'); }, onFlagged: () => {}, useHeuristic: false });
  await watcher3._tryEnqueue(leaf);
  await watcher3._processSlice();
  assert.equal(watcher3.stats.processed, 1);

  watcher.stop();
  assert.ok(watcher._observer.disconnected);

  // 未知站点 + 未启用启发式 → start 直接返回
  global.location = { hostname: 'unknown.example' };
  const watcher4 = new CommentWatcher({ classifyBatch: async () => [], onResult: () => {}, useHeuristic: false });
  watcher4.start();
  assert.equal(watcher4._observer, null);

  // 未知站点 + 启发式 → 扫描
  const heurWatcher = new CommentWatcher({ classifyBatch: async () => [], onResult: () => {}, useHeuristic: true });
  const good = mkEl('div');
  good.className = 'comment-item';
  good.textContent = '启发式评论';
  good.childElementCount = 0;
  global.document.querySelectorAll = (sel) => [good];
  heurWatcher.start();
  assert.ok(heurWatcher.queue.length >= 1);

  if (savedRI !== undefined) global.requestIdleCallback = savedRI; else delete global.requestIdleCallback;
  if (savedCI !== undefined) global.cancelIdleCallback = savedCI; else delete global.cancelIdleCallback;
  if (savedMO !== undefined) global.MutationObserver = savedMO; else delete global.MutationObserver;
  if (savedDoc !== undefined) global.document = savedDoc; else delete global.document;
  if (savedLoc !== undefined) global.location = savedLoc; else delete global.location;
});

test('comment_watcher: 页面隐藏时挂起处理，恢复可见后继续', async () => {
  const savedRI = global.requestIdleCallback;
  const savedCI = global.cancelIdleCallback;
  const savedDoc = global.document;
  const savedLoc = global.location;

  global.location = { hostname: 'www.zhihu.com' };
  let idleCb = null;
  let idleCalls = 0;
  global.requestIdleCallback = (fn) => { idleCalls++; idleCb = fn; return idleCalls; };
  global.cancelIdleCallback = () => { idleCb = null; };

  const visListeners = [];
  const doc = {
    hidden: true,
    body: mkEl('body'),
    documentElement: mkEl('html'),
    querySelectorAll: () => [],
    addEventListener: (t, fn) => { if (t === 'visibilitychange') visListeners.push(fn); },
    removeEventListener: (t, fn) => { const i = visListeners.indexOf(fn); if (i >= 0) visListeners.splice(i, 1); },
  };
  global.document = doc;

  let classified = 0;
  const watcher = new CommentWatcher({
    classifyBatch: async (texts) => { classified += texts.length; return texts.map(() => ({ flagged: false, label: 'neutral', score: 0, engine: 'multilingual' })); },
    onResult: () => {},
    useHeuristic: false,
  });
  const leaf = mkEl('div');
  leaf.textContent = '隐藏页测试评论';
  watcher._tryEnqueue(leaf);
  watcher._flush();
  const before = idleCalls;

  await watcher._processSlice();
  await watcher._processSlice();
  assert.equal(classified, 0, '页面隐藏时不推理');
  assert.equal(idleCalls, before, '隐藏时不再反复重排空闲回调');
  assert.ok(visListeners.length >= 1, '挂起时注册 visibilitychange');

  doc.hidden = false;
  visListeners.slice().forEach((fn) => fn());
  assert.ok(idleCalls > before, '恢复可见后重新调度');
  await idleCb();
  assert.equal(classified, 1, '恢复后处理队列');
  watcher.stop();
  assert.equal(visListeners.length, 0, 'stop 移除 visibilitychange 监听');

  if (savedRI !== undefined) global.requestIdleCallback = savedRI; else delete global.requestIdleCallback;
  if (savedCI !== undefined) global.cancelIdleCallback = savedCI; else delete global.cancelIdleCallback;
  if (savedDoc !== undefined) global.document = savedDoc; else delete global.document;
  if (savedLoc !== undefined) global.location = savedLoc; else delete global.location;
});

// ============================ 3. ui ============================

test('ui: 设置持久化 / 注入样式', () => {
  const savedDoc = global.document;
  const savedLS = global.localStorage;
  const savedCSS = global.CSSStyleSheet;
  global.CSSStyleSheet = class { replaceSync() {} };
  global.document = { adoptedStyleSheets: [], documentElement: mkEl('html'), head: mkEl('head'), createElement: (t) => mkEl(t) };
  global.localStorage = {
    _d: {},
    getItem(k) { return this._d[k] ?? null; },
    setItem(k, v) { this._d[k] = v; },
  };
  const s = UI.loadSettings();
  assert.equal(s.enabled, true);
  assert.equal(s.mode, 'mark');
  s.threshold = 0.7;
  UI.saveSettings(s);
  assert.equal(UI.loadSettings().threshold, 0.7);
  global.localStorage._d.sb_settings = '{oops';
  assert.equal(UI.loadSettings().mode, 'mark');

  const sheets = [];
  global.document = { adoptedStyleSheets: sheets, createElement: (t) => mkEl(t), documentElement: mkEl('html'), head: mkEl('head') };
  UI.injectStyles();
  assert.equal(sheets.length, 1);

  if (savedDoc !== undefined) global.document = savedDoc; else delete global.document;
  if (savedLS !== undefined) global.localStorage = savedLS; else delete global.localStorage;
  if (savedCSS !== undefined) global.CSSStyleSheet = savedCSS; else delete global.CSSStyleSheet;
});

test('ui: markElement 负面/中性/正面 + hideElement + 面板', () => {
  const savedDoc = global.document;
  global.document = { createElement: (t) => mkEl(t), documentElement: mkEl('html'), head: mkEl('head') };
  const config = { containerSelectors: ['.CommentContent'] };

  const el1 = mkEl('div');
  el1.textContent = '负面评论';
  el1.closest = () => el1;
  UI.markElement(el1, { label: 'negative', score: 0.87, engine: 'multilingual' }, config);
  assert.equal(el1.getAttribute('data-sb-flagged'), '1');
  assert.ok(el1.classList.contains('sb-flagged-comment'));
  assert.ok(el1.children[0].textContent.includes('负面'));
  UI.markElement(el1, { label: 'negative', score: 0.9, engine: 'multilingual' }, config);
  assert.equal(el1.children.length, 1, '去重');

  const el2 = mkEl('div');
  el2.textContent = '中性评论';
  el2.closest = () => el2;
  UI.markElement(el2, { label: 'neutral', score: 0, engine: 'multilingual' }, config);
  assert.ok(el2.children[0].textContent.includes('中性'));
  assert.ok(!el2.classList.contains('sb-flagged-comment'));

  const el3 = mkEl('div');
  el3.textContent = '正面评论';
  el3.closest = () => el3;
  UI.markElement(el3, { label: 'positive', score: 0, engine: 'multilingual' }, config);
  assert.ok(el3.children[0].textContent.includes('正面'));

  // hideElement
  const el4 = mkEl('div');
  el4.textContent = '要隐藏';
  el4.closest = () => el4;
  el4.parentNode = mkEl('div');
  UI.hideElement(el4, { label: 'negative', score: 0.9, engine: 'multilingual' }, config);
  assert.equal(el4.getAttribute('data-sb-hidden'), '1');
  assert.equal(el4.style.display, 'none');
  const card = el4.parentNode.children[0];
  const lastClick = () => card._listeners.click[card._listeners.click.length - 1]();
  lastClick();
  assert.equal(el4.style.display, '');
  lastClick();
  assert.equal(el4.style.display, 'none');

  if (savedDoc !== undefined) global.document = savedDoc; else delete global.document;
});

test('ui: createPanel 交互', () => {
  const savedDoc = global.document;
  const savedLS = global.localStorage;
  global.localStorage = { getItem: () => null, setItem() {} };
  const docEl = mkEl('html');
  const elements = [];
  global.document = {
    adoptedStyleSheets: [],
    documentElement: docEl,
    head: mkEl('head'),
    createElement: (t) => {
      const el = mkEl(t);
      el.querySelector = (sel) => {
        if (!el._qCache) el._qCache = {};
        if (!el._qCache[sel]) {
          const q = mkEl('div');
          q.value = sel.includes('threshold') ? '50' : (sel.includes('heuristic') ? '1' : 'mark');
          q.addEventListener = (t2, fn) => { (q._l = q._l || {})[t2] = fn; };
          q.parentNode = { querySelector: () => q };
          el._qCache[sel] = q;
        }
        return el._qCache[sel];
      };
      elements.push(el);
      return el;
    },
  };
  const settings = { ...UI.DEFAULT_SETTINGS };
  let changed = null;
  let modelStatus = 'idle';
  const panel = UI.createPanel({
    settings,
    onSettingsChange: (s) => { changed = s; },
    getStats: () => ({ processed: 3, flagged: 1 }),
    getModelStatus: () => modelStatus,
  });
  assert.equal(docEl.children.length, 2);

  const modeSel = elements[1].querySelector('#sb-mode');
  modeSel.value = 'hide';
  modeSel._l.change();
  assert.equal(changed.mode, 'hide');
  modelStatus = 'ready';
  panel.refresh();
  modelStatus = 'error';
  panel.refresh();
  panel.dispose();
  assert.equal(docEl.children.length, 0);

  if (savedDoc !== undefined) global.document = savedDoc; else delete global.document;
  if (savedLS !== undefined) global.localStorage = savedLS; else delete global.localStorage;
});

// ============================ 4. main 装配 ============================

function runMainSandbox({ readyState = 'complete' } = {}) {
  const win = { location: { hostname: 'www.zhihu.com' }, __sb_started__: undefined };
  const doc = {
    readyState,
    addEventListener() {},
    documentElement: mkEl('html'),
    head: mkEl('head'),
    body: mkEl('body'),
    querySelectorAll: () => [],
    querySelector: () => mkEl('div'),
    createElement: (t) => mkEl(t),
    adoptedStyleSheets: [],
  };
  win.__sbClassifier = { SmartClassifier };
  win.__sbWatcher = { CommentWatcher };
  win.__sbUI = UI;
  win.__sbLibLoader = { loadTransformersLibrary: async () => makeLib({}) };
  global.window = win;
  global.document = doc;
  global.MutationObserver = class { observe() {} disconnect() {} };
  global.localStorage = { getItem: () => null, setItem() {} };
  const mainPath = require.resolve(path.join(ROOT, 'src/main.js'));
  delete require.cache[mainPath];
  require(mainPath);
  return { win, doc };
}

test('main: 装配完整（评论监听 + 模型加载 + 面板）', async () => {
  const savedWin = global.window, savedDoc = global.document;
  const { win } = runMainSandbox({ readyState: 'complete' });
  try {
    assert.ok(win.__sbApi, 'API 已装配');
    const api = win.__sbApi;
    assert.ok(api.watcher, '评论监听已启动');
    assert.ok(api.panel, '面板已创建');
    // 模型立即加载
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(api.classifier.transformerStatus, 'ready');
    api.panel.dispose();
    api.watcher.stop(); // 清理自动展开 timers
  } finally {
    if (savedWin !== undefined) global.window = savedWin; else delete global.window;
    if (savedDoc !== undefined) global.document = savedDoc; else delete global.document;
    clearGlobals();
  }
});

test('main: 模块缺失时跳过启动', () => {
  const savedWin = global.window, savedDoc = global.document;
  const win = { location: { hostname: 'x' }, __sb_started__: undefined };
  win.__sbClassifier = { SmartClassifier };
  win.__sbWatcher = { CommentWatcher };
  win.__sbUI = null; // 缺失
  win.__sbLibLoader = {};
  global.window = win;
  global.document = { readyState: 'complete', querySelectorAll: () => [], createElement: (t) => mkEl(t), documentElement: mkEl('html'), head: mkEl('head'), body: mkEl('body'), adoptedStyleSheets: [], querySelector: () => mkEl('div') };
  global.MutationObserver = class { observe() {} disconnect() {} };
  global.localStorage = { getItem: () => null, setItem() {} };
  const mainPath = require.resolve(path.join(ROOT, 'src/main.js'));
  delete require.cache[mainPath];
  require(mainPath);
  assert.equal(win.__sbApi, undefined);
  if (savedWin !== undefined) global.window = savedWin; else delete global.window;
  if (savedDoc !== undefined) global.document = savedDoc; else delete global.document;
  clearGlobals();
});
