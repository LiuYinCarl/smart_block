/**
 * smart_classifier.js — 统一文本标注接口
 *
 * 双引擎自动路由：
 *  - 中文/日文/韩文等 CJK 文本 → 内置 n-gram 模型（永远可用，毫秒级）
 *  - 英文/拉丁文本 → 下载的小型语言模型 MobileBERT-MNLI 零样本分类
 *    （约 25.7MB < 50MB，首次自动下载并缓存，推理完全在本地浏览器进行）
 *  - 如果 Transformer 引擎不可用（离线 / 加载失败），全部回退到 n-gram。
 *
 * 返回统一结果：{ text, label, score, flagged, engine }
 *  - ngram     : label ∈ negative/neutral/positive，flagged = P(negative) ≥ 阈值
 *  - mobilebert: label ∈ toxic/negative/neutral/positive，flagged = P(toxic)+P(negative) ≥ 阈值
 */

/* global module */

function isCJK(text) {
  let cjk = 0, total = 0;
  for (const ch of String(text || '')) {
    if (/\s/.test(ch)) continue;
    total++;
    const c = ch.codePointAt(0);
    if (
      (c >= 0x4e00 && c <= 0x9fff) ||   // CJK 统一表意文字
      (c >= 0x3400 && c <= 0x4dbf) ||   // CJK 扩展 A
      (c >= 0x3040 && c <= 0x30ff) ||   // 日文假名
      (c >= 0xac00 && c <= 0xd7af)      // 韩文
    ) cjk++;
  }
  return total > 0 && cjk / total >= 0.2;
}

class SmartClassifier {
  /**
   * @param {Object} opts
   * @param {object} opts.ngram 已训练的 NGramModel 实例
   * @param {number} [opts.threshold=0.5] 触发标注/隐藏的阈值
   * @param {() => Promise<object>} [opts.loadTransformers] 懒加载 transformers 库（返回全局对象）
   * @param {string} [opts.modelId='Xenova/mobilebert-uncased-mnli']
   * @param {string[]} [opts.labels=['toxic','negative','neutral','positive']]
   * @param {string|null} [opts.localModelPath=null] 本地模型目录（相对页面或绝对 URL）。
   *   设置后**只**从本地加载（离线可用）；本地缺失时直接失败，绝不联网。
   * @param {boolean} [opts.allowRemote=false] 是否允许远端加载（默认 false：严格本地）。
   */
  constructor(opts = {}) {
    this.ngram = opts.ngram;
    this.threshold = opts.threshold ?? 0.5;
    this.loadTransformers = opts.loadTransformers || null;
    this.modelId = opts.modelId || 'Xenova/mobilebert-uncased-mnli';
    this.labels = opts.labels || ['toxic', 'negative', 'neutral', 'positive'];
    this.localModelPath = opts.localModelPath || null;
    this.allowRemote = opts.allowRemote ?? false;

    this.pipe = null;
    this.transformerStatus = 'idle'; // idle | loading | ready | error | unavailable
    this.transformerError = null;
    this._chain = Promise.resolve();

    // 结果缓存（按文本哈希去重，LRU 上限）
    this.cache = new Map();
    this.cacheCap = 8000;
  }

  get stats() {
    return {
      ngramSamples: this.ngram ? this.ngram.nSamples : 0,
      transformerStatus: this.transformerStatus,
      cacheSize: this.cache.size,
    };
  }

  /** 懒加载并初始化 Transformer 零样本分类器（幂等） */
  initTransformer() {
    if (!this.loadTransformers) {
      this.transformerStatus = 'unavailable';
      return Promise.resolve();
    }
    if (this.transformerStatus === 'ready' || this.transformerStatus === 'loading') {
      return this._chain;
    }
    this.transformerStatus = 'loading';
    this._chain = (async () => {
      try {
        const lib = await this.loadTransformers();
        if (!lib || !lib.pipeline) throw new Error('transformers 库不可用');
        // 注意：esbuild IIFE 打包后 lib.env 是 getter-only 属性，**不能**重新赋值
        // （浏览器严格模式下会抛 "Cannot set property env ... which has only a getter"）。
        // 因此只读取 env 并修改其自身属性。
        let env = lib.env;
        if (!env) {
          try { lib.env = {}; env = lib.env; } catch (e) { env = {}; } // 库无 env 时尝试创建，失败则用孤立对象
        }
        if (this.localModelPath) {
          // 严格本地：只从本地目录加载模型
          env.allowLocalModels = true;
          env.localModelPath = this.localModelPath;
        } else {
          env.allowLocalModels = false;
        }
        env.allowRemoteModels = this.allowRemote; // 默认 false：绝不访问远端
        if (typeof caches !== 'undefined' && !this.allowRemote) {
          // 本地模式不需要浏览器缓存（文件已在仓库）
          env.useBrowserCache = false;
        } else if (typeof caches !== 'undefined') {
          env.useBrowserCache = true;
        }
        this.pipe = await lib.pipeline('zero-shot-classification', this.modelId, {
          quantized: true,
          progress_callback: (p) => { this.lastProgress = p; },
        });
        this.transformerStatus = 'ready';
      } catch (e) {
        this.transformerStatus = 'error';
        this.transformerError = String(e && e.message || e);
        console.warn('[SmartBlock] MobileBERT 加载失败，将回退到 n-gram 引擎：', e);
      }
    })();
    return this._chain;
  }

