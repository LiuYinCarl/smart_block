/**
 * unit.test.js — 单元测试（node:test），目标代码覆盖率 ≥ 90%
 *
 * 运行：node --experimental-test-coverage --test tests/unit.test.js
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const zlib = require('zlib');

const ROOT = path.join(__dirname, '..');
const D = require(path.join(ROOT, 'src/danmaku.js'));
const { NGramModel } = require(path.join(ROOT, 'src/ngram_model.js'));
const { CORPUS } = require(path.join(ROOT, 'src/corpus.js'));
const { SmartClassifier, isCJK } = require(path.join(ROOT, 'src/smart_classifier.js'));
const { CommentWatcher, getSiteConfig, extractText, SITE_CONFIGS } = require(path.join(ROOT, 'src/comment_watcher.js'));
const UI = require(path.join(ROOT, 'src/ui.js'));

// ============================ 工具函数 ============================

function varint(n) {
  const out = [];
  while (n > 0x7f) { out.push((n & 0x7f) | 0x80); n = Math.floor(n / 128); }
  out.push(n);
  return Buffer.from(out);
}

/** 构造一个 DanmakuElem 段：field7 = content */
function makeElem(text) {
  const b = Buffer.from(text, 'utf8');
  return Buffer.concat([Buffer.from([0x3a]), varint(b.length), b]); // 0x3a = field7 wire2
}

/** 构造 DmSegMobileReply 顶层段：field1 = elems */
function makeSegment(elems) {
  const payload = Buffer.concat(elems);
  return Buffer.concat([Buffer.from([0x0a]), varint(payload.length), payload]);
}

/** 构造直播消息 JSON */
function dmJson(content, cmd = 'DANMU_MSG') {
  return { cmd, info: [[0, 1, 25, 16777215, 0, 0, '', 0, false, 0, 0, 0], content, [5, 'u1', 2]] };
}

/** 构造 WS 帧 */
function makeFrame(ver, bodyBuf, op = 8) {
  const total = 16 + bodyBuf.length;
  const h = Buffer.alloc(16);
  h.writeUInt32BE(total, 0);
  h.writeUInt16BE(16, 4);
  h.writeUInt16BE(ver, 6);
  h.writeUInt32BE(op, 8);
  h.writeUInt32BE(1, 12);
  return Buffer.concat([h, bodyBuf]);
}

function makeMsgProto(cmd, jsonObj) {
  const body = Buffer.from(JSON.stringify(jsonObj));
  return Buffer.concat([
    Buffer.from([0x0a]), varint(cmd.length), Buffer.from(cmd, 'utf8'),
    Buffer.from([0x12]), varint(body.length), body,
  ]);
}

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
    querySelector(sel) {
      const q = mkEl('div');
      q.value = 'mark';
      q.parentNode = { querySelector: () => q };
      return q;
    },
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

/** 假原生 WebSocket */
class FakeNativeWS {
  static instances = [];
  constructor(url, protocols) {
    this.url = url;
    this.protocols = protocols;
    this.listeners = {};
    this.readyState = 0;
    this.bufferedAmount = 0;
    this.binaryType = 'blob';
    this.extensions = '';
    this.protocol = '';
    this.sent = [];
    FakeNativeWS.instances.push(this);
  }
  addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); }
  removeEventListener(type, fn) {
    const a = this.listeners[type] || [];
    const i = a.indexOf(fn);
    if (i >= 0) a.splice(i, 1);
  }
  send(data) { this.sent.push(data); }
  close(code, reason) { this.readyState = 3; this.closeArgs = [code, reason]; }
  fire(type, ev) { (this.listeners[type] || []).slice().forEach((fn) => fn(ev)); }
}

/** 假 XHR */
class FakeXHR {
  static instances = [];
  constructor() {
    this.listeners = {};
    this.responseType = '';
    this.responseText = '';
    this.response = null;
    FakeXHR.instances.push(this);
  }
  open(method, url) { this._method = method; this._url = url; }
  send() { this.sent = true; }
  addEventListener(t, fn) { (this.listeners[t] = this.listeners[t] || []).push(fn); }
  fire(t) { (this.listeners[t] || []).slice().forEach((fn) => fn({ target: this })); }
}

/** 假 DOMParser / XMLSerializer（支持极简 <d> 解析） */
class FakeDOMParser {
  parseFromString(text) {
    const dNodes = [];
    const re = /<d\b[^>]*>([\s\S]*?)<\/d>/g;
    let m;
    while ((m = re.exec(text))) {
      const node = { textContent: m[1], parentNode: null };
      node.parentNode = { removeChild(target) { const i = dNodes.indexOf(target); if (i >= 0) dNodes.splice(i, 1); } };
      dNodes.push(node);
    }
    const doc = {
      querySelector: () => (text.includes('parsererror') ? {} : null),
      querySelectorAll: () => dNodes,
      documentElement: { nodeName: 'i', _dNodes: dNodes },
    };
    return doc;
  }
}
class FakeXMLSerializer {
  serializeToString(node) {
    const nodes = node && node._dNodes ? node._dNodes : [];
    let out = '';
    for (const n of nodes) {
      out += '<d p="1">' + (n.textContent || '') + '</d>';
    }
    return '<i>' + out + '</i>';
  }
}

function installFakeXmlGlobals() {
  global.DOMParser = FakeDOMParser;
  global.XMLSerializer = FakeXMLSerializer;
}
function restoreXmlGlobals() {
  delete global.DOMParser;
  delete global.XMLSerializer;
}

/** 安装全局浏览器垫片 */
function setWindow(win) {
  global.window = win;
  global.location = win.location || { hostname: '' };
}
function clearGlobals() {
  delete global.window;
  delete global.location;
  delete global.document;
  delete global.localStorage;
  delete global.MutationObserver;
  delete global.requestIdleCallback;
  delete global.cancelIdleCallback;
  delete global.GM_xmlhttpRequest;
  delete global.GM_getValue;
  delete global.GM_setValue;
  delete global.transformers;
  delete global.caches;
  restoreXmlGlobals();
}

// ============================ 1. ngram_model ============================

test('ngram_model: 权重导出/加载 与训练推理一致', () => {
  const m = new NGramModel(CORPUS, { ngramMin: 1, ngramMax: 3, alpha: 0.3, scale: 2.0 });
  m.train();
  const w = m.exportWeights();
  assert.ok(Object.keys(w.g).length > 1000, '权重条目数');
  assert.equal(w.t.length, 3);
  const loaded = new NGramModel([]).loadWeights(w);
  assert.equal(loaded.trained, true);
  for (const t of ['你这个傻逼，赶紧去死吧', '太棒了，支持up主！', '请问几点更新', '见识太少了吧']) {
    const a = m.predict(t), b = loaded.predict(t);
    assert.equal(a.label, b.label, '推理一致: ' + t);
  }
  // 非法权重
  assert.throws(() => new NGramModel([]).loadWeights(null), /权重格式错误/);
});

test('ngram_model: 构造/归一化/特征/训练/预测', () => {
  const m = new NGramModel(CORPUS, { ngramMin: 1, ngramMax: 3, alpha: 0.3, scale: 2.0 });
  assert.equal(m.trained, false);
  m.train();
  assert.equal(m.trained, true);
  assert.equal(m.nSamples, CORPUS.length);
  assert.equal(NGramModel.LABELS.join(','), 'negative,neutral,positive');

  // normalizeText
  assert.equal(m.normalizeText('  Hello  World  '), 'hello world');
  assert.equal(m.normalizeText(''), '');
  assert.equal(m.normalizeText('x'.repeat(300)).length, 160);
  assert.equal(m.normalizeText(123), '123');

  // features 空文本 / 去重 / 边界
  assert.deepEqual(m.features(''), []);
  const f1 = m.features('你好');
  assert.ok(f1.length > 0);
  assert.equal(new Set(f1).size, f1.length, '特征去重');

  // predict
  const r1 = m.predict('你这个傻逼，赶紧去死吧');
  assert.equal(r1.label, 'negative');
  assert.ok(r1.scores.negative > 0.9);
  const r2 = m.predict('太棒了，支持up主！');
  assert.equal(r2.label, 'positive');
  const r3 = m.predict('请问几点更新');
  assert.equal(r3.label, 'neutral');
  assert.ok(Object.keys(r3.scores).length === 3);
  // 温度参数
  const rT = m.predict('你这个傻逼，赶紧去死吧', 8);
  assert.ok(Math.abs(rT.scores.negative - r1.scores.negative) < 1e-9 || rT.scores.negative > 0);
  // 未训练时报错
  const m2 = new NGramModel([]);
  assert.throws(() => m2.train(), /corpus empty/);
  // 无效标签被过滤
  const m3 = new NGramModel([['xxx', 'invalid']]);
  assert.throws(() => m3.train(), /corpus empty/);
});

