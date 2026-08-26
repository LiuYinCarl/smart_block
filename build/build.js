#!/usr/bin/env node
/**
 * build.js — 打包脚本
 *
 * 产出：
 *  1. userscript/smart-block.user.js —— 单文件油猴脚本（@require transformers v2 CDN）
 *  2. extension/content.js            —— 扩展内容脚本（内联 transformers.min.js + 全部模块）
 *  3. step1_model_demo/index.html     —— 自包含模型演示页（内联轻量模型，CDN 加载 MobileBERT）
 *
 * 用法：node build/build.js
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const SRC = path.join(ROOT, 'src');
const FILES = [
  'corpus.js',
  'ngram_model.js',
  'smart_classifier.js',
  'danmaku.js',
  'comment_watcher.js',
  'ui.js',
  'library_loader.js',
  'main.js',
];

function read(p) { return fs.readFileSync(path.join(SRC, p), 'utf8'); }

// ---------- 离线训练模型权重（corpus + 微博语料 → 紧凑权重，浏览器免训练） ----------
function trainModelWeights() {
  const { NGramModel } = require(path.join(SRC, 'ngram_model.js'));
  const { CORPUS } = require(path.join(SRC, 'corpus.js'));
  const extFile = path.join(ROOT, 'tools', 'data', 'weibo_sampled.json');
  let ext = [];
  if (fs.existsSync(extFile)) {
    ext = JSON.parse(fs.readFileSync(extFile, 'utf8')).map((x) => [x.t, x.l]);
  }
  const model = new NGramModel([...CORPUS, ...ext]);
  model.train();
  const w = model.exportWeights();
  return 'window.__sbModelWeights = ' + JSON.stringify(w) + ';';
}

// ---------- 迷你 CommonJS 打包 ----------
function buildBundle(weightsCode) {
  const parts = [];
  parts.push(`(function () {
'use strict';
var __modules = {};
var __cache = {};
function __define(name, fn) { __modules[name] = fn; }
function __require(name) {
  if (__cache[name]) return __cache[name].exports;
  var m = { exports: {} };
  __cache[name] = m;
  __modules[name](m, m.exports, __require);
  return m.exports;
}`);
  for (const f of FILES) {
    const name = f.replace(/\.js$/, '');
    parts.push(`__define('${name}', function (module, exports, require) {\n${read(f)}\n});`);
  }
  parts.push(`window.__sbCorpus = __require('corpus').CORPUS;
window.__sbNGram = __require('ngram_model');
window.__sbClassifier = __require('smart_classifier');
window.__sbDanmaku = __require('danmaku');
window.__sbWatcher = __require('comment_watcher');
window.__sbUI = __require('ui');
window.__sbLibLoader = __require('library_loader');
__require('main');
})();
${weightsCode || ''}`);
  return parts.join('\n');
}

// ---------- 油猴脚本 ----------
const USERSCRIPT_HEADER = `// ==UserScript==
// @name         SmartBlock 智能评论/弹幕屏蔽
// @namespace    https://github.com/smart-block
// @version      0.1.0
// @description  本地小型语言模型（MobileBERT 25.7MB + 轻量 n-gram）自动标记/隐藏网页评论与 B 站弹幕，全部推理在本地浏览器进行，不上传任何文本。
// @author       smart_block
// @match        *://*/*
// @run-at       document-start
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @connect      127.0.0.1
// @connect      localhost
// @license      MIT
// ==/UserScript==
`;

const LIB_UMD = path.join(ROOT, 'extension', 'vendor', 'transformers.umd.js');

function buildUserscript() {
  const vendor = LIB_UMD;
  let libSrc = '';
  if (fs.existsSync(vendor)) {
    libSrc = fs.readFileSync(vendor, 'utf8');
  } else {
    console.warn('[build] 缺少 ' + vendor + '，油猴脚本将无推理引擎（轻量模型仍可用）');
  }
  // 推理库内嵌进脚本本体（严格本地，零外网依赖）+ 训练好的模型权重
  return USERSCRIPT_HEADER + libSrc + '\n' + buildBundle(trainModelWeights()) + '\n';
}

// ---------- 扩展主世界钩子（MAIN world：替换页面 WebSocket/fetch，经事件桥请求判定） ----------
function buildHooksMain() {
  const dm = read('danmaku.js');
  return `// SmartBlock MAIN-world 弹幕钩子（built by build/build.js — 勿手工编辑）
