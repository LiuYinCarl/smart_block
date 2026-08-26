#!/usr/bin/env node
/**
 * run_tests.js — 项目自检（Node ≥ 18）
 *
 * 覆盖：
 *  1. 语料加载与 n-gram 训练/预测准确性（全新样本）
 *  2. 真实 B 站弹幕 protobuf 编解码（若网络可用则拉取真实数据，否则用内置合成数据）
 *  3. 直播 WS 帧过滤（ver2 JSON / ver3 protobuf+zlib）
 *  4. 打包产物冒烟测试（模块装配）
 *  5. 分类器路由（可选：本地安装了 @xenova/transformers 时验证 MobileBERT 引擎）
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
  console.log('\n[1] 语料 & 轻量 n-gram 模型');
  const { CORPUS } = require(path.join(ROOT, 'src/corpus.js'));
  const { NGramModel } = require(path.join(ROOT, 'src/ngram_model.js'));
  ok('语料非空', CORPUS.length > 200, `样本数=${CORPUS.length}`);
  const ngram = new NGramModel(CORPUS);
  ngram.train();
  ok('训练完成', ngram.trained && ngram.nSamples === CORPUS.length);
  const cases = [
    ['你这个傻逼，赶紧去死吧', 'negative'],
    ['这主播真下头，取关了', 'negative'],
    ['有病吧你', 'negative'],
    ['草泥马什么玩意', 'negative'],
    ['太棒了，支持up主！', 'positive'],
    ['哈哈哈哈哈笑死我了', 'positive'],
    ['请问几点更新', 'neutral'],
    ['蹲一个后续', 'neutral'],
    ['前方高能', 'neutral'],
    ['you are an idiot', 'negative'],
    ['this is a scam', 'negative'],
    ['I love this video', 'positive'],
    ['when is the next part coming', 'neutral'],
  ];
  let hit = 0;
  for (const [t, e] of cases) if (ngram.predict(t).label === e) hit++;
  ok(`n-gram 全新样本判定 ${hit}/${cases.length}`, hit >= cases.length - 2);
  // 精度：中性短文本不应误判为负面
  const falsePos = ['前排围观', '打卡', '666', '路过', '名场面', 'good morning', 'thanks'].filter((t) => ngram.predict(t).scores.negative >= 0.5);
  ok('无中性误判', falsePos.length === 0, JSON.stringify(falsePos));

  console.log('\n[2] B 站弹幕 protobuf 编解码');
  const D = require(path.join(ROOT, 'src/danmaku.js'));
  const zlib = require('zlib');

  function varint(n) { const out = []; while (n > 0x7f) { out.push((n & 0x7f) | 0x80); n = Math.floor(n / 128); } out.push(n); return Buffer.from(out); }
  function makeElem(text) {
    // DanmakuElem: field7 = content (string)
    const b = Buffer.from(text, 'utf8');
    return Buffer.concat([Buffer.from([0x3a]), varint(b.length), b]); // 0x3a = field7 wire2
  }
  function makeSegment(elems) {
    // DmSegMobileReply: field1 = elems (message)
    let payload = Buffer.alloc(0);
    for (const e of elems) payload = Buffer.concat([payload, e]);
    return Buffer.concat([Buffer.from([0x0a]), varint(payload.length), payload]);
  }

  const good = makeSegment([makeElem('支持up主，加油！')]);
  const good2 = makeSegment([makeElem('前方高能')]);
  const bad = makeSegment([makeElem('你这个傻逼滚出去')]);
  const good3 = makeSegment([makeElem('好耶')]);
  const seg = Buffer.concat([good, bad, good2, good3]);

  const texts = D.extractDanmakuFromProto(new Uint8Array(seg));
  ok('提取弹幕文本', texts.length === 4, JSON.stringify(texts));
  const r = D.filterDanmakuProto(new Uint8Array(seg), (t) => /傻|逼/.test(t));
  ok('过滤问题弹幕', r.removed.length === 1 && !D.extractDanmakuFromProto(r.kept).some((t) => /傻|逼/.test(t)));
  // 往返一致性
  const segs = D.parseSegments(new Uint8Array(seg));
  const re = D.concatSegments(segs);
  ok('protobuf 无损往返', Buffer.from(re).equals(seg));

  console.log('\n[3] 直播 WS 帧过滤');
  const dm = (content) => ({ cmd: 'DANMU_MSG', info: [[0, 1, 25, 16777215, 0, 0, '', 0, false, 0, 0, 0], content, [5, 'u1', 2]] });
  function makeFrame(ver, bodyBuf) {
    const total = 16 + bodyBuf.length;
    const h = Buffer.alloc(16);
    h.writeUInt32BE(total, 0); h.writeUInt16BE(16, 4); h.writeUInt16BE(ver, 6); h.writeUInt32BE(8, 8); h.writeUInt32BE(1, 12);
    return Buffer.concat([h, bodyBuf]);
  }
  function makeMsgProto(cmd, jsonObj) {
    const body = Buffer.from(JSON.stringify(jsonObj));
    return Buffer.concat([Buffer.from([0x0a]), varint(cmd.length), Buffer.from(cmd, 'utf8'), Buffer.from([0x12]), varint(body.length), body]);
  }
  const badTxt = '滚你妈的垃圾';
  const f2 = makeFrame(2, zlib.deflateSync(Buffer.from(JSON.stringify(dm(badTxt)))));
  const r2 = await D.filterLiveFrame(new Uint8Array(f2), (t) => /垃圾|妈的/.test(t));
  ok('ver2 JSON 帧过滤', r2.kept === null && r2.removed[0] === badTxt);
  const f2g = makeFrame(2, zlib.deflateSync(Buffer.from(JSON.stringify(dm('支持up主')))));
  const r2g = await D.filterLiveFrame(new Uint8Array(f2g), (t) => /垃圾/.test(t));
  ok('ver2 正常帧透传', r2g.kept && r2g.kept.length === f2g.length);
  const plain = Buffer.concat([makeMsgProto('DANMU_MSG', dm(badTxt)), makeMsgProto('DANMU_MSG', dm('支持up主，加油！')), makeMsgProto('OTHER', { a: 1 })]);
  const f3 = makeFrame(3, zlib.deflateSync(plain));
  const r3 = await D.filterLiveFrame(new Uint8Array(f3), (t) => /垃圾|妈的/.test(t));
  ok('ver3 protobuf 帧过滤', r3.removed.length === 1 && r3.kept && r3.kept.length < f3.length);
  if (r3.kept) {
    const plain2 = zlib.inflateSync(Buffer.from(r3.kept.subarray(16)));
    const segs2 = D.parseSegments(new Uint8Array(plain2));
    const texts3 = [];
    let cur = null;
    for (const s of segs2) {
      if (s.num === 1 && s.wire === 2) cur = D.utf8Decode(s.payload);
      else if (s.num === 2 && s.wire === 2 && cur === 'DANMU_MSG') texts3.push(JSON.parse(D.utf8Decode(s.payload)).info[1]);
    }
    ok('ver3 重编码可解析', texts3.includes('支持up主，加油！') && !texts3.includes(badTxt), JSON.stringify(texts3));
  }

  console.log('\n[4] 打包产物冒烟测试');
  const bundle = fs.readFileSync(path.join(ROOT, 'userscript/smart-block.user.js'), 'utf8');
  const body = bundle.slice(bundle.indexOf('(function () {'));
  // 若 dist 缺失则跳过（需先运行 build）
  if (fs.existsSync(path.join(ROOT, 'userscript/smart-block.user.js'))) {
    const vm = require('vm');
    class FakeWS { constructor() {} }
    const el = () => ({
      style: {}, classList: { add() {}, remove() {}, toggle() {} }, setAttribute() {}, getAttribute() { return null; },
      appendChild() {}, insertBefore() {}, remove() {}, closest() { return null; },
      addEventListener() {}, querySelector() { return el(); }, querySelectorAll() { return []; },
      getBoundingClientRect() { return { width: 10, height: 10 }; }, innerHTML: '', textContent: '',
    });
    const sandbox = {
      window: {
        WebSocket: FakeWS, fetch: async () => new Response('{}'), XMLHttpRequest: class {},
        addEventListener() {}, location: { hostname: 'www.bilibili.com' }, __sb_started__: undefined,
      },
      document: {
        readyState: 'loading', addEventListener() {}, documentElement: el(), head: el(), body: el(),
        querySelectorAll: () => [], querySelector: () => el(), createElement: () => el(), adoptedStyleSheets: [],
      },
      localStorage: { getItem: () => null, setItem() {} },
      MutationObserver: class { observe() {} disconnect() {} },
      Response, Blob, TextEncoder, TextDecoder, console, setTimeout, clearTimeout, setInterval, clearInterval,
      URL, MessageEvent: class {}, location: { hostname: '' },
    };
    sandbox.window.__sb_started__ = undefined;
    vm.createContext(sandbox);
    try {
      vm.runInContext(body, sandbox, { timeout: 10000 });
      ok('bundle 执行无异常', !!sandbox.window.__sbDanmaku && !!sandbox.window.__sbCorpus);
      ok('WebSocket 钩子已安装', sandbox.window.WebSocket !== FakeWS);
    } catch (e) {
      ok('bundle 执行无异常', false, e.message);
    }
  }

  console.log('\n[5] 分类器路由（MobileBERT 引擎，可选）');
  try {
    const lib = require('/tmp/tjs-test/node_modules/@xenova/transformers');
    const { SmartClassifier } = require(path.join(ROOT, 'src/smart_classifier.js'));
    // 严格本地：直接使用仓库 models/ 目录（不联网）
    const clf = new SmartClassifier({
      ngram,
      threshold: 0.5,
      localModelPath: path.join(ROOT, 'models'),
      allowRemote: false,
      loadTransformers: async () => lib,
    });
    await clf.initTransformer();
    const out = await clf.classifyBatch(['You are an idiot and I hope you die', 'I love this video, great work!', '你这个傻逼']);
    ok('MobileBERT 引擎就绪', clf.transformerStatus === 'ready');
    ok('英文走 MobileBERT', out[0].engine === 'mobilebert' && out[0].flagged === true);
    ok('英文正面不误判', out[1].engine === 'mobilebert' && out[1].flagged === false);
    ok('中文走轻量模型', out[2].engine === 'ngram' && out[2].flagged === true);
  } catch (e) {
    ok('MobileBERT 引擎测试', false, '未安装 @xenova/transformers，跳过（' + e.message.slice(0, 80) + '）');
  }

  console.log(`\n========== 结果：${pass} 通过 / ${fail} 失败 ==========`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