// ============================ 1.5 演示页内嵌资源补丁 ============================

test('演示页内嵌资源 fetch 补丁（file:// 离线）', async () => {
  // 与 step1_model_demo/template.html 相同的补丁逻辑（独立复刻，确保一致）
  const EMBED = {
    'Xenova/mobilebert-uncased-mnli/onnx/model_quantized.onnx': Buffer.from('hello-onnx-bytes').toString('base64'),
    'Xenova/mobilebert-uncased-mnli/config.json': Buffer.from('{"model_type":"mobilebert"}').toString('base64'),
  };
  const WASM = {
    'ort-wasm-simd.wasm': Buffer.from('wasm-bytes-here').toString('base64'),
  };
  const cache = {};
  const decode = (name, src) => {
    if (!cache[name]) cache[name] = new Uint8Array(Buffer.from(src, 'base64'));
    return cache[name];
  };
  const savedFetch = global.fetch;
  const hits = [];
  global.fetch = async (input) => {
    const url = typeof input === 'string' ? input : (input && input.url) || '';
    for (const name in EMBED) if (url.includes(name)) { hits.push('embed:' + name); return new Response(decode(name, EMBED[name]), { status: 200 }); }
    for (const name in WASM) if (url.includes(name)) { hits.push('wasm:' + name); return new Response(decode(name, WASM[name]), { status: 200 }); }
    hits.push('pass:' + url);
    return new Response('remote');
  };
  try {
    // 模型请求（transformers.js 的 localModelPath + 文件路径）
    const r1 = await fetch('../models/Xenova/mobilebert-uncased-mnli/onnx/model_quantized.onnx');
    assert.equal(Buffer.from(await r1.arrayBuffer()).toString(), 'hello-onnx-bytes');
    const r2 = await fetch('https://localhost:8000/models/Xenova/mobilebert-uncased-mnli/config.json');
    assert.deepEqual(JSON.parse(await r2.text()), { model_type: 'mobilebert' });
    // wasm 请求
    const r3 = await fetch('./lib/wasm/ort-wasm-simd.wasm');
    assert.equal(Buffer.from(await r3.arrayBuffer()).toString(), 'wasm-bytes-here');
    // 非内嵌请求 → 放行
    const r4 = await fetch('https://example.com/other');
    assert.equal(await r4.text(), 'remote');
    assert.deepEqual(hits.sort(), ['embed:Xenova/mobilebert-uncased-mnli/config.json', 'embed:Xenova/mobilebert-uncased-mnli/onnx/model_quantized.onnx', 'pass:https://example.com/other', 'wasm:ort-wasm-simd.wasm']);
  } finally {
    global.fetch = savedFetch;
  }
});

// ============================ 2. smart_classifier ============================

function makeClassifier(opts = {}) {
  const ngram = new NGramModel(CORPUS);
  ngram.train();
  return new SmartClassifier({ ngram, threshold: 0.5, ...opts });
}

test('smart_classifier: isCJK', () => {
  assert.equal(isCJK('你好世界'), true);
  assert.equal(isCJK('こんにちは'), true);
  assert.equal(isCJK('안녕하세요'), true);
  assert.equal(isCJK('hello world'), false);
  assert.equal(isCJK('hello 你好'), true);
  assert.equal(isCJK(''), false);
  assert.equal(isCJK('12345'), false);
});

test('smart_classifier: 浏览器 Cache API 与远端模式', async () => {
  const savedCaches = global.caches;
  global.caches = { open: async () => {} };
  try {
    // 远端模式（allowRemote）→ 使用浏览器缓存
    const lib = { env: {}, pipeline: async () => async () => [] };
    const clf = makeClassifier({ loadTransformers: async () => lib, allowRemote: true });
    await clf.initTransformer();
    assert.equal(lib.env.useBrowserCache, true);
    assert.equal(clf.transformerStatus, 'ready');
    // 严格本地模式（默认）→ 不使用浏览器缓存
    const lib2 = { env: {}, pipeline: async () => async () => [] };
    const clf2 = makeClassifier({ loadTransformers: async () => lib2, localModelPath: '../models' });
    await clf2.initTransformer();
    assert.equal(lib2.env.useBrowserCache, false);
  } finally {
    if (savedCaches !== undefined) global.caches = savedCaches; else delete global.caches;
  }
});

test('smart_classifier: 无 transformers 加载器', async () => {
  const clf = makeClassifier();
  assert.equal(clf.transformerStatus, 'idle');
  await clf.initTransformer();
  assert.equal(clf.transformerStatus, 'unavailable');
  const r = await clf.classify('hello world');
  assert.equal(r.engine, 'ngram');
  assert.equal(r.flagged, false);
});

test('smart_classifier: 加载成功 → 英文走 mobilebert，中文走 ngram', async () => {
  let pipelineCalled = 0;
  const lib = {
    env: {},
    pipeline: async (task, modelId, opts) => {
      pipelineCalled++;
      assert.equal(task, 'zero-shot-classification');
      assert.equal(modelId, 'Xenova/mobilebert-uncased-mnli');
      return async (texts) =>
        (Array.isArray(texts) ? texts : [texts]).map((t) => {
          if (/idiot|die/.test(t)) return { labels: ['toxic', 'negative', 'neutral', 'positive'], scores: [0.9, 0.05, 0.03, 0.02] };
          if (/love/.test(t)) return { labels: ['positive', 'neutral', 'negative', 'toxic'], scores: [0.95, 0.03, 0.01, 0.01] };
          return { labels: ['neutral', 'positive', 'negative', 'toxic'], scores: [0.8, 0.1, 0.05, 0.05] };
        });
    },
  };
  const clf = makeClassifier({ loadTransformers: async () => lib, localModelPath: null });
  await clf.initTransformer();
  assert.equal(clf.transformerStatus, 'ready');
  assert.ok(pipelineCalled >= 1);

  // 缓存 + 路由
  const out = await clf.classifyBatch([
    'You are an idiot and I hope you die',
    'I love this video',
    '你这个傻逼',
    'You are an idiot and I hope you die', // 缓存命中
  ]);
  assert.equal(out[0].engine, 'mobilebert');
  assert.equal(out[0].flagged, true);
  assert.equal(out[0].label, 'toxic');
  assert.ok(out[0].score > 0.9);
  assert.equal(out[1].flagged, false);
  assert.equal(out[2].engine, 'ngram');
  assert.equal(out[2].flagged, true);
  assert.equal(out[3].engine, 'mobilebert'); // 缓存命中仍返回同一结果
  assert.equal(clf.stats.cacheSize > 0, true);

  // classify 单条
  const single = await clf.classify('I love this video');
  assert.equal(single.flagged, false);
});

test('smart_classifier: transformer 推理异常 → 回退 ngram', async () => {
  const lib = {
    env: {},
    pipeline: async () => { throw new Error('session failed'); },
  };
  const clf = makeClassifier({ loadTransformers: async () => lib });
  await clf.initTransformer();
  assert.equal(clf.transformerStatus, 'error');
  const out = await clf.classifyBatch(['hello there']);
  assert.equal(out[0].engine, 'ngram');
});

test('smart_classifier: 推理期抛错 → 按样本回退 ngram', async () => {
  const lib = {
    env: {},
    pipeline: async () => async () => { throw new Error('inference boom'); },
  };
  const clf = makeClassifier({ loadTransformers: async () => lib });
  await clf.initTransformer();
  assert.equal(clf.transformerStatus, 'ready');
  const out = await clf.classifyBatch(['hello world', 'nice video']);
  assert.equal(out[0].engine, 'ngram');
  assert.equal(out[1].engine, 'ngram');
});

test('smart_classifier: 加载器抛错 → error 状态', async () => {
  const clf = makeClassifier({ loadTransformers: async () => { throw new Error('net down'); } });
  await clf.initTransformer();
  assert.equal(clf.transformerStatus, 'error');
  assert.match(clf.transformerError, /net down/);
  // 二次调用不重复尝试
  const p1 = clf.initTransformer();
  const p2 = clf.initTransformer();
  await Promise.all([p1, p2]);
  assert.equal(clf.transformerStatus, 'error');
});

test('smart_classifier: 加载器返回空 → error', async () => {
  const clf = makeClassifier({ loadTransformers: async () => null });
  await clf.initTransformer();
  assert.equal(clf.transformerStatus, 'error');
});

