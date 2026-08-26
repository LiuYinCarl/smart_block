/**
 * ngram_model.js — 极轻量字符 n-gram 文本分类模型（朴素贝叶斯）
 *
 * 设计目标：
 *  - 体积：无任何权重文件，模型在运行时由内置语料实时「训练」，实质是
 *    统计字符 n-gram 在各类别中的出现频次，内存占用仅为语料规模级别（<1MB）。
 *  - 语言：字符级 n-gram，对中文/日文/韩文/英文等任意语言通用。
 *  - 用途：在「下载的 Transformer 模型」不可用或面对非英语文本时，
 *    兜底完成短文本（评论/弹幕）的 negative / neutral / positive 标注。
 *
 * 算法：字符 n-gram（n=2..3，可选 1）→ 多项式朴素贝叶斯
 *  （log 空间 + add-α 平滑 + 均匀先验），gram 以字符串为键直接计数
 *  （语料规模小，无需哈希，避免碰撞带来的误判）。
 */

/* global module */

const LABELS = ['negative', 'neutral', 'positive'];

class NGramModel {
  /**
   * @param {Array<[string,string]>} corpus [文本, 标签] 数组
   * @param {Object} [opts]
   * @param {number} [opts.ngramMin=1] 最小 n-gram 长度
   * @param {number} [opts.ngramMax=3] 最大 n-gram 长度
   * @param {number} [opts.alpha=0.3] 平滑系数
   * @param {number} [opts.scale=2.0] 对数似然放大系数（控制置信度锐度）
   */
  constructor(corpus, opts = {}) {
    this.corpus = corpus || [];
    this.ngramMin = opts.ngramMin ?? 1;
    this.ngramMax = opts.ngramMax ?? 3;
    this.alpha = opts.alpha ?? 0.3;
    this.scale = opts.scale ?? 2.0;
    this.C = LABELS.length;
    /** @type {Array<Map<string,number>>} */
    this.classCounts = null; // classCounts[c]: gram -> 出现次数
    this.classTotals = new Float64Array(this.C);
    this.trained = false;
  }

  static get LABELS() { return LABELS; }

  /** 文本归一化：小写、折叠空白、限制长度 */
  normalizeText(text) {
    return String(text || '')
      .toLowerCase()
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 160);
  }

  /** 提取字符 n-gram（字符串键，去重） */
  features(text) {
    const t = this.normalizeText(text);
    if (!t) return [];
    const feats = [];
    const seen = new Set();
    const padded = ' ' + t + ' '; // 首尾补空白，保留边界信息
    for (let n = this.ngramMin; n <= this.ngramMax; n++) {
      if (padded.length < n) continue;
      for (let i = 0; i + n <= padded.length; i++) {
        const gram = padded.slice(i, i + n);
        if (!seen.has(gram)) {
          seen.add(gram);
          feats.push(gram);
        }
      }
    }
    return feats;
  }

  /** 训练：统计各类别 n-gram 频次（毫秒级） */
  train() {
    const counts = Array.from({ length: this.C }, () => new Map());
    const totals = new Float64Array(this.C);
    let nSamples = 0;
    for (const [text, label] of this.corpus) {
      const y = LABELS.indexOf(label);
      if (y < 0) continue;
      nSamples++;
      const feats = this.features(text);
      for (const g of feats) {
        counts[y].set(g, (counts[y].get(g) || 0) + 1);
        totals[y]++;
      }
    }
    if (!nSamples) throw new Error('corpus empty');
    const vocab = new Set();
    for (const map of counts) for (const g of map.keys()) vocab.add(g);
    this.vocabSize = vocab.size;
    this.classCounts = counts;
    this.classTotals = totals;
    this.nSamples = nSamples;
    this.trained = true;
    return this;
  }

  /**
   * 导出模型权重（紧凑格式）：供离线训练后内嵌到脚本，浏览器无需携带语料。
   * 只保留判别性 n-gram（出现 ≥2 次且在某类显著占优），控制体积。
   * 返回 { t: [类总频], g: { gram: "c0,c1,c2" } }
   */
  exportWeights() {
    const map = {};
    for (let c = 0; c < this.C; c++) {
      for (const [g, cnt] of this.classCounts[c]) {
        (map[g] = map[g] || [0, 0, 0])[c] = cnt;
      }
    }
    // 全量保留（保证加载权重后与训练推理一致）；体积 2-4MB，仍远小于 50MB 预算
    const final = {};
    for (const [g, counts] of Object.entries(map)) {
      final[g] = counts[0] + ',' + counts[1] + ',' + counts[2];
    }
    return { t: Array.from(this.classTotals), g: final };
  }

  /** 从权重恢复模型（跳过训练，直接推理） */
  loadWeights(w) {
    if (!w || !w.t || !w.g) throw new Error('权重格式错误');
    this.classTotals = Float64Array.from(w.t);
    this.classCounts = [new Map(), new Map(), new Map()];
    for (const g of Object.keys(w.g)) {
      const counts = w.g[g].split(',').map(Number);
      for (let c = 0; c < this.C; c++) {
        if (counts[c] > 0) this.classCounts[c].set(g, counts[c]);
      }
    }
    this.vocabSize = Object.keys(w.g).length;
    this.trained = true;
    return this;
  }

  /** 预测：返回 { label, scores: {negative,neutral,positive} } */
  predict(text) {
    const feats = this.features(text);
    const alpha = this.alpha;
    // log 空间似然（均匀先验，避免多数类偏置）
    // 平滑：log((cnt+α)/(total_c + α·V))，V 为词表大小；未出现过的 gram 对各类别
    // 贡献近似相同（趋于均匀），不会引入类别先验。
    const V = Math.max(1, this.vocabSize || 1);
    const logits = new Float64Array(this.C);
    for (let c = 0; c < this.C; c++) {
      const denom = this.classTotals[c] + alpha * V;
      let acc = 0;
      const map = this.classCounts[c];
      for (const g of feats) {
        const cnt = map.get(g) || 0;
        acc += Math.log((cnt + alpha) / denom);
      }
      logits[c] = acc * this.scale;
    }
    // softmax
    let max = -Infinity;
    for (let c = 0; c < this.C; c++) if (logits[c] > max) max = logits[c];
    let sum = 0;
    const probs = new Float64Array(this.C);
    for (let c = 0; c < this.C; c++) {
      probs[c] = Math.exp(logits[c] - max);
      sum += probs[c];
    }
    for (let c = 0; c < this.C; c++) probs[c] /= sum;

    const scores = {};
    let label = LABELS[0], best = -1;
    for (let c = 0; c < this.C; c++) {
      scores[LABELS[c]] = probs[c];
      if (probs[c] > best) { best = probs[c]; label = LABELS[c]; }
    }
    return { label, scores };
  }
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { NGramModel, LABELS };
}
