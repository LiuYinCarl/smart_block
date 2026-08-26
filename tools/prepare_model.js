#!/usr/bin/env node
/**
 * prepare_model.js — 合并模型分片，还原完整 ONNX 权重
 *
 * 背景：GitHub 单文件上限 100MB，model_quantized.onnx（约 130MB）以 45MB 分片
 * （model_quantized.onnx.part00/01/02）提交在仓库中，克隆后需合并还原才能推理。
 * 本脚本幂等：权重已存在时直接跳过。npm run build 会自动调用本脚本。
 *
 * 用法：node tools/prepare_model.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ONNX_DIR = path.join(__dirname, '..', 'models', 'Xenova', 'distilbert-base-multilingual-cased-sentiments-student', 'onnx');
const TARGET = path.join(ONNX_DIR, 'model_quantized.onnx');

if (fs.existsSync(TARGET)) {
  console.log('✓ 模型权重已存在，跳过合并');
  process.exit(0);
}

if (!fs.existsSync(ONNX_DIR)) {
  console.error('✘ 模型目录不存在：' + ONNX_DIR + '\n  请运行 tools/download_model.sh 下载模型');
  process.exit(1);
}

const parts = fs.readdirSync(ONNX_DIR)
  .filter((f) => /^model_quantized\.onnx\.part\d+$/.test(f))
  .sort();

if (!parts.length) {
  console.error('✘ 未找到模型分片（model_quantized.onnx.part*），请运行 tools/download_model.sh 下载模型');
  process.exit(1);
}

const merged = Buffer.concat(parts.map((p) => fs.readFileSync(path.join(ONNX_DIR, p))));
fs.writeFileSync(TARGET, merged);
console.log(`✓ 已合并 ${parts.length} 个分片 → ${path.relative(process.cwd(), TARGET)}（${(merged.length / 1024 / 1024).toFixed(1)} MB）`);

// 完整性校验（分片提交时随仓库附带 sha256）
const shaFile = TARGET + '.sha256';
if (fs.existsSync(shaFile)) {
  const expect = fs.readFileSync(shaFile, 'utf8').trim().split(/\s+/)[0];
  const actual = crypto.createHash('sha256').update(fs.readFileSync(TARGET)).digest('hex');
  if (actual !== expect) {
    fs.unlinkSync(TARGET);
    console.error(`✘ SHA256 校验失败（期望 ${expect}，实际 ${actual}），已删除损坏文件`);
    process.exit(1);
  }
  console.log('✓ SHA256 校验通过');
}