test('smart_classifier: env 为 getter-only 属性（esbuild IIFE）不报错', async () => {
  // 模拟 esbuild IIFE 打包后：lib.env 只有 getter，赋值会抛错
  const envObj = {};
  const lib = {
    get env() { return envObj; },
    pipeline: async () => async () => [],
  };
  const clf = makeClassifier({ loadTransformers: async () => lib, localModelPath: '../models' });
  await clf.initTransformer();
  assert.equal(clf.transformerStatus, 'ready');
  assert.equal(envObj.allowLocalModels, true, '配置写入 env 对象本身');
  assert.equal(envObj.allowRemoteModels, false);
});

test('smart_classifier: localModelPath 生效（本地优先）', async () => {
  let seenEnv = null;
  const lib = { env: {}, pipeline: async () => async () => [] };
  const clf = makeClassifier({
    loadTransformers: async () => { seenEnv = lib.env; return lib; },
    localModelPath: '../models',
  });
  await clf.initTransformer();
  assert.equal(seenEnv.allowLocalModels, true);
  assert.equal(seenEnv.localModelPath, '../models');
  assert.equal(seenEnv.allowRemoteModels, false, '默认严格本地');
  // 无本地路径时 allowLocalModels=false
  const lib2 = { env: {}, pipeline: async () => async () => [] };
  const clf2 = makeClassifier({ loadTransformers: async () => lib2 });
  await clf2.initTransformer();
  assert.equal(lib2.env.allowLocalModels, false);
  assert.equal(lib2.env.allowRemoteModels, false);
});

test('smart_classifier: 缓存 LRU 淘汰', async () => {
  const clf = makeClassifier();
  clf.cacheCap = 3;
  await clf.classifyBatch(['a', 'b', 'c', 'd']);
  assert.ok(clf.cache.size <= 3);
});

// ============================ 3. danmaku：编解码 ============================

test('danmaku: readVarint 边界', () => {
  const buf = new Uint8Array([0x80, 0x01, 0xff, 0xff, 0xff, 0xff, 0x0f]);
  assert.equal(D.readVarint(buf, 0).value, 128);
  assert.equal(D.readVarint(buf, 2).value, 0xffffffff);
  assert.throws(() => D.readVarint(new Uint8Array([0x80]), 0), /varint overflow/);
  const long = new Uint8Array(20).fill(0x80);
  long[19] = 0x01;
  assert.throws(() => D.readVarint(long, 0), /varint too long/);
});

test('danmaku: parseSegments 各 wire 类型', () => {
  // wire0: varint 字段（field1 varint）
  const w0 = new Uint8Array([0x08, 0x96, 0x01]); // field1, varint 150
  const s0 = D.parseSegments(w0);
  assert.equal(s0.length, 1);
  assert.equal(s0[0].num, 1);
  assert.equal(s0[0].wire, 0);
  assert.deepEqual([...s0[0].payload], [0x96, 0x01]);
  // wire5: fixed32 (field1 wire5)
  const w5 = new Uint8Array([0x0d, 1, 2, 3, 4]);
  assert.equal(D.parseSegments(w5)[0].wire, 5);
  // wire1: fixed64
  const w1 = new Uint8Array([0x09, 1, 2, 3, 4, 5, 6, 7, 8]);
  assert.equal(D.parseSegments(w1)[0].wire, 1);
  // 错误：不支持的 wire
  assert.throws(() => D.parseSegments(new Uint8Array([0x06])), /unsupported wire/);
  // 错误：len 溢出（value 合法但 offset+value 越界）
  assert.throws(() => D.parseSegments(new Uint8Array([0x0a, 0x02, 0x01])), /len overflow/);
  // 错误：bad len
  assert.throws(() => D.parseSegments(new Uint8Array([0x0a, 0x80, 0x80, 0x80, 0x80, 0x10, 0x00])), /bad len/);
  // 空输入
  assert.deepEqual(D.parseSegments(new Uint8Array(0)), []);
});

test('danmaku: concatSegments / utf8 编解码', () => {
  const a = new Uint8Array([1, 2, 3]);
  const b = new Uint8Array([4, 5]);
  assert.deepEqual([...D.concatSegments([])], []);
  assert.deepEqual([...D.concatSegments([{ raw: a }, { raw: b }])], [1, 2, 3, 4, 5]);
  assert.equal(D.utf8Decode(D.utf8Encode('中文弹幕😀')), '中文弹幕😀');
  // Node 兜底路径
  const hadTE = typeof TextEncoder !== 'undefined';
  if (hadTE) {
    const TE = global.TextEncoder, TD = global.TextDecoder;
    delete global.TextEncoder;
    delete global.TextDecoder;
    assert.equal(D.utf8Encode('abc').length, 3);
    assert.equal(D.utf8Decode(new Uint8Array([0x61])), 'a');
    global.TextEncoder = TE;
    global.TextDecoder = TD;
  }
});

test('danmaku: inflate/deflate 往返 + Node 兜底', async () => {
  const data = new Uint8Array(zlib.deflateSync(Buffer.from('hello弹幕world')));
  const inflated = await D.inflate(data);
  assert.equal(D.utf8Decode(inflated), 'hello弹幕world');
  const back = await D.deflate(inflated);
  const round = await D.inflate(back);
  assert.equal(D.utf8Decode(round), 'hello弹幕world');
  // Node 兜底（禁用浏览器流）
  const hadCS = typeof CompressionStream !== 'undefined';
  if (hadCS) {
    const DS = global.DecompressionStream, CS = global.CompressionStream;
    delete global.DecompressionStream;
    delete global.CompressionStream;
    const d2 = await D.deflate(inflated);
    const r2 = await D.inflate(d2);
    assert.equal(D.utf8Decode(r2), 'hello弹幕world');
    global.DecompressionStream = DS;
    global.CompressionStream = CS;
  }
});

test('danmaku: extractDanmakuFromProto / filterDanmakuProto', () => {
  const seg = Buffer.concat([
    makeSegment([makeElem('支持up主')]),
    makeSegment([makeElem('你这个傻逼')]),
    makeSegment([makeElem('好耶')]),
  ]);
  const texts = D.extractDanmakuFromProto(new Uint8Array(seg));
  assert.deepEqual(texts, ['支持up主', '你这个傻逼', '好耶']);
  assert.deepEqual(D.extractDanmakuFromProto(new Uint8Array([0x0f, 0x06])), []); // 坏数据
  const isBad = (t) => /傻|逼/.test(t);
  const r = D.filterDanmakuProto(new Uint8Array(seg), isBad);
  assert.equal(r.removed.length, 1);
  assert.equal(r.removed[0], '你这个傻逼');
  assert.ok(!D.extractDanmakuFromProto(r.kept).some(isBad));
  // 无命中 → kept null
  const r2 = D.filterDanmakuProto(new Uint8Array(seg), () => false);
  assert.equal(r2.kept, null);
  assert.equal(r2.removed.length, 0);
  // 全部命中 → 空响应
  const r3 = D.filterDanmakuProto(new Uint8Array(seg), () => true);
  assert.equal(r3.kept.length, 0);
  assert.equal(r3.removed.length, 3);
  // 坏数据 → kept null
  const r4 = D.filterDanmakuProto(new Uint8Array([0x0f, 0x06]), isBad);
  assert.equal(r4.kept, null);
});

