#!/usr/bin/env node
/**
 * check_coverage.js — 覆盖率门禁（≥90% 行覆盖率，否则退出码 1）
 *
 * 用法：node tests/check_coverage.js
 * 内部：运行 --experimental-test-coverage，解析报告并校验。
 */
'use strict';

const { spawnSync } = require('child_process');
const path = require('path');

const MIN_LINE = 90; // 行覆盖率门槛（用户要求 ≥90%）
const MIN_BRANCH = 60; // 分支覆盖率门槛（宽松；行覆盖为主）

const file = path.join(__dirname, 'unit.test.js');
const r = spawnSync(process.execPath, ['--experimental-test-coverage', '--test', '--test-reporter=tap', file], {
  encoding: 'utf8',
  timeout: 180000,
  maxBuffer: 32 * 1024 * 1024,
});

const log = (r.stdout || '') + (r.stderr || '');
const testsPassed = /# pass (\d+)/.exec(log);
const testsFailed = /# fail (\d+)/.exec(log);
if (testsFailed && Number(testsFailed[1]) > 0) {
  console.error('✘ 存在失败的测试：' + testsFailed[1] + ' 个');
  process.exit(1);
}

// 解析 "all files" 行
const m = /# all files\s*\|\s*([\d.]+)\s*\|\s*([\d.]+)\s*\|\s*([\d.]+)/.exec(log);
if (!m) {
  // 逐文件求和（all files 行缺失时）
  const lines = [];
  const re = /#\s+(\S+\.js)\s*\|\s*([\d.]+)\s*\|\s*([\d.]+)\s*\|\s*([\d.]+)/g;
  let x;
  while ((x = re.exec(log))) {
    lines.push({ file: x[1], line: parseFloat(x[2]), branch: parseFloat(x[3]), funcs: parseFloat(x[4]) });
  }
  const line = lines.reduce((a, b) => a + b.line, 0) / lines.length;
  const branch = lines.reduce((a, b) => a + b.branch, 0) / lines.length;
  console.log('覆盖报告（按文件平均）：');
  for (const l of lines) console.log(`  ${l.file}: line ${l.line}% branch ${l.branch}% funcs ${l.funcs}%`);
  const okLine = line >= MIN_LINE;
  const okBranch = branch >= MIN_BRANCH;
  console.log(`\n平均行覆盖 ${line.toFixed(2)}%（要求 ≥${MIN_LINE}%）${okLine ? '✔' : '✘'}`);
  console.log(`平均分支覆盖 ${branch.toFixed(2)}%（要求 ≥${MIN_BRANCH}%）${okBranch ? '✔' : '✘'}`);
  process.exit(okLine && okBranch ? 0 : 1);
}

const line = parseFloat(m[1]);
const branch = parseFloat(m[2]);
console.log(`行覆盖 ${line}%（要求 ≥${MIN_LINE}%）${line >= MIN_LINE ? '✔' : '✘'}`);
console.log(`分支覆盖 ${branch}%（要求 ≥${MIN_BRANCH}%）${branch >= MIN_BRANCH ? '✔' : '✘'}`);
console.log(`测试：${testsPassed ? testsPassed[1] : '?'} 通过`);
process.exit(line >= MIN_LINE && branch >= MIN_BRANCH ? 0 : 1);