  /** 单条文本分类 */
  async classify(text) {
    const r = await this.classifyBatch([text]);
    return r[0];
  }

  /** 批量分类（自动路由 + 缓存） */
  async classifyBatch(texts) {
    const results = [];
    const cjkBatch = [], enBatch = [];

    for (const t of texts) {
      const key = this._cacheKey(t);
      const hit = this.cache.get(key);
      if (hit) { results.push(hit); continue; }
      const item = { text: t, key };
      results.push(item);
      (isCJK(t) ? cjkBatch : enBatch).push(item);
    }

    // 中文等 → ngram（同步，快）
    if (cjkBatch.length) {
      for (const it of cjkBatch) {
        const r = this.ngram.predict(it.text);
        const score = r.scores.negative;
        const res = {
          text: it.text,
          label: r.label,
          score,
          flagged: score >= this.threshold,
          engine: 'ngram',
        };
        it._res = res;
      }
    }

    // 英文等 → transformer（若可用）
    if (enBatch.length) {
      const ready = this.transformerStatus === 'ready' && this.pipe;
      if (ready) {
        try {
          const outs = await this._runTransformer(enBatch.map((x) => x.text));
          for (let i = 0; i < enBatch.length; i++) {
            const it = enBatch[i];
            const o = outs[i] || {};
            const scores = {};
            for (let j = 0; j < (o.labels || []).length; j++) scores[o.labels[j]] = o.scores[j] || 0;
            const bad = (scores.toxic || 0) + (scores.negative || 0);
            let label = o.labels && o.labels[0] || 'neutral';
            it._res = {
              text: it.text,
              label,
              score: bad,
              flagged: bad >= this.threshold,
              engine: 'mobilebert',
              scores,
            };
          }
        } catch (e) {
          console.warn('[SmartBlock] transformer 推理失败，回退 ngram：', e);
          for (const it of enBatch) {
            const r = this.ngram.predict(it.text);
            it._res = {
              text: it.text, label: r.label, score: r.scores.negative,
              flagged: r.scores.negative >= this.threshold, engine: 'ngram',
            };
          }
        }
      } else {
        for (const it of enBatch) {
          const r = this.ngram.predict(it.text);
          it._res = {
            text: it.text, label: r.label, score: r.scores.negative,
            flagged: r.scores.negative >= this.threshold, engine: 'ngram',
          };
        }
      }
    }

    // 写回结果与缓存
    for (const it of results) {
      if (it._res) {
        it._res.engine = it._res.engine; // noop，防呆
        Object.assign(it, it._res);
        delete it._res;
        this._cachePut(it.key, it);
      } else {
        // 理论上不会走到
        Object.assign(it, { label: 'neutral', score: 0, flagged: false, engine: 'ngram' });
      }
    }
    return results;
  }

  /** 串行化 Transformer 调用，避免 WASM 并发抖动 */
  _runTransformer(texts) {
    const task = this._chain.then(() => this.pipe(texts, this.labels, {
      hypothesis_template: 'This text is {}.',
      multi_label: false,
    }));
    this._chain = task.then(() => undefined, () => undefined);
    return task;
  }

  _cacheKey(text) {
    // 归一化后取哈希作为缓存键
    const t = String(text || '').trim().toLowerCase();
    let h = 5381;
    for (let i = 0; i < t.length; i++) h = ((h << 5) + h) ^ t.charCodeAt(i);
    return (h >>> 0).toString(36) + ':' + t.length;
  }

  _cachePut(key, value) {
    if (this.cache.size >= this.cacheCap) {
      const oldest = this.cache.keys().next().value;
      this.cache.delete(oldest);
    }
    this.cache.set(key, value);
  }
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { SmartClassifier, isCJK };
}
