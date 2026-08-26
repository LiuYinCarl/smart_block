/**
 * main.js — 入口：只做一件事——用多语言大模型标记网页评论
 *
 * 时序：
 *  - DOMContentLoaded 后：创建分类器（多语言情感模型，约 130MB，扩展内置本地加载）→
 *    启动评论监听 → 创建控制面板；模型加载完成后评论自动开始标记。
 *  - 无轻量模型、无弹幕拦截（已移除；git 历史有备份）。
 */

/* global document, window */

(function () {
  'use strict';

  if (window.__sb_started__) return;
  window.__sb_started__ = true;

  function start() {
    const UI = window.__sbUI;
    const SmartClassifier = window.__sbClassifier;
    const CommentWatcher = window.__sbWatcher;
    const LibLoader = window.__sbLibLoader;
    if (!UI || !SmartClassifier || !CommentWatcher || !LibLoader) {
      console.warn('[SmartBlock] 模块未加载完全，跳过启动');
      return;
    }

    const settings = UI.loadSettings();

    // 1) 评论分类器：多语言情感大模型（严格本地）
    const classifier = new SmartClassifier.SmartClassifier({
      threshold: settings.threshold,
      // 扩展内置模型（chrome-extension://…/models/）；无扩展环境时回退本地静态服务
      localModelPath: window.__sbModelLocalPath || 'http://127.0.0.1:8000/models',
      allowRemote: false,
      loadTransformers: () => LibLoader.loadTransformersLibrary().then((lib) => {
        try {
          const w = lib.env.backends.onnx.wasm;
          w.wasmPaths = window.__sbWasmPath || 'http://127.0.0.1:8000/lib/wasm/';
          w.numThreads = 1;
          w.proxy = false;
        } catch (e) { /* ignore */ }
        return lib;
      }),
    });

    // 2) 评论监听（模型就绪后才启动，保证第一条评论就是 AI 判定，无 pending 补偿）
    const watcher = new CommentWatcher.CommentWatcher({
      useHeuristic: settings.useHeuristic,
      classifyBatch: (texts) => classifier.classifyBatch(texts),
      onResult: (el, result) => {
        if (!settings.enabled || settings.mode === 'off') return;
        if (result.engine === 'pending') return; // 未实际判定的不贴徽标，避免误导
        if (settings.mode === 'mark') UI.markElement(el, result, watcher.config);
      },
      onFlagged: (el, result) => {
        if (!settings.enabled || settings.mode === 'off') return;
        if (settings.mode === 'hide') UI.hideElement(el, result, watcher.config);
        else UI.markElement(el, result, watcher.config);
      },
    });

    // 3) 先加载大模型，就绪后再监听评论（失败则不处理）
    classifier.initTransformer().then(() => {
      if (classifier.transformerStatus === 'ready') {
        watcher.start();
        console.log('[SmartBlock] 模型就绪，开始标记评论');
      } else {
        console.warn('[SmartBlock] 模型加载失败，评论不处理：', classifier.transformerError);
      }
    });

    // 4) 控制面板
    const panel = UI.createPanel({
      settings,
      onSettingsChange: (s) => { classifier.threshold = s.threshold; },
      getStats: () => watcher.stats,
      getModelStatus: () => classifier.transformerStatus,
    });

    UI.injectStyles();
    window.__sbApi = { classifier, watcher, panel, settings };
    console.log('[SmartBlock] 已启动，多语言模型加载中（约 130MB，本地）');
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start, { once: true });
  } else {
    start();
  }
})();