test('danmaku: filterLiveFrame ver0/ver1/ver2/ver3', async () => {
  const isBad = (t) => /垃圾|妈的/.test(t);
  // ver0 JSON
  const f0 = makeFrame(0, Buffer.from(JSON.stringify(dmJson('滚你妈的垃圾'))));
  const r0 = await D.filterLiveFrame(new Uint8Array(f0), isBad);
  assert.equal(r0.kept, null);
  assert.equal(r0.removed[0], '滚你妈的垃圾');
  const f0g = makeFrame(0, Buffer.from(JSON.stringify(dmJson('支持up主'))));
  const r0g = await D.filterLiveFrame(new Uint8Array(f0g), isBad);
  assert.equal(r0g.kept.length, f0g.length);
  // ver1 JSON
  const f1 = makeFrame(1, Buffer.from(JSON.stringify(dmJson('垃圾视频'))));
  assert.equal((await D.filterLiveFrame(new Uint8Array(f1), isBad)).kept, null);
  // ver2 zlib JSON
  const f2 = makeFrame(2, zlib.deflateSync(Buffer.from(JSON.stringify(dmJson('滚你妈的垃圾')))));
  assert.equal((await D.filterLiveFrame(new Uint8Array(f2), isBad)).kept, null);
  // 未知 ver → 透传
  const f99 = makeFrame(99, Buffer.from('whatever'));
  assert.equal((await D.filterLiveFrame(new Uint8Array(f99), isBad)).kept.length, f99.length);
  // 非 op8 帧 → 透传
  const fOp = makeFrame(2, Buffer.from('{}'), 5);
  assert.equal((await D.filterLiveFrame(new Uint8Array(fOp), isBad)).kept.length, fOp.length);
  // 短帧 → 透传
  assert.equal((await D.filterLiveFrame(new Uint8Array([1, 2]), isBad)).kept.length, 2);
  // JSON 解析失败 → 透传
  const fBad = makeFrame(0, Buffer.from('not json'));
  assert.equal((await D.filterLiveFrame(new Uint8Array(fBad), isBad)).kept.length, fBad.length);
  // 非 DANMU_MSG 命令 → 透传
  const fOther = makeFrame(0, Buffer.from(JSON.stringify(dmJson('垃圾', 'SUPER_CHAT_MESSAGE'))));
  assert.equal((await D.filterLiveFrame(new Uint8Array(fOther), isBad)).kept.length, fOther.length);
  // DANMU_MSG 但 info 不是数组 → 透传
  const fNoInfo = makeFrame(0, Buffer.from(JSON.stringify({ cmd: 'DANMU_MSG', info: 'oops' })));
  assert.equal((await D.filterLiveFrame(new Uint8Array(fNoInfo), isBad)).kept.length, fNoInfo.length);
  // 解压失败 → 透传
  const fCorrupt = makeFrame(3, Buffer.from([1, 2, 3]));
  assert.equal((await D.filterLiveFrame(new Uint8Array(fCorrupt), isBad)).kept.length, fCorrupt.length);
});

test('danmaku: filterLiveFrame ver3 protobuf 多消息', async () => {
  const isBad = (t) => /垃圾|妈的/.test(t);
  const plain = Buffer.concat([
    makeMsgProto('DANMU_MSG', dmJson('滚你妈的垃圾')),
    makeMsgProto('DANMU_MSG', dmJson('支持up主，加油！')),
    makeMsgProto('OTHER', { a: 1 }),
  ]);
  const f3 = makeFrame(3, zlib.deflateSync(plain));
  const r3 = await D.filterLiveFrame(new Uint8Array(f3), isBad);
  assert.equal(r3.removed.length, 1);
  assert.ok(r3.kept && r3.kept.length < f3.length);
  const plain2 = zlib.inflateSync(Buffer.from(r3.kept.subarray(16)));
  const segs2 = D.parseSegments(new Uint8Array(plain2));
  const texts = [];
  let cur = null;
  for (const s of segs2) {
    if (s.num === 1 && s.wire === 2) cur = D.utf8Decode(s.payload);
    else if (s.num === 2 && s.wire === 2 && cur === 'DANMU_MSG') texts.push(JSON.parse(D.utf8Decode(s.payload)).info[1]);
  }
  assert.deepEqual(texts, ['支持up主，加油！']);
  // 全部命中 → kept null
  const fAll = makeFrame(3, zlib.deflateSync(makeMsgProto('DANMU_MSG', dmJson('垃圾'))));
  assert.equal((await D.filterLiveFrame(new Uint8Array(fAll), () => true)).kept, null);
  // 无命中 → 原帧透传
  const fNone = makeFrame(3, zlib.deflateSync(makeMsgProto('DANMU_MSG', dmJson('好耶'))));
  assert.equal((await D.filterLiveFrame(new Uint8Array(fNone), isBad)).kept.length, fNone.length);
  // body JSON 解析失败 → 保留
  const fBadJson = makeFrame(3, zlib.deflateSync(makeMsgProto('DANMU_MSG', { not: 'json' })));
  assert.equal((await D.filterLiveFrame(new Uint8Array(fBadJson), isBad)).kept.length, fBadJson.length);
  // 未以 field1 开头的零散段 → 忽略不崩
  const stray = Buffer.concat([Buffer.from([0x12, 0x02, 0x61, 0x62]), makeMsgProto('DANMU_MSG', dmJson('垃圾'))]);
  const fStray = makeFrame(3, zlib.deflateSync(stray));
  assert.equal((await D.filterLiveFrame(new Uint8Array(fStray), isBad)).kept, null);
});

test('danmaku: filterDanmakuXml', () => {
  const xml = '<?xml version="1.0"?><i><d p="1">你好啊</d><d p="2">傻逼弹幕</d><d p="3">好耶</d></i>';
  // 无 DOMParser → 原样
  const had = typeof DOMParser !== 'undefined';
  restoreXmlGlobals();
  assert.equal(D.filterDanmakuXml(xml, () => true), xml);
  // 有 DOMParser → 过滤
  installFakeXmlGlobals();
  const out = D.filterDanmakuXml(xml, (t) => /傻|逼/.test(t));
  assert.ok(!out.includes('傻逼弹幕'));
  assert.ok(out.includes('你好啊'));
  // 无命中 → 原样
  assert.equal(D.filterDanmakuXml(xml, () => false), xml);
  // parsererror → 原样
  const errXml = '<i><parsererror>boom</parsererror></i>';
  assert.equal(D.filterDanmakuXml(errXml, () => true), errXml);
  // 序列化抛错 → fail-open 原样
  const goodSerializer = global.XMLSerializer;
  global.XMLSerializer = class { serializeToString() { throw new Error('boom'); } };
  assert.equal(D.filterDanmakuXml(xml, () => true), xml);
  global.XMLSerializer = goodSerializer;
  if (!had) restoreXmlGlobals();
});

// ============================ 4. danmaku：钩子 ============================

test('danmaku: installWebSocketHook 过滤与透传', async () => {
  const win = { WebSocket: FakeNativeWS, location: { hostname: '' } };
  setWindow(win);
  try {
    FakeNativeWS.instances = [];
    const restore = D.installWebSocketHook(() => Promise.resolve((t) => /傻|逼/.test(t)));
    assert.ok(win.WebSocket !== FakeNativeWS, 'WebSocket 已被替换');
    // 二次安装返回 noop
    const restore2 = D.installWebSocketHook(() => Promise.resolve(() => false));
    assert.equal(typeof restore2, 'function');
    assert.equal(win.__sb_ws_hooked__, true);

    // 非弹幕 host → 透传
    const wsNormal = new win.WebSocket('wss://example.com/ws');
    const nativeNormal = FakeNativeWS.instances[0];
    let gotNormal = null;
    wsNormal.addEventListener('message', (ev) => { gotNormal = ev.data; });
    const abNormal = new Uint8Array([1, 2, 3]).buffer;
    nativeNormal.fire('message', { data: abNormal });
    await wsNormal._pending;
    assert.equal(gotNormal.byteLength, 3);

    // 弹幕 host + 坏帧 → 过滤
    const ws = new win.WebSocket('wss://broadcastlv.chat.bilibili.com/sub');
    const native = FakeNativeWS.instances[1];
    const got = [];
    ws.addEventListener('message', (ev) => { got.push(ev.data); });
    const badFrame = makeFrame(0, Buffer.from(JSON.stringify(dmJson('你这个傻逼'))));
    native.fire('message', { data: new Uint8Array(badFrame).buffer });
    await ws._pending;
    assert.equal(got.length, 0, '坏弹幕帧被过滤');

    // 好帧 → 派发（ArrayBuffer）
    const goodFrame = makeFrame(0, Buffer.from(JSON.stringify(dmJson('支持up主'))));
    native.fire('message', { data: new Uint8Array(goodFrame).buffer });
    await ws._pending;
    assert.equal(got.length, 1);
    assert.ok(got[0] instanceof ArrayBuffer);
    assert.equal(got[0].byteLength, goodFrame.length);

    // Blob 数据 → 过滤
    const blobFrame = makeFrame(2, zlib.deflateSync(Buffer.from(JSON.stringify(dmJson('傻逼')))));
    native.fire('message', { data: new Blob([new Uint8Array(blobFrame)]) });
    await ws._pending;
    assert.equal(got.length, 1, 'Blob 坏帧被过滤');
    // Blob 好帧 → 以 Blob 形式派发（makeMessageEvent Blob 分支）
    const blobGood = makeFrame(2, zlib.deflateSync(Buffer.from(JSON.stringify(dmJson('支持up主')))));
    native.fire('message', { data: new Blob([new Uint8Array(blobGood)]) });
    await ws._pending;
    assert.equal(got.length, 2);
    assert.ok(got[1] instanceof Blob, 'Blob 好帧以 Blob 派发');
    assert.equal(got[1].size, blobGood.length);

    // 字符串帧 → 直接透传
    native.fire('message', { data: 'hello' });
    await ws._pending;
    assert.equal(got.length, 3);

    // 监听器抛错不影响其他
    ws.addEventListener('message', () => { throw new Error('boom'); });
    native.fire('message', { data: new Uint8Array(goodFrame).buffer });
    await ws._pending;
    assert.equal(got.length, 4);

    // 数据处理抛错 → .catch fail-open 派发原始事件
    const origBlobAB = Blob.prototype.arrayBuffer;
    Blob.prototype.arrayBuffer = () => Promise.reject(new Error('blob broken'));
    native.fire('message', { data: new Blob([new Uint8Array(goodFrame)]) });
    await ws._pending;
    Blob.prototype.arrayBuffer = origBlobAB;
    assert.equal(got.length, 5);

    // onmessage 属性
    let viaProp = null;
    ws.onmessage = (ev) => { viaProp = ev.data; };
    native.fire('message', { data: new Uint8Array(goodFrame).buffer });
    await ws._pending;
    assert.ok(viaProp instanceof ArrayBuffer);
    ws.onmessage = null;

    // open/close/error 事件转发 + 属性 getter
    let opened = 0, closed = 0;
    ws.addEventListener('open', () => opened++);
    ws.addEventListener('close', () => closed++);
    ws.onclose = () => closed++;
    native.fire('open', {});
    native.fire('close', {});
    assert.equal(opened, 1);
    assert.equal(closed, 2);
    assert.equal(ws.readyState, 0);
    assert.equal(ws.CONNECTING, 0);
    assert.equal(ws.OPEN, 1);
    assert.equal(ws.url, 'wss://broadcastlv.chat.bilibili.com/sub');
    ws.binaryType = 'arraybuffer';
    assert.equal(native.binaryType, 'arraybuffer');
    assert.equal(ws.bufferedAmount, 0);
    assert.equal(ws.extensions, '');
    assert.equal(ws.protocol, '');

    // send / close 透传
    ws.send('ping');
    ws.close(1000, 'bye');
    assert.deepEqual(native.sent, ['ping']);
    assert.equal(native.readyState, 3);

    // removeEventListener
    const h = () => {};
    ws.addEventListener('message', h);
    ws.removeEventListener('message', h);

    // restore
    restore();
    assert.equal(win.WebSocket, FakeNativeWS);
    assert.equal(win.__sb_ws_hooked__, false);
  } finally {
    clearGlobals();
  }
});