// 在主世界替换 window.WebSocket / fetch / XHR（隔离世界替换对页面无效）。
// 判定经同步 CustomEvent 桥请求隔离世界（dispatchEvent 跨 world 同步执行）。
(function () {
  'use strict';
  // ---- danmaku.js（protobuf 编解码 + 三个钩子） ----
  var __sb_module = { exports: {} };
  var module = __sb_module;
  var exports = module.exports;
${dm}
  var D = module.exports;

  // 弹幕流统计（主世界可见，供测试/调试）
  var stats = window.__sbHookStats = { asked: 0, filtered: 0, texts: [] };

  // 同步判定桥：dispatch __sb_ask → 隔离世界同步回复 __sb_answer
  function askJudge(text) {
    stats.asked++;
    if (stats.texts.length < 200) stats.texts.push(text);
    if (typeof CustomEvent === 'undefined') return false;
    var result = false;
    var key = '__sb_ans_' + text.length + '_' + (text.charCodeAt(0) || 0);
    var onAnswer = function (e) {
      if (e && e.detail && e.detail.key === key) result = e.detail.flag;
    };
    document.addEventListener('__sb_answer', onAnswer);
    try {
      document.dispatchEvent(new CustomEvent('__sb_ask', { detail: { key: key, text: text } }));
    } catch (e) { /* ignore */ }
    document.removeEventListener('__sb_answer', onAnswer);
    return result;
  }

  // 未就绪（无监听器）时返回 false（放行），不阻塞页面
  var judge = function (text) { var r = askJudge(text); if (r) stats.filtered++; return r; };
  var getIsBad = function () { return Promise.resolve(judge); };

  // 尽早安装（document-start）；同步判定供 XHR arraybuffer 响应过滤使用
  D.installWebSocketHook(getIsBad);
  D.installFetchHook(getIsBad);
  D.installXhrHook(getIsBad, function () { return judge; });
  // 命中弹幕 API 时输出调试信息（辅助排查）
  var _logHit = function (kind, url) {
    try { console.log('[SmartBlock] ' + kind + ' 命中弹幕 API: ' + url.slice(0, 100)); } catch (e) {}
  };
  var _origIsDm = D.isDanmakuApiUrl;
  D.isDanmakuApiUrl = function (u) { var r = _origIsDm(u); if (r) _logHit('XHR/fetch', u); return r; };
  console.log('[SmartBlock] MAIN-world 弹幕钩子已安装（WebSocket/fetch/XHR）');
})();
`;
}

// ---------- 扩展内容脚本（内联 transformers.min.js） ----------
function buildExtensionContent() {
  let vendorSrc = '';
  if (fs.existsSync(LIB_UMD)) {
    vendorSrc = fs.readFileSync(LIB_UMD, 'utf8');
  } else {
    console.warn('[build] 缺少 extension/vendor/transformers.umd.js，扩展将无法加载 AI 引擎（轻量模型仍可用）。');
  }
  return `// SmartBlock extension content script (built by build/build.js — 勿手工编辑)
// ---- 内联 @xenova/transformers（esbuild IIFE，顶层 var transformers 供 bundle 访问） ----
${vendorSrc}
// ---- 扩展内置本地资源（模型 + WASM 引擎，全部随扩展分发） ----
window.__sbModelLocalPath = (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.getURL)
  ? chrome.runtime.getURL('models/') : null;
window.__sbWasmPath = (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.getURL)
  ? chrome.runtime.getURL('lib/wasm/') : null;
