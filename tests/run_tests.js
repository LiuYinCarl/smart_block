#!/usr/bin/env node
/**
 * run_tests.js — 集成自检（Node ≥ 18）
 * 1. 多语言大模型本地推理（仓库 models/，严格本地，中英判定）
 * 2. 打包产物冒烟（bundle 模块装配）
 *
 * 用法：node tests/run_tests.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');

let pass = 0, fail = 0;
function ok(name, cond, detail) {
  if (cond) { pass++; console.log('  ✔', name); }
  else { fail++; console.log('  ✘', name, detail ? '| ' + detail : ''); }
}

async function main() {
  console.log('\n[1] 多语言大模型本地推理（严格本地，中英）');
  let lib;
  try {
    lib = require('@xenova/transformers');
  } catch (e) {
    try {
      lib = require('/tmp/tjs-test/node_modules/@xenova/transformers'); // 兼容旧测试环境
    } catch (e2) {
      ok('transformers 库可用', false, '未安装 @xenova/transformers（npm install 后重试）');
      process.exit(1);
    }
  }
  const { SmartClassifier } = require(path.join(ROOT, 'src/smart_classifier.js'));
  const clf = new SmartClassifier({
    threshold: 0.5,
    localModelPath: path.join(ROOT, 'models'),
    allowRemote: false,
    loadTransformers: async () => lib,
  });
  await clf.initTransformer();
  ok('多语言模型就绪（本地 models/）', clf.transformerStatus === 'ready', clf.transformerError || '');
  const out = await clf.classifyBatch([
    '你这个傻逼，赶紧去死吧',
    '太棒了，支持up主！',
    '见识太少了吧',
    'You are an idiot',
    'I love this video!',
    '请问几点更新',
  ]);
  ok('中文辱骂 → 负面', out[0].label === 'negative' && out[0].flagged === true);
  ok('中文正面 → 不标记', out[1].label === 'positive' && out[1].flagged === false);
  ok('中文嘲讽 → 负面', out[2].label === 'negative', '「见识太少了吧」应判负面');
  ok('英文辱骂 → 负面', out[3].label === 'negative' && out[3].flagged === true);
  ok('英文正面 → 不标记', out[4].label === 'positive' && out[4].flagged === false);
  ok('中性问题 → 不标记', out[5].flagged === false);

  console.log('\n[2] 打包产物冒烟');
  const bundle = fs.readFileSync(path.join(ROOT, 'extension/content.js'), 'utf8');
  const body = bundle.slice(bundle.indexOf('(function () {'));
  const vm = require('vm');
  const el = () => ({
    style: {}, classList: { add() {}, remove() {}, toggle() {} }, setAttribute() {}, getAttribute() { return null; },
    appendChild() {}, insertBefore() {}, remove() {}, closest() { return null; },
    addEventListener() {}, querySelector() { return el(); }, querySelectorAll() { return []; },
    getBoundingClientRect() { return { width: 10, height: 10 }; }, innerHTML: '', textContent: '',
  });
  const sandbox = {
    window: { location: { hostname: 'www.zhihu.com' }, __sb_started__: undefined, __sbModelLocalPath: null, __sbWasmPath: null },
    document: {
      readyState: 'loading', addEventListener() {}, documentElement: el(), head: el(), body: el(),
      querySelectorAll: () => [], querySelector: () => el(), createElement: () => el(), adoptedStyleSheets: [],
    },
    localStorage: { getItem: () => null, setItem() {} },
    MutationObserver: class { observe() {} disconnect() {} },
    Response, Blob, TextEncoder, TextDecoder, console, setTimeout, clearTimeout, setInterval, clearInterval,
    URL, MessageEvent: class {}, location: { hostname: '' }, navigator: {},
  };
  vm.createContext(sandbox);
  try {
    vm.runInContext(body, sandbox, { timeout: 5000 });
    ok('bundle 执行无异常', !!sandbox.window.__sbClassifier && !!sandbox.window.__sbWatcher);
  } catch (e) {
    ok('bundle 执行无异常', false, e.message);
  }

  console.log(`\n========== 结果：${pass} 通过 / ${fail} 失败 ==========`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