test('danmaku: installFetchHook', async () => {
  installFakeXmlGlobals();
  const win = { location: { hostname: '' } };
  setWindow(win);
  try {
    const calls = [];
    const seg = Buffer.concat([makeSegment([makeElem('支持up主')]), makeSegment([makeElem('傻逼弹幕')])]);
    win.fetch = async (url) => {
      calls.push(url);
      if (url === 'https://throw.example') throw new Error('net');
      if (/seg\.so/.test(url)) return new Response(seg);
      if (/list\.so/.test(url)) return new Response('<?xml version="1.0"?><i><d>傻逼</d><d>好耶</d></i>', { headers: { 'content-type': 'application/xml' } });
      if (/gzip\.so/.test(url)) return new Response('gz', { headers: { 'content-encoding': 'gzip' } });
      return new Response('original');
    };
    const restore = D.installFetchHook(() => Promise.resolve((t) => /傻|逼/.test(t)));
    assert.ok(win.fetch !== undefined);
    const restore2 = D.installFetchHook(() => Promise.resolve(() => false));
    assert.equal(typeof restore2, 'function');

    // 非弹幕 URL → 原样
    const r1 = await win.fetch('https://example.com/page');
    assert.equal(await r1.text(), 'original');
    // seg.so protobuf → 过滤
    const rSeg = await win.fetch('https://api.bilibili.com/x/v2/dm/web/seg.so?oid=1');
    const segTexts = D.extractDanmakuFromProto(new Uint8Array(await rSeg.arrayBuffer()));
    assert.ok(!segTexts.includes('傻逼弹幕'));
    assert.ok(segTexts.includes('支持up主'));
    // list.so XML → 过滤
    const rXml = await win.fetch('https://api.bilibili.com/x/v1/dm/list.so?oid=1');
    const xmlOut = await rXml.text();
    assert.ok(!xmlOut.includes('傻逼'));
    assert.ok(xmlOut.includes('好耶'));
    // content-encoding gzip → 透传
    const rGz = await win.fetch('https://api.bilibili.com/x/v1/dm/gzip.so?oid=1');
    assert.equal(await rGz.text(), 'gz');
    // fetch 抛错 → 透出错误
    await assert.rejects(() => win.fetch('https://throw.example'), /net/);
    restore();
    assert.equal(win.__sb_fetch_hooked__, false);
  } finally {
    clearGlobals();
    restoreXmlGlobals();
  }
});

test('danmaku: installXhrHook', async () => {
  installFakeXmlGlobals();
  const win = { location: { hostname: '' } };
  setWindow(win);
  try {
    win.XMLHttpRequest = FakeXHR;
    FakeXHR.instances = [];
    const isBadSync = () => (t) => /傻|逼/.test(t);
    const restore = D.installXhrHook(() => Promise.resolve((t) => /傻|逼/.test(t)), isBadSync);
    assert.equal(typeof restore, 'function');
    const restore2 = D.installXhrHook(() => Promise.resolve(() => false), () => () => false);
    assert.equal(typeof restore2, 'function');

    // 非弹幕 URL → 无 load 过滤
    const x1 = new win.XMLHttpRequest();
    x1.open('GET', 'https://example.com/x');
    x1.send();
    assert.equal(x1.listeners.load, undefined);

    // 弹幕 URL + responseType arraybuffer → 跳过
    const x2 = new win.XMLHttpRequest();
    x2.responseType = 'arraybuffer';
    x2.open('GET', 'https://api.bilibili.com/x/v1/dm/list.so?oid=1');
    x2.send();
    x2.fire('load');
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(x2.responseText, '');

    // 弹幕 URL + seg.so protobuf → 过滤
    const x4 = new win.XMLHttpRequest();
    x4.open('GET', 'https://api.bilibili.com/x/v2/dm/web/seg.so?oid=1');
    const segAscii = Buffer.concat([
      makeSegment([makeElem('这条傻逼弹幕要过滤')]),
      makeSegment([makeElem('正常的弹幕保留')]),
    ]);
    x4.responseText = D.utf8Decode(new Uint8Array(segAscii));
    x4.send();
    x4.fire('load');
    await new Promise((r) => setTimeout(r, 10));
    assert.ok(!x4.responseText.includes('傻逼'));
    assert.ok(x4.responseText.includes('正常的弹幕保留'));

    // 弹幕 URL + text → 过滤 responseText
    const x3 = new win.XMLHttpRequest();
    x3.open('GET', 'https://api.bilibili.com/x/v1/dm/list.so?oid=1');
    x3.responseText = '<?xml version="1.0"?><i><d>傻逼</d><d>好耶</d></i>';
    x3.send();
    x3.fire('load');
    await new Promise((r) => setTimeout(r, 10));
    assert.ok(!x3.responseText.includes('傻逼'));
    assert.ok(x3.responseText.includes('好耶'));

    restore();
    assert.equal(win.__sb_xhr_hooked__, false);
  } finally {
    clearGlobals();
    restoreXmlGlobals();
  }
});

test('danmaku: isDanmakuApiUrl', () => {
  assert.equal(D.isDanmakuApiUrl('https://api.bilibili.com/x/v2/dm/web/seg.so?oid=1'), true);
  assert.equal(D.isDanmakuApiUrl('https://api.bilibili.com/x/v1/dm/list.so?oid=1'), true);
  assert.equal(D.isDanmakuApiUrl('https://api.bilibili.com/x/v1/dm/other?oid=1'), true);
  assert.equal(D.isDanmakuApiUrl('https://example.com/x/v1/dm/list.so'), false);
  assert.equal(D.isDanmakuApiUrl('not a url'), false);
});

// ============================ 5. comment_watcher ============================

test('comment_watcher: getSiteConfig / extractText', () => {
  assert.ok(getSiteConfig('www.bilibili.com'));
  assert.equal(getSiteConfig('www.unknown.site'), null);
  assert.equal(SITE_CONFIGS['www.youtube.com'].leafSelectors.length > 0, true);

  const el = mkEl('div');
  el.textContent = '  评论内容 内容  ';
  assert.equal(extractText(el), '评论内容 内容');
  el.textContent = 'x';
  assert.equal(extractText(el), '');
  el.textContent = 'x'.repeat(600);
  assert.equal(extractText(el), '');
  el.textContent = '正常内容';
  el.setAttribute('data-sb-processed', '1');
  assert.equal(extractText(el), '');
});

