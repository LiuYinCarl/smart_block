#!/usr/bin/env node
/**
 * build.js — 打包脚本（精简版：只做「大模型 + 评论标记」）
 *
 * 产出：
 *  1. extension/content.js        —— 扩展内容脚本（内嵌推理库；模型在 extension/models/）
 *  2. step1_model_demo/index.html —— 演示页（模型从 models/ 真实文件加载，需 HTTP 服务）
 *
 * 用法：node build/build.js
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const SRC = path.join(ROOT, 'src');
const FILES = [
  'smart_classifier.js',
  'comment_watcher.js',
  'ui.js',
  'library_loader.js',
  'main.js',
];
const LIB_UMD = path.join(ROOT, 'extension', 'vendor', 'transformers.umd.js');
const MODEL_DIR = path.join(ROOT, 'models', 'Xenova', 'distilbert-base-multilingual-cased-sentiments-student');

function read(p) { return fs.readFileSync(path.join(SRC, p), 'utf8'); }

// ---------- 迷你 CommonJS 打包 ----------
function buildBundle() {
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
  parts.push(`window.__sbClassifier = __require('smart_classifier');
window.__sbWatcher = __require('comment_watcher');
window.__sbUI = __require('ui');
window.__sbLibLoader = __require('library_loader');
__require('main');
})();`);
  return parts.join('\n');
}

// ---------- 扩展内容脚本（内联推理库） ----------
function buildExtensionContent() {
  let vendorSrc = '';
  if (fs.existsSync(LIB_UMD)) {
    vendorSrc = fs.readFileSync(LIB_UMD, 'utf8');
  } else {
    console.warn('[build] 缺少 ' + LIB_UMD + '，扩展将无推理引擎');
  }
  return `// SmartBlock extension content script (built by build/build.js — 勿手工编辑)
// ---- 内联 @xenova/transformers（esbuild IIFE，顶层 var transformers 供 bundle 访问） ----
${vendorSrc}
// ---- 扩展内置本地资源（模型 + WASM 引擎） ----
window.__sbModelLocalPath = (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.getURL)
  ? chrome.runtime.getURL('models/') : null;
window.__sbWasmPath = (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.getURL)
  ? chrome.runtime.getURL('lib/wasm/') : null;
${buildBundle()}
`;
}

// ---------- 演示页 ----------
function buildDemo() {
  const classifier = read('smart_classifier.js');
  const libLoader = read('library_loader.js');
  const template = path.join(ROOT, 'step1_model_demo', 'template.html');
  let html = fs.readFileSync(template, 'utf8');
  html = html
    .replace('/*__CLASSIFIER__*/', classifier)
    .replace('/*__LIBRARY_LOADER__*/', libLoader);
  return html;
}

// ---------- 主流程 ----------
// 模型权重 >100MB，以 45MB 分片提交在仓库；构建前确保已合并还原（幂等）
try {
  require('child_process').execFileSync(process.execPath, [path.join(ROOT, 'tools', 'prepare_model.js')], { stdio: 'inherit' });
} catch (e) {
  console.warn('[build] 模型权重缺失且无法从分片还原，扩展将无法推理');
}

fs.mkdirSync(path.join(ROOT, 'extension', 'models', 'Xenova', 'distilbert-base-multilingual-cased-sentiments-student', 'onnx'), { recursive: true });
if (fs.existsSync(MODEL_DIR)) {
  const extModels = path.join(ROOT, 'extension', 'models', 'Xenova', 'distilbert-base-multilingual-cased-sentiments-student');
  for (const f of ['config.json', 'tokenizer.json', 'tokenizer_config.json', 'special_tokens_map.json', 'onnx/model_quantized.onnx']) {
    const p = path.join(MODEL_DIR, f);
    if (fs.existsSync(p)) fs.copyFileSync(p, path.join(extModels, f));
  }
  console.log('✓ extension/models 多语言模型已内置');
} else {
  console.warn('[build] 缺少多语言模型目录，扩展将无法标记评论');
}

const targets = {
  [path.join(ROOT, 'extension', 'content.js')]: buildExtensionContent,
  [path.join(ROOT, 'step1_model_demo', 'index.html')]: buildDemo,
};

for (const [file, fn] of Object.entries(targets)) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const out = fn();
  fs.writeFileSync(file, out);
  console.log(`✓ ${path.relative(ROOT, file)}  (${(out.length / 1024 / 1024).toFixed(1)} MB)`);
}
console.log('打包完成。');