${buildBundle(trainModelWeights())}
`;
}

// ---------- 演示页 ----------
const DEMO_LIB_DIR = path.join(ROOT, 'step1_model_demo', 'lib');
const DEMO_WASM_DIR = path.join(DEMO_LIB_DIR, 'wasm');
const MODEL_DIR = path.join(ROOT, 'models', 'Xenova', 'mobilebert-uncased-mnli');

/** 把文件转成切片 base64 数组的 JS 字面量（避免超长单行字符串） */
function toBase64Chunks(buf) {
  const b64 = buf.toString('base64');
  const CH = 8000;
  const parts = [];
  for (let i = 0; i < b64.length; i += CH) {
    parts.push(JSON.stringify(b64.slice(i, i + CH)));
  }
  return `[${parts.join(',')}].join('')`;
}

/** 生成 model_data.js：内嵌 MobileBERT 模型（base64），file:// 离线可用 */
function buildModelData() {
  const files = {
    'Xenova/mobilebert-uncased-mnli/onnx/model_quantized.onnx': 'onnx/model_quantized.onnx',
    'Xenova/mobilebert-uncased-mnli/config.json': 'config.json',
    'Xenova/mobilebert-uncased-mnli/tokenizer.json': 'tokenizer.json',
    'Xenova/mobilebert-uncased-mnli/tokenizer_config.json': 'tokenizer_config.json',
    'Xenova/mobilebert-uncased-mnli/special_tokens_map.json': 'special_tokens_map.json',
  };
  const entries = [];
  for (const [key, file] of Object.entries(files)) {
    const p = path.join(MODEL_DIR, file);
    if (!fs.existsSync(p)) {
      console.warn('[build] 缺少 ' + p + '，请先运行 tools/download_model.sh 或恢复 models/');
      continue;
    }
    entries.push(JSON.stringify(key) + ':' + toBase64Chunks(fs.readFileSync(p)));
  }
  return '// 由 build/build.js 生成的模型数据（base64 切片），勿手工编辑\n' +
    'window.__SB_EMBED = {' + entries.join(',\n') + '};\n';
}

/** 生成 wasm_data.js：内嵌 onnxruntime-web 的 WASM 引擎（base64），file:// 离线可用 */
function buildWasmData() {
  const wasmDir = DEMO_WASM_DIR; // 主流程已把 ort-web 的 wasm 复制到该目录
  const files = ['ort-wasm-simd.wasm', 'ort-wasm.wasm'];
  const entries = [];
  for (const f of files) {
    const p = path.join(wasmDir, f);
    if (!fs.existsSync(p)) {
      console.warn('[build] 缺少 ' + p + '，WASM 将走 CDN（离线时 MobileBERT 不可用）');
      continue;
    }
    entries.push(JSON.stringify(f) + ':' + toBase64Chunks(fs.readFileSync(p)));
  }
  return '// 由 build/build.js 生成的 WASM 引擎数据（base64 切片），勿手工编辑\n' +
    'window.__SB_WASM = {' + entries.join(',\n') + '};\n';
}

function buildDemo() {
  const ngram = read('ngram_model.js');
  const corpus = read('corpus.js');
  const classifier = read('smart_classifier.js');
  const libLoader = read('library_loader.js');
  const template = path.join(ROOT, 'step1_model_demo', 'template.html');
  let html = fs.readFileSync(template, 'utf8');
  html = html
    .replace('/*__NGRAM__*/', ngram)
    .replace('/*__CORPUS__*/', corpus)
    .replace('/*__CLASSIFIER__*/', classifier)
    .replace('/*__LIBRARY_LOADER__*/', libLoader)
    .replace('/*__MODEL_WEIGHTS__*/', trainModelWeights());
  return html;
}

/** 生成浏览器验证页（verify.html）：与演示页相同的装配路径 */
function buildVerify() {
  const ngram = read('ngram_model.js');
  const corpus = read('corpus.js');
  const classifier = read('smart_classifier.js');
  const template = path.join(ROOT, 'step1_model_demo', 'verify.html');
  let html = fs.readFileSync(template, 'utf8');
  html = html
    .replace('/*__NGRAM__*/', ngram)
    .replace('/*__CORPUS__*/', corpus)
    .replace('/*__CLASSIFIER__*/', classifier);
  return html;
}

// ---------- 主流程 ----------
fs.mkdirSync(DEMO_LIB_DIR, { recursive: true });
fs.mkdirSync(DEMO_WASM_DIR, { recursive: true });
// 复制推理库到演示页目录（file:// 下 <script> 相对路径可用）
if (fs.existsSync(LIB_UMD)) {
  // esbuild IIFE 构建：浏览器裸 <script> 可用，挂 window.transformers
  fs.copyFileSync(LIB_UMD, path.join(DEMO_LIB_DIR, 'transformers.umd.js'));
} else {
  console.warn('[build] 缺少 ' + LIB_UMD + '，演示页推理引擎不可用（轻量模型仍可用）');
}
// 复制 ort-web 的 wasm 到演示页目录（HTTP 服务时可直接用本地文件）
const ortWasmSrc = '/tmp/tjs-test/node_modules/onnxruntime-web/dist';
for (const f of ['ort-wasm-simd.wasm', 'ort-wasm.wasm']) {
  const p = path.join(ortWasmSrc, f);
  if (fs.existsSync(p)) {
    fs.copyFileSync(p, path.join(DEMO_WASM_DIR, f));
    // 扩展目录同样内置 WASM
    fs.mkdirSync(path.join(ROOT, 'extension', 'lib', 'wasm'), { recursive: true });
    fs.copyFileSync(p, path.join(ROOT, 'extension', 'lib', 'wasm', f));
  } else {
    console.warn('[build] 缺少 ' + p);
  }
}
// 复制模型到扩展目录（严格本地，扩展自包含）
const MODEL_DIRS = [
  { src: path.join(ROOT, 'models', 'Xenova', 'mobilebert-uncased-mnli'), name: 'mobilebert-uncased-mnli' },
  { src: path.join(ROOT, 'models', 'Xenova', 'distilbert-base-multilingual-cased-sentiments-student'), name: 'distilbert-base-multilingual-cased-sentiments-student' },
];
for (const { src, name } of MODEL_DIRS) {
  if (!fs.existsSync(src)) { console.warn('[build] 缺少 ' + src); continue; }
  const extModels = path.join(ROOT, 'extension', 'models', 'Xenova', name);
  fs.mkdirSync(path.join(extModels, 'onnx'), { recursive: true });
  for (const f of ['config.json', 'tokenizer.json', 'tokenizer_config.json', 'special_tokens_map.json', 'onnx/model_quantized.onnx']) {
    const p = path.join(src, f);
    if (fs.existsSync(p)) fs.copyFileSync(p, path.join(extModels, f));
  }
}
console.log('✓ extension/models 模型已内置（严格本地）');

const targets = {
  [path.join(ROOT, 'userscript', 'smart-block.user.js')]: buildUserscript,
  [path.join(ROOT, 'extension', 'content.js')]: buildExtensionContent,
  [path.join(ROOT, 'extension', 'hooks_main.js')]: buildHooksMain,
  [path.join(ROOT, 'step1_model_demo', 'index.html')]: buildDemo,
  [path.join(ROOT, 'step1_model_demo', 'verify.html')]: buildVerify,
  [path.join(ROOT, 'step1_model_demo', 'model_data.js')]: buildModelData,
  [path.join(ROOT, 'step1_model_demo', 'wasm_data.js')]: buildWasmData,
};

for (const [file, fn] of Object.entries(targets)) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const out = fn();
  fs.writeFileSync(file, out);
  console.log(`✓ ${path.relative(ROOT, file)}  (${(out.length / 1024).toFixed(1)} KB)`);
}
console.log('打包完成。');