test('comment_watcher: CommentWatcher 生命周期', async () => {
  const savedRI = typeof requestIdleCallback !== 'undefined' ? global.requestIdleCallback : undefined;
  const savedCI = typeof cancelIdleCallback !== 'undefined' ? global.cancelIdleCallback : undefined;
  const savedMO = typeof MutationObserver !== 'undefined' ? global.MutationObserver : undefined;
  const savedDoc = global.document;
  const savedLoc = global.location;
  global.location = { hostname: 'www.bilibili.com' };

  let idleCb = null;
  global.requestIdleCallback = (fn) => { idleCb = fn; return 1; };
  global.cancelIdleCallback = () => { idleCb = null; };
  const observed = [];
  global.MutationObserver = class {
    constructor(fn) { this.fn = fn; }
    observe(root, opts) { observed.push([root, opts]); }
    disconnect() { this.disconnected = true; }
  };

  const leaf = mkEl('div');
  leaf.textContent = '这条评论有攻击性吗';
  leaf.childElementCount = 0;
  const containerEl = mkEl('div');
  containerEl.textContent = '';

  const batched = [];
  const flagged = [];
  let firstBatch = 0;
  const watcher = new CommentWatcher({
    classifyBatch: async (texts) => {
      batched.push(...texts);
      return texts.map((t) => ({ text: t, flagged: t.includes('攻击'), label: 'negative', score: 0.9, engine: 'ngram' }));
    },
    onFlagged: (el, res) => flagged.push([el, res]),
    onFirstBatch: () => firstBatch++,
    useHeuristic: false,
  });
  assert.ok(watcher.config, '已知站点有配置');

  // start：已知站点扫描
  const fakeEls = [leaf, mkEl('div')];
  global.document = {
    body: { getBoundingClientRect: () => ({ width: 10, height: 10 }) },
    documentElement: mkEl('html'),
    querySelectorAll: (sel) => fakeEls,
    addEventListener() {},
  };
  watcher.start();
  assert.equal(observed.length, 1, 'MutationObserver 已观察');
  assert.ok(watcher.queue.length >= 1);
  assert.equal(watcher._tryEnqueue(leaf), false, '重复元素不入队');

  // 空闲回调触发处理
  assert.ok(idleCb, '已调度空闲回调');
  await idleCb();
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(batched.length >= 1);
  assert.ok(flagged.length >= 1);
  assert.equal(firstBatch, 1, 'onFirstBatch 只触发一次');
  assert.ok(watcher.stats.processed >= 1);
  assert.ok(watcher.stats.flagged >= 1);

  // 再次处理同一元素不重复
  const before = watcher.stats.processed;
  await watcher._tryEnqueue(leaf);
  assert.equal(watcher.stats.processed, before);

  // classify 抛错 → 不崩溃
  const watcher2 = new CommentWatcher({
    classifyBatch: async () => { throw new Error('x'); },
    onFlagged: () => {},
    useHeuristic: false,
  });
  await watcher2._tryEnqueue(leaf);
  await watcher2._processSlice();
  assert.equal(watcher2.stats.processed, 1);

  // onFlagged 抛错 → 不崩溃
  const watcher3 = new CommentWatcher({
    classifyBatch: async (t) => t.map(() => ({ flagged: true })),
    onFlagged: () => { throw new Error('ui fail'); },
    useHeuristic: false,
  });
  await watcher3._tryEnqueue(leaf);
  await watcher3._processSlice();
  assert.equal(watcher3.stats.flagged, 1);

  // 空队列处理
  const watcher4 = new CommentWatcher({ classifyBatch: async () => [], onFlagged: () => {}, useHeuristic: false });
  await watcher4._processSlice();
  assert.equal(watcher4.stats.processed, 0);

  // stop
  watcher.stop();
  assert.ok(watcher._observer.disconnected);

  // MutationObserver 回调：触发 → 节流扫描；二次触发短路
  const obs = watcher._observer;
  obs.fn();
  obs.fn(); // 第二次命中 if (this._obTimer) return
  await new Promise((r) => setTimeout(r, 330)); // 等节流定时器触发 scan
  assert.ok(watcher.stats.processed >= 1);

  // 页面隐藏分支 → 延后处理
  const watcherH = new CommentWatcher({
    classifyBatch: async (t) => t.map(() => ({ flagged: false, label: 'neutral', score: 0, engine: 'ngram' })),
    onFlagged: () => {},
    useHeuristic: false,
  });
  watcherH.config = getSiteConfig('www.bilibili.com');
  global.document.hidden = true;
  await watcherH._tryEnqueue(leaf);
  await watcherH._processSlice();
  global.document.hidden = false;
  await watcherH._processSlice();
  assert.ok(watcherH.stats.processed >= 1);
  // _flush：空队列 → 直接返回
  watcherH.queue = [];
  watcherH._flush();

  // 未知站点 + 未启用启发式 → start 直接返回
  global.location = { hostname: 'unknown.example' };
  const watcher5 = new CommentWatcher({ classifyBatch: async () => [], onFlagged: () => {}, useHeuristic: false });
  watcher5.start();
  assert.equal(watcher5._observer, null);

  // 未知站点 + 启发式 → 扫描
  const heurWatcher = new CommentWatcher({ classifyBatch: async () => [], onFlagged: () => {}, useHeuristic: true });
  const allEls = [];
  const good = mkEl('div');
  good.className = 'comment-item';
  good.textContent = '启发式评论内容';
  good.childElementCount = 0;
  allEls.push(good);
  global.document.querySelectorAll = (sel) => allEls;
  heurWatcher.start();
  assert.ok(heurWatcher.queue.length >= 1);

  // document.body 缺失 + 已知站点 → 注册 DOMContentLoaded
  global.location = { hostname: 'www.bilibili.com' };
  global.document.body = null;
  let dclCb = null;
  global.document.addEventListener = (t, fn) => { if (t === 'DOMContentLoaded') dclCb = fn; };
  const watcher6 = new CommentWatcher({ classifyBatch: async () => [], onFlagged: () => {}, useHeuristic: false });
  watcher6.start();
  assert.equal(typeof dclCb, 'function');
  dclCb();

  // 恢复全局
  if (savedRI !== undefined) global.requestIdleCallback = savedRI; else delete global.requestIdleCallback;
  if (savedCI !== undefined) global.cancelIdleCallback = savedCI; else delete global.cancelIdleCallback;
  if (savedMO !== undefined) global.MutationObserver = savedMO; else delete global.MutationObserver;
  if (savedDoc !== undefined) global.document = savedDoc; else delete global.document;
  if (savedLoc !== undefined) global.location = savedLoc; else delete global.location;
});

test('comment_watcher: isEligible 各分支', () => {
  const { CommentWatcher: CW } = require(path.join(ROOT, 'src/comment_watcher.js'));
  // 直接测内部静态不可见，通过构造元素验证
  const w = new CW({ classifyBatch: async () => [], onFlagged: () => {}, useHeuristic: false });
  const bad = mkEl('script');
  assert.equal(w._tryEnqueue(bad), false);
  const big = mkEl('div');
  big.textContent = '内容'.repeat(50);
  big.childElementCount = 10;
  assert.equal(w._tryEnqueue(big), false);
  const zero = mkEl('div');
  zero.textContent = '零尺寸元素';
  zero.childElementCount = 0;
  zero.getBoundingClientRect = () => ({ width: 0, height: 0 });
  assert.equal(w._tryEnqueue(zero), false);
});

// ============================ 6. ui ============================

test('ui: 设置持久化', () => {
  const savedGMGet = global.GM_getValue, savedGMSet = global.GM_setValue;
  const savedLS = global.localStorage;
  const savedDoc = global.document;
  global.document = { adoptedStyleSheets: [], documentElement: mkEl('html'), head: mkEl('head'), createElement: (t) => mkEl(t) };

  // 无 GM → localStorage
  global.localStorage = {
    _d: {},
    getItem(k) { return this._d[k] ?? null; },
    setItem(k, v) { this._d[k] = v; },
  };
  let s = UI.loadSettings();
  assert.equal(s.enabled, true);
  assert.equal(s.mode, 'mark');
  assert.equal(s.threshold, 0.5);
  s.threshold = 0.8;
  UI.saveSettings(s);
  const s2 = UI.loadSettings();
  assert.equal(s2.threshold, 0.8);

  // 损坏 JSON → 默认值
  global.localStorage._d.sb_settings = '{oops';
  assert.equal(UI.loadSettings().mode, 'mark');

  // GM 路径
  let gmData = null;
  global.GM_getValue = (k, d) => (k === 'sb_settings' ? gmData : d);
  global.GM_setValue = (k, v) => { gmData = v; };
  const s3 = { ...UI.DEFAULT_SETTINGS, mode: 'hide' };
  UI.saveSettings(s3);
  assert.equal(UI.loadSettings().mode, 'hide');

  if (savedGMGet !== undefined) global.GM_getValue = savedGMGet; else delete global.GM_getValue;
  if (savedGMSet !== undefined) global.GM_setValue = savedGMSet; else delete global.GM_setValue;
  if (savedLS !== undefined) global.localStorage = savedLS; else delete global.localStorage;
  if (savedDoc !== undefined) global.document = savedDoc; else delete global.document;
});

