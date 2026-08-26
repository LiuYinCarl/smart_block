/**
 * library_loader.js — 推理库加载器（严格本地，零外网）
 *
 * 策略：只用显式传入的本地源（如演示页 lib/transformers.min.js、
 * 扩展内嵌库、油猴 @require 注入的库），不配置任何 CDN。
 * 源不可用时直接报错，绝不联网重试。
 */

/* global module, window, document, transformers */

/** 动态注入 <script> 并等待加载完成 */
function loadScript(src) {
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src;
    s.async = true;
    s.onload = () => { resolve(); };
    s.onerror = () => { try { s.remove(); } catch (e) { /* ignore */ } reject(new Error('本地文件加载失败: ' + src)); };
    document.head.appendChild(s);
  });
}

function currentLib() {
  if (typeof transformers !== 'undefined' && transformers && transformers.pipeline) return transformers;
  if (typeof window !== 'undefined' && window.transformers && window.transformers.pipeline) return window.transformers;
  return null;
}

/**
 * 加载 transformers 库（仅本地源）。
 * @param {Object} [opts]
 * @param {string[]} [opts.extraSources=[]] 本地源（文件路径/URL），按序尝试
 * @param {(msg: string) => void} [opts.onStatus] 加载状态回调
 * @returns {Promise<object>} transformers 库对象
 */
async function loadTransformersLibrary(opts = {}) {
  const existing = currentLib();
  if (existing) return existing;

  const sources = opts.extraSources || [];
  let lastErr = null;
  for (const src of sources) {
    try {
      if (opts.onStatus) opts.onStatus('加载本地推理引擎：' + src);
      await loadScript(src);
      const lib = currentLib();
      if (lib) return lib;
      lastErr = new Error('脚本已加载但未暴露 transformers 全局: ' + src);
    } catch (e) {
      lastErr = e;
      console.warn('[SmartBlock] 本地推理库源不可用：', src, e && e.message);
    }
  }
  throw new Error('推理引擎库不可用（本地源缺失：' + (sources.join(', ') || '无') + '），请确认仓库文件完整');
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { loadTransformersLibrary, loadScript };
}
