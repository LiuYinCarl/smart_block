/**
 * main.js — 入口：装配所有模块（油猴脚本 / 扩展共用）
 *
 * 时序：
 *  - 脚本注入时（document-start）：立即安装 B 站弹幕钩子（WebSocket/fetch/XHR），
 *    判定函数延迟就绪，就绪前一律放行（fail-open）。
 *  - DOMContentLoaded 后：训练轻量 n-gram 模型 → 装配分类器 → 启动评论监听 →
 *    创建控制面板 → 懒加载 MobileBERT（约 25.7MB < 50MB，仅首次下载并缓存）。
 *
 * 可选：fetch 垫片（GM_xmlhttpRequest）绕开严格站点的 CSP/CORS，保证模型可下载。
 */

/* global document, window, GM_xmlhttpRequest, transformers */

(function () {
  'use strict';

  if (window.__sb_started__) return;
  window.__sb_started__ = true;

  // ============ 弹幕钩子（提前安装，判定延迟就绪） ============
  let isBadImpl = null; // (text) => boolean，ngram 就绪后设置
  function installEarlyHooks() {
    const D = window.__sbDanmaku;
    if (!D || window.__sb_early_hooks_done__) return;
    window.__sb_early_hooks_done__ = true;
    const getIsBad = async () => (text) => (isBadImpl ? isBadImpl(text) : false);
    D.installWebSocketHook(getIsBad);
    D.installFetchHook(getIsBad);
    D.installXhrHook(getIsBad);
  }
  installEarlyHooks();

  // ============ 可选：CSP 安全下载垫片（油猴环境） ============
  function installFetchShim() {
    if (typeof GM_xmlhttpRequest === 'undefined') return;
    if (window.__sb_fetch_shim__) return;
    window.__sb_fetch_shim__ = true;
    const origFetch = window.fetch;
    const ALLOWED = ['http://127.0.0.1', 'http://localhost', 'https://huggingface.co/', 'https://cdn.jsdelivr.net/'];
    window.fetch = function (input, init) {
      let url = typeof input === 'string' ? input : (input && input.url) || '';
      if (!ALLOWED.some((p) => url.startsWith(p))) return origFetch.apply(this, arguments);
      return new Promise((resolve, reject) => {
        GM_xmlhttpRequest({
          method: (init && init.method) || 'GET',
          url,
          responseType: 'arraybuffer',
          onload: (r) => {
            if (r.status >= 200 && r.status < 300) {
              resolve(new Response(r.response, { status: r.status, statusText: r.statusText }));
            } else reject(new Error('HTTP ' + r.status));
          },
          onerror: (e) => reject(e),
          ontimeout: () => reject(new Error('timeout')),
        });
      });
    };
  }

  // ============ 主流程 ============
  function start() {
    const UI = window.__sbUI;
    const NGram = window.__sbNGram;
    const SmartClassifier = window.__sbClassifier;
    const CommentWatcher = window.__sbWatcher;
    if (!UI || !NGram || !SmartClassifier || !CommentWatcher) {
      console.warn('[SmartBlock] 模块未加载完全，跳过启动');
      return;
    }

    installFetchShim();

    const settings = UI.loadSettings();

    // 1) 轻量模型：优先加载预训练权重（build 时离线训练，浏览器免训练），无权重则运行时训练
    const ngram = new NGram.NGramModel(window.__sbCorpus || []);
    if (window.__sbModelWeights) {
      try { ngram.loadWeights(window.__sbModelWeights); }
      catch (e) { console.warn('[SmartBlock] 权重加载失败，回退运行时训练：', e); ngram.train(); }
    } else {
      ngram.train();
    }

    // 2) 统一分类器
    const classifier = new SmartClassifier.SmartClassifier({
      ngram,
      threshold: settings.threshold,
      // 严格本地：默认从本地静态服务加载模型（仓库根目录起 python3 -m http.server 8000）
      localModelPath: window.__sbModelLocalPath || 'http://127.0.0.1:8000/models',
      allowRemote: false,
      loadTransformers: () => {
        const libLoader = window.__sbLibLoader;
        if (libLoader) {
          // 仅本地源（油猴 @require 注入 / 扩展内嵌库），绝不联网
          return libLoader.loadTransformersLibrary().then((lib) => {
            try {
              if (lib.env && lib.env.backends && lib.env.backends.onnx && lib.env.backends.onnx.wasm) {
                // WASM 引擎同样本地化：仓库 lib/wasm/（本地静态服务）或扩展内置。
                // 强制单线程 + 非 proxy，避免请求未本地化的 threaded wasm。
                const w = lib.env.backends.onnx.wasm;
                w.wasmPaths = window.__sbWasmPath || 'http://127.0.0.1:8000/lib/wasm/';
                w.numThreads = 1;
                w.proxy = false;
              }
            } catch (e) { /* ignore */ }
            return lib;
          });
        }
        const lib = (typeof transformers !== 'undefined') ? transformers : (window.transformers || null);
        if (lib && lib.pipeline) return Promise.resolve(lib);
        return Promise.reject(new Error('推理引擎库未注入'));
      },
    });

    // 3) 同步判定（弹幕用，ngram + 缓存，微秒级）
    const resultCache = new Map();
    function syncIsBad(text) {
      const key = text + '#' + settings.threshold;
      let hit = resultCache.get(key);
      if (hit === undefined) {
        const r = ngram.predict(text);
        hit = r.scores.negative >= settings.threshold;
        if (resultCache.size > 20000) resultCache.clear();
        resultCache.set(key, hit);
      }
      return hit;
    }
    isBadImpl = (text) => {
      if (!settings.enabled || settings.mode === 'off') return false;
      return syncIsBad(text);
    };

    // 判定桥：MAIN world 钩子经 __sb_ask 请求弹幕判定，这里同步回复
    // （dispatchEvent 跨 world 同步执行，因此弹幕过滤无额外延迟）
    const dmStats = { asked: 0, filtered: 0 };
    const onAsk = (e) => {
      if (!e || !e.detail || !e.detail.text) return;
      dmStats.asked++;
      const flag = isBadImpl(e.detail.text);
      if (flag) dmStats.filtered++;
      document.dispatchEvent(new CustomEvent('__sb_answer', {
        detail: { key: e.detail.key, flag },
      }));
    };
    document.addEventListener('__sb_ask', onAsk);

    // 4) 评论监听
    let transformerQueued = false;
    const queueTransformer = () => {
      console.log('[SmartBlock] queueTransformer 触发，开始加载多语言模型');
      if (transformerQueued) return;
      transformerQueued = true;
      classifier.initTransformer();
    };
    const watcher = new CommentWatcher.CommentWatcher({
      useHeuristic: settings.useHeuristic,
      classifyBatch: (texts) => classifier.classifyBatch(texts),
      onFirstBatch: () => {
        console.log('[SmartBlock] onFirstBatch 触发, loadTransformer=', settings.loadTransformer, 'enabled=', settings.enabled);
        if (settings.loadTransformer && settings.enabled) queueTransformer();
      },
      onResult: (el, result) => {
        // 标记模式：每条评论都加性质标签（负面/中性/正面）
        if (!settings.enabled || settings.mode === 'off') return;
        if (settings.mode === 'mark') UI.markElement(el, result, watcher.config);
      },
      onFlagged: (el, result) => {
        if (!settings.enabled || settings.mode === 'off') return;
        if (settings.mode === 'hide') UI.hideElement(el, result, watcher.config);
        else UI.markElement(el, result, watcher.config); // mark 模式由 onResult 标记（此处去重跳过）
      },
    });
    watcher.start();

    // 5) 控制面板
    function applySettings(s) {
      classifier.threshold = s.threshold;
      resultCache.clear();
      if (s.loadTransformer && classifier.transformerStatus === 'idle') {
        classifier.initTransformer();
      }
      if (s.mode === 'off') {
        document.querySelectorAll('[data-sb-hidden]').forEach((el) => {
          el.style.display = '';
        });
        document.querySelectorAll('[data-sb-ui].sb-hide-card').forEach((c) => c.remove());
      }
    }
    const panel = UI.createPanel({
      settings,
      onSettingsChange: applySettings,
      getStats: () => ({
        processed: watcher.stats.processed,
        flagged: watcher.stats.flagged,
        dmAsked: dmStats.asked,
        dmFiltered: dmStats.filtered,
      }),
      getModelStatus: () => classifier.transformerStatus,
    });

    // 6) 懒加载 MobileBERT：已知评论站点延迟 1.5s 加载；未知站点等检测到评论后再加载
    if (settings.loadTransformer && settings.enabled) {
      if (watcher.config) {
        setTimeout(queueTransformer, 1500);
      } else if (!settings.useHeuristic) {
        // 未知站点且不启用启发式 → 不下载模型
      }
      // 未知站点 + 启发式开启：由 onFirstBatch 触发
    }

    UI.injectStyles();
    window.__sbApi = { classifier, watcher, panel, settings, syncIsBad, isBad: isBadImpl, applySettings };
    console.log('[SmartBlock] 已启动 · 轻量模型样本:', ngram.nSamples, '· 弹幕拦截:', window.__sbDanmaku ? 'on' : 'off');
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start, { once: true });
  } else {
    start();
  }
})();