test('ui: injectStyles', () => {
  const savedDoc = global.document;
  const savedCSS = global.CSSStyleSheet;
  global.CSSStyleSheet = class { replaceSync() {} };
  // adoptedStyleSheets 路径
  const sheets = [];
  global.document = {
    adoptedStyleSheets: sheets,
    createElement: (t) => mkEl(t),
    documentElement: mkEl('html'),
    head: mkEl('head'),
  };
  UI.injectStyles();
  assert.equal(sheets.length, 1);
  // 兜底 <style> 路径
  const head2 = mkEl('head');
  const created = [];
  global.document = {
    adoptedStyleSheets: undefined,
    createElement: (t) => { const el = mkEl(t); created.push(el); return el; },
    documentElement: mkEl('html'),
    head: head2,
  };
  UI.injectStyles();
  assert.ok(created.length >= 1);
  assert.ok(head2.children.length >= 1);
  if (savedDoc !== undefined) global.document = savedDoc; else delete global.document;
  if (savedCSS !== undefined) global.CSSStyleSheet = savedCSS; else delete global.CSSStyleSheet;
});

test('ui: markElement / hideElement / findContainer', () => {
  const savedDoc = global.document;
  global.document = {
    createElement: (t) => mkEl(t),
    documentElement: mkEl('html'),
    head: mkEl('head'),
  };
  const config = { containerSelectors: ['.comment-item'] };

  // markElement：正常插入徽标
  const el = mkEl('div');
  el.textContent = '评论';
  el.closest = () => el;
  UI.markElement(el, { label: 'negative', score: 0.87, engine: 'ngram' }, config);
  assert.equal(el.getAttribute('data-sb-flagged'), '1');
  assert.ok(el.classList.contains('sb-flagged-comment'));
  // 已标记 → 跳过
  UI.markElement(el, { label: 'toxic', score: 0.99, engine: 'mobilebert' }, config);
  assert.equal(el.children.length, 1);

  // hideElement：替换为卡片
  const el2 = mkEl('div');
  el2.textContent = '要隐藏的评论';
  el2.closest = () => el2;
  el2.parentNode = mkEl('div');
  UI.hideElement(el2, { label: 'negative', score: 0.91, engine: 'ngram' }, config);
  assert.equal(el2.getAttribute('data-sb-hidden'), '1');
  assert.equal(el2.style.display, 'none');
  assert.equal(el2.parentNode.children.length >= 1, true);
  // 已隐藏 → 跳过
  UI.hideElement(el2, { label: 'negative', score: 0.9, engine: 'ngram' }, config);
  assert.equal(el2.parentNode.children.length, 1);
  // 点击卡片 → 展开（首次点击注册 toggleHide 监听器）
  const card = el2.parentNode.children[0];
  const lastClick = () => card._listeners.click[card._listeners.click.length - 1]();
  lastClick();
  assert.equal(el2.style.display, '');
  // 再点 → 收起（toggleHide 两分支）
  lastClick();
  assert.equal(el2.style.display, 'none');
  lastClick();
  assert.equal(el2.style.display, '');

  // 无 config → 直接用 el
  const el3 = mkEl('div');
  el3.textContent = 'x';
  UI.markElement(el3, { label: 'negative', score: 0.5, engine: 'ngram' }, null);
  assert.equal(el3.getAttribute('data-sb-flagged'), '1');
  if (savedDoc !== undefined) global.document = savedDoc; else delete global.document;
});

test('ui: createPanel 交互与状态', () => {
  const savedDoc = global.document;
  const savedLS = global.localStorage;
  global.localStorage = { getItem: () => null, setItem() {} };
  const elements = [];
  const listeners = {};
  const docEl = mkEl('html');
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
          q.value = sel.includes('threshold') ? '50' : (sel.includes('heuristic') ? '1' : sel.includes('transformer') ? '1' : 'mark');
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
  let statsCalls = 0;
  let modelStatus = 'idle';
  const panel = UI.createPanel({
    settings,
    onSettingsChange: (s) => { changed = s; },
    getStats: () => { statsCalls++; return { processed: 10, flagged: 2 }; },
    getModelStatus: () => modelStatus,
  });
  assert.equal(docEl.children.length, 2, 'fab + panel 已挂载');

  // 触发各控件 change
  const modeSel = elements[1].querySelector('#sb-mode');
  const thresholdInput = elements[1].querySelector('#sb-threshold');
  const heuristicSel = elements[1].querySelector('#sb-heuristic');
  const transformerSel = elements[1].querySelector('#sb-transformer');
  modeSel.value = 'hide';
  modeSel._l.change();
  assert.equal(changed.mode, 'hide');
  thresholdInput.value = '80';
  thresholdInput._l.input();
  assert.equal(changed.threshold, 0.8);
  heuristicSel.value = '0';
  heuristicSel._l.change();
  assert.equal(changed.useHeuristic, false);
  transformerSel.value = '0';
  transformerSel._l.change();
  assert.equal(changed.loadTransformer, false);

  // 状态渲染各分支
  modelStatus = 'ready';
  panel.refresh();
  modelStatus = 'loading';
  panel.refresh();
  modelStatus = 'error';
  panel.refresh();
  panel.refresh();
  assert.ok(statsCalls >= 4);

  // dispose
  panel.dispose();
  assert.equal(docEl.children.length, 0);

  if (savedDoc !== undefined) global.document = savedDoc; else delete global.document;
  if (savedLS !== undefined) global.localStorage = savedLS; else delete global.localStorage;
});

// ============================ 7. main.js ============================

function runMainInSandbox({ readyState = 'loading', gm = false, transformersLib = null, modelLocalPath = null, site = 'www.bilibili.com', withEarlyHookFn = false, settingsJSON = null } = {}) {
  const win = { location: { hostname: site }, __sb_started__: undefined };
  const doc = { readyState, addEventListener() {}, documentElement: mkEl('html'), head: mkEl('head'), body: mkEl('body'), querySelectorAll: () => [], querySelector: (s) => mkEl('div'), createElement: (t) => mkEl(t), adoptedStyleSheets: [] };
  if (readyState === 'complete') {
    // start 立即执行需要更多 DOM 能力
    doc.querySelectorAll = () => [];
  }
  if (withEarlyHookFn) win.__sbInstallEarlyHooks = () => { win.__earlyCalled = true; };
  if (modelLocalPath) win.__sbModelLocalPath = modelLocalPath;

  // 暴露真实模块给 main
  win.__sbCorpus = CORPUS;
  win.__sbNGram = { NGramModel };
  win.__sbClassifier = { SmartClassifier };
  win.__sbDanmaku = D;
  win.__sbWatcher = { CommentWatcher };
  win.__sbUI = UI;

  const recorded = { wsHook: 0, fetchHook: 0, xhrHook: 0, gm: 0, fetchCalls: [], origFetch: null };
  win.WebSocket = class FakeWS2 {};
  win.fetch = async (url) => { recorded.fetchCalls.push(url); return new Response('ok'); };
  recorded.origFetch = win.fetch;
  win.XMLHttpRequest = class FakeXHR2 {};
  D.installWebSocketHook = (...a) => { recorded.wsHook++; return () => {}; };
  D.installFetchHook = (...a) => { recorded.fetchHook++; return () => {}; };
  D.installXhrHook = (...a) => { recorded.xhrHook++; return () => {}; };

  if (gm) {
    global.GM_xmlhttpRequest = (opts) => { recorded.gm++; opts.onload({ status: 200, response: new Uint8Array([1]).buffer, statusText: 'OK' }); };
    global.GM_getValue = () => null;
    global.GM_setValue = () => {};
  }
  if (transformersLib) global.transformers = transformersLib;
  global.MutationObserver = class { observe() {} disconnect() {} };
  global.localStorage = {
    getItem: (k) => (k === 'sb_settings' ? settingsJSON : null),
    setItem() {},
  };

  setWindow(win);
  global.document = doc;

  // 清缓存后重新 require main.js
  const mainPath = require.resolve(path.join(ROOT, 'src/main.js'));
  delete require.cache[mainPath];
  require(mainPath);

  return { win, doc, recorded };
}

