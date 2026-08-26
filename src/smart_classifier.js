/**
 * smart_classifier.js — 统一文本标注接口（仅大模型引擎）
 *
 * 主引擎：多语言情感分类器
 *   Xenova/distilbert-base-multilingual-cased-sentiments-student（129MB）
 *   支持中英等 100+ 语言，输出 positive / neutral / negative。
 * 所有评论文本统一走大模型；引擎未就绪时返回 neutral（不标记，等待加载完成）。
 *
 * 返回统一结果：{ text, label, score, flagged, engine }
 *  - label ∈ positive/neutral/negative
 *  - flagged = label==='negative' && score ≥ 阈值
 *  - engine ∈ 'multilingual' | 'pending'（模型未就绪）
 */

/* global module */

class SmartClassifier {
  /**
   * @param {Object} opts
   * @param {number} [opts.threshold=0.5] 触发标注的阈值
   * @param {() => Promise<object>} [opts.loadTransformers] 懒加载 transformers 库（返回全局对象）
   * @param {string} [opts.modelId='Xenova/distilbert-base-multilingual-cased-sentiments-student']
   * @param {string|null} [opts.localModelPath=null] 本地模型目录（相对页面或绝对 URL），严格本地
   * @param {boolean} [opts.allowRemote=false] 是否允许远端加载（默认 false）
   */
  constructor(opts = {}) {
    this.threshold = opts.threshold ?? 0.5;
    this.loadTransformers = opts.loadTransformers || null;
    this.modelId = opts.modelId || 'Xenova/distilbert-base-multilingual-cased-sentiments-student';
    this.localModelPath = opts.localModelPath || null;
    this.allowRemote = opts.allowRemote ?? false;

    this.pipe = null;
    this.transformerStatus = 'idle'; // idle | loading | ready | error
    this.transformerError = null;
    this._chain = Promise.resolve();

    // 结果缓存（按文本去重，LRU 上限）
    this.cache = new Map();
    this.cacheCap = 8000;
  }

  get stats() {
    return { transformerStatus: this.transformerStatus, cacheSize: this.cache.size };
  }

  /** 懒加载并初始化多语言情感分类器（幂等） */
  initTransformer() {
    if (!this.loadTransformers) {
      this.transformerStatus = 'error';
      this.transformerError = '未配置 transformers 加载器';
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
        // 注意：esbuild IIFE 打包后 lib.env 是 getter-only 属性，只能读不能赋值
        let env = lib.env;
        if (!env) {
          try { lib.env = {}; env = lib.env; } catch (e) { env = {}; }
        }
        if (this.localModelPath) {
          env.allowLocalModels = true;
          env.localModelPath = this.localModelPath;
        } else {
          env.allowLocalModels = false;
        }
        env.allowRemoteModels = this.allowRemote;
        if (typeof caches !== 'undefined' && !this.allowRemote) {
          env.useBrowserCache = false;
        }
        this.pipe = await lib.pipeline('text-classification', this.modelId, {
          quantized: true,
          progress_callback: (p) => { this.lastProgress = p; },
        });
        this.transformerStatus = 'ready';
      } catch (e) {
        this.transformerStatus = 'error';
        this.transformerError = String((e && e.message) || e);
        console.warn('[SmartBlock] 多语言模型加载失败：', e);
      }
    })();
    return this._chain;
  }

  /** 单条分类 */
  async classify(text) {
    const r = await this.classifyBatch([text]);
    return r[0];
  }

  /** 批量分类（缓存 + 大模型推理；未就绪返回 neutral 不标记） */
  async classifyBatch(texts) {
    const results = [];
    const pending = [];

    for (const t of texts) {
      const key = this._cacheKey(t);
      const hit = this.cache.get(key);
      if (hit) {
        // 阈值可在面板中随时调整：命中缓存时按当前阈值重算 flagged
        hit.flagged = hit.label === 'negative' && hit.score >= this.threshold;
        results.push(hit);
        continue;
      }
      const item = { text: t, key };
      results.push(item);
      pending.push(item);
    }

    if (pending.length) {
      const ready = this.transformerStatus === 'ready' && this.pipe;
      if (ready) {
        try {
          const outs = await this._runTransformer(pending.map((x) => x.text));
          for (let i = 0; i < pending.length; i++) {
            const it = pending[i];
            const o = outs[i] || {};
            const neg = typeof o.score === 'number' ? o.score : 0;
            const label = o.label || 'neutral';
            it._res = {
              text: it.text,
              label,
              score: neg,
              // 仅负面标签且置信度达阈值才算命中（positive 的 score 是正面置信度）
              flagged: label === 'negative' && neg >= this.threshold,
              engine: 'multilingual',
            };
          }
        } catch (e) {
          console.warn('[SmartBlock] 模型推理失败：', e);
          for (const it of pending) {
            it._res = { text: it.text, label: 'neutral', score: 0, flagged: false, engine: 'pending' };
          }
        }
      } else {
        // 模型未就绪：不标记（加载完成后后续评论正常判定）
        for (const it of pending) {
          it._res = { text: it.text, label: 'neutral', score: 0, flagged: false, engine: 'pending' };
        }
      }
    }

    for (const it of results) {
      if (it._res) {
        Object.assign(it, it._res);
        delete it._res;
        // pending（模型未就绪/推理失败）是瞬时结果，不缓存——否则一次失败会让该文本永远不再判定
        if (it.engine !== 'pending') this._cachePut(it.key, it);
      }
    }
    return results;
  }

  /** 串行化模型调用，避免 WASM 并发抖动 */
  _runTransformer(texts) {
    const task = this._chain.then(() => this.pipe(texts));
    this._chain = task.then(() => undefined, () => undefined);
    return task;
  }

  _cacheKey(text) {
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
  module.exports = { SmartClassifier };
}