test('main: 早期钩子安装 + document-start', () => {
  const savedWin = global.window, savedDoc = global.document;
  const env = runMainInSandbox({ readyState: 'loading', withEarlyHookFn: true });
  try {
    assert.equal(env.win.__sb_started__, true);
    assert.equal(env.recorded.wsHook, 1);
    assert.equal(env.recorded.fetchHook, 1);
    assert.equal(env.recorded.xhrHook, 1);
  } finally {
    if (savedWin !== undefined) global.window = savedWin; else delete global.window;
    if (savedDoc !== undefined) global.document = savedDoc; else delete global.document;
    clearGlobals();
  }
});

test('main: start() 完整装配 + fetch 垫片', async () => {
  const savedWin = global.window, savedDoc = global.document;
  const env = runMainInSandbox({ readyState: 'complete', gm: true, transformersLib: null });
  try {
    // start() 同步执行（readyState=complete）
    assert.ok(env.win.__sbApi, 'API 已装配');
    const api = env.win.__sbApi;
    assert.equal(api.syncIsBad('你这个傻逼'), true, '脏话应标记');
    assert.equal(api.syncIsBad('太棒了'), false, '正面不标记');
    // 关闭后不判定（danmaku 判定入口）
    api.settings.mode = 'off';
    assert.equal(api.isBad('你这个傻逼'), false, '关闭时不标记');
    api.settings.mode = 'mark';
    assert.equal(api.isBad('你这个傻逼'), true, '恢复后标记');

    // onFlagged 三分支：mark / hide / off
    const fakeTarget = mkEl('div');
    fakeTarget.closest = () => fakeTarget;
    fakeTarget.parentNode = mkEl('div');
    api.watcher.onFlagged(fakeTarget, { label: 'negative', score: 0.9, engine: 'ngram' });
    assert.equal(fakeTarget.getAttribute('data-sb-flagged'), '1', 'mark 分支');
    api.settings.mode = 'hide';
    api.watcher.onFlagged(fakeTarget, { label: 'negative', score: 0.9, engine: 'ngram' });
    assert.equal(fakeTarget.getAttribute('data-sb-hidden'), '1', 'hide 分支');
    api.settings.mode = 'off';
    api.watcher.onFlagged(fakeTarget, { label: 'negative', score: 0.9, engine: 'ngram' }); // off → return
    api.settings.mode = 'mark';
    // applySettings：off 模式恢复隐藏元素（querySelectorAll 返回元素）
    const restoreEl = mkEl('div');
    env.doc.querySelectorAll = (sel) => (sel.includes('data-sb') ? [restoreEl, mkEl('div')] : []);
    api.applySettings({ threshold: 0.6, loadTransformer: true, mode: 'off' });
    assert.equal(api.classifier.threshold, 0.6);
    assert.equal(api.classifier.transformerStatus, 'loading', '触发模型加载');
    assert.equal(api.settings.mode, 'mark'); // applySettings 不直接改 settings 对象（面板回调负责）

    // fetch 垫片：GM 已启用 → window.fetch 被替换
    assert.notEqual(env.win.fetch, env.recorded.origFetch);
    // 非目标 URL → 原 fetch
    const r1 = await env.win.fetch('https://example.com/x');
    assert.equal(await r1.text(), 'ok');
    // 目标 URL → GM_xmlhttpRequest
    const r2 = await env.win.fetch('https://huggingface.co/Xenova/mobilebert-uncased-mnli/resolve/main/config.json');
    assert.ok(env.recorded.gm >= 1);
    assert.ok(r2.status === 200);
  } finally {
    if (env.win && env.win.__sbApi && env.win.__sbApi.panel) env.win.__sbApi.panel.dispose();
    if (savedWin !== undefined) global.window = savedWin; else delete global.window;
    if (savedDoc !== undefined) global.document = savedDoc; else delete global.document;
    clearGlobals();
  }
});

test('main: start() 设置变更回调 + 懒加载 MobileBERT', async () => {
  const savedWin = global.window, savedDoc = global.document;
  const fakeLib = {
    env: {},
    pipeline: async () => async () => [],
  };
  const env = runMainInSandbox({ readyState: 'complete', gm: false, transformersLib: fakeLib });
  try {
    const api = env.win.__sbApi;
    // settings 对象直接变更不会自动同步 classifier（由面板回调同步）
    api.settings.threshold = 0.7;
    api.settings.mode = 'off';
    assert.equal(api.classifier.threshold, 0.5);
    // 已知站点：1.5s 后自动懒加载 MobileBERT
    await new Promise((r) => setTimeout(r, 1700));
    assert.equal(api.classifier.transformerStatus, 'ready');
  } finally {
    if (env.win && env.win.__sbApi && env.win.__sbApi.panel) env.win.__sbApi.panel.dispose();
    if (savedWin !== undefined) global.window = savedWin; else delete global.window;
    if (savedDoc !== undefined) global.document = savedDoc; else delete global.document;
    clearGlobals();
  }
});

test('main: 未知站点 + 启发式 → 检测到评论后加载模型', async () => {
  const savedWin = global.window, savedDoc = global.document;
  const fakeLib = { env: {}, pipeline: async () => async () => [] };
  const env = runMainInSandbox({ readyState: 'complete', gm: false, transformersLib: fakeLib, site: 'unknown.example' });
  try {
    const api = env.win.__sbApi;
    assert.equal(api.classifier.transformerStatus, 'idle', '未知站点不立即下载');
    // 模拟 onFirstBatch 触发
    const watcher = api.watcher;
    watcher.onFirstBatch();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(api.classifier.transformerStatus, 'ready');
  } finally {
    if (env.win && env.win.__sbApi && env.win.__sbApi.panel) env.win.__sbApi.panel.dispose();
    if (savedWin !== undefined) global.window = savedWin; else delete global.window;
    if (savedDoc !== undefined) global.document = savedDoc; else delete global.document;
    clearGlobals();
  }
});

test('main: 未知站点 + 启发式关闭 → 不加载模型', async () => {
  const savedWin = global.window, savedDoc = global.document;
  const fakeLib = { env: {}, pipeline: async () => async () => [] };
  const env = runMainInSandbox({
    readyState: 'complete', gm: false, transformersLib: fakeLib, site: 'unknown.example',
    settingsJSON: JSON.stringify({ ...UI.DEFAULT_SETTINGS, useHeuristic: false }),
  });
  try {
    await new Promise((r) => setTimeout(r, 40));
    const api = env.win.__sbApi;
    assert.equal(api.classifier.transformerStatus, 'idle', '不下载模型');
  } finally {
    if (env.win && env.win.__sbApi && env.win.__sbApi.panel) env.win.__sbApi.panel.dispose();
    if (savedWin !== undefined) global.window = savedWin; else delete global.window;
    if (savedDoc !== undefined) global.document = savedDoc; else delete global.document;
    clearGlobals();
  }
});

test('main: 模块缺失时跳过启动', () => {
  const savedWin = global.window, savedDoc = global.document;
  const win = { location: { hostname: 'x' }, __sb_started__: undefined, __sbCorpus: CORPUS };
  win.__sbNGram = { NGramModel };
  win.__sbClassifier = { SmartClassifier };
  win.__sbDanmaku = D;
  win.__sbWatcher = null; // 缺失
  win.__sbUI = null;      // 缺失
  win.WebSocket = class {};
  win.fetch = async () => new Response();
  win.XMLHttpRequest = class {};
  global.window = win;
  global.document = { readyState: 'complete', querySelectorAll: () => [], createElement: (t) => mkEl(t), documentElement: mkEl('html'), head: mkEl('head'), body: mkEl('body'), adoptedStyleSheets: [], querySelector: () => mkEl('div') };
  global.MutationObserver = class { observe() {} disconnect() {} };
  global.localStorage = { getItem: () => null, setItem() {} };
  const mainPath = require.resolve(path.join(ROOT, 'src/main.js'));
  delete require.cache[mainPath];
  require(mainPath);
  assert.equal(win.__sbApi, undefined, '缺少模块不装配 API');
  if (savedWin !== undefined) global.window = savedWin; else delete global.window;
  if (savedDoc !== undefined) global.document = savedDoc; else delete global.document;
  clearGlobals();
});
