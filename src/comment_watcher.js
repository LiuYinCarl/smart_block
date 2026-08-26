/**
 * comment_watcher.js — 网页评论/DOM 弹幕监听
 *
 * 通过 MutationObserver 监听页面新增的评论节点，配合 requestIdleCallback
 * 在浏览器空闲时批量提取文本并交给分类器判定，命中后回调 UI 进行标记/隐藏。
 * 已知站点使用精确选择器；其他站点启用保守的启发式匹配（可关闭）。
 */

/* global module, MutationObserver, requestIdleCallback */

/** 站点配置：leafSelector 取文本，containerSelector 做标记/隐藏 */
const SITE_CONFIGS = {
  'www.bilibili.com': {
    leafSelectors: ['.reply-content', '.sub-reply-item .reply-content'],
    containerSelectors: ['.reply-item', '.sub-reply-item'],
  },
  'm.bilibili.com': {
    leafSelectors: ['.reply-content', '.reply-item .reply-content'],
    containerSelectors: ['.reply-item'],
  },
  'www.youtube.com': {
    leafSelectors: ['ytd-comment-view-model #content-text', 'ytd-comment-renderer #content-text'],
    containerSelectors: ['ytd-comment-renderer', 'ytd-comment-view-model'],
  },
  'm.youtube.com': {
    leafSelectors: ['ytm-comment-thread-renderer #content-text'],
    containerSelectors: ['ytm-comment-thread-renderer'],
  },
  'www.zhihu.com': {
    // 知乎新版评论内容元素为 .CommentContent（hash 类名容器内）
    leafSelectors: [
      '.CommentContent',
      '.CommentItem .RichText',
      '.CommentItem-content',
      '.CommentItem .RichText-inner',
    ],
    containerSelectors: ['.CommentContent', '.CommentItem'],
    // 知乎评论区默认折叠，需点击「xx 条评论」按钮展开
    expandSelectors: [
      '.ContentItem-action[class*="Button"]',
      '.ContentItem-action',
      'button[class*="Comment"]',
    ],
  },
  'weibo.com': {
    leafSelectors: ['.comment .WB_text', '.list_box .WB_text'],
    containerSelectors: ['.comment .list_box > div', '.list_box .list_box > div'],
  },
  'x.com': {
    leafSelectors: ['article [data-testid="tweetText"]'],
    containerSelectors: ['article'],
  },
  'twitter.com': {
    leafSelectors: ['article [data-testid="tweetText"]'],
    containerSelectors: ['article'],
  },
  'music.163.com': {
    leafSelectors: ['.cmtlist .cnt', '.m-cmmt .cnt'],
    containerSelectors: ['.cmtlist li', '.m-cmmt li'],
  },
  'www.douban.com': {
    leafSelectors: ['.comment-item .comment-content', '.comment .content'],
    containerSelectors: ['.comment-item'],
  },
};

const HEURISTIC_RE = /comment|reply|review|cmt|danmaku|评论|弹幕|回复/i;

function getSiteConfig(hostname) {
  if (SITE_CONFIGS[hostname]) return SITE_CONFIGS[hostname];
  // 子域名回退：m.weibo.com → weibo.com
  const parts = String(hostname || '').split('.');
  for (let i = 1; i < parts.length - 1; i++) {
    const cfg = SITE_CONFIGS[parts.slice(i).join('.')];
    if (cfg) return cfg;
  }
  return null;
}

/** 从元素提取纯文本（裁剪到合理长度） */
function extractText(el) {
  const text = (el.textContent || '').replace(/\s+/g, ' ').trim();
  if (text.length < 2 || text.length > 500) return '';
  return text;
}

/** 可见性 & 有效性检查 */
function isEligible(el) {
  if (!el || el.nodeType !== 1) return false;
  if (el.closest('[data-sb-ui]')) return false;
  const tag = el.tagName;
  if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'TEXTAREA' || tag === 'INPUT' || tag === 'IFRAME') return false;
  if (el.childElementCount > 6) return false; // 容器而非单条评论
  const rect = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
  if (rect && rect.width === 0 && rect.height === 0) return false;
  return true;
}

class CommentWatcher {
  /**
   * @param {Object} opts
   * @param {(texts: string[]) => Promise<Array<{text:string, flagged:boolean, label:string, score:number, engine:string}>>} opts.classifyBatch
   * @param {(el: Element, result: object) => void} opts.onFlagged 命中回调
   * @param {boolean} [opts.useHeuristic=false] 未知站点是否启用启发式
   */
  constructor(opts) {
    this.classifyBatch = opts.classifyBatch;
    this.onResult = opts.onResult || null;   // 每条评论结果（标记所有性质用）
    this.onFlagged = opts.onFlagged || null; // 仅负面命中
    this.onFirstBatch = opts.onFirstBatch || null;
    this.useHeuristic = opts.useHeuristic ?? false;
    const loc = (typeof location !== 'undefined' ? location
      : (typeof window !== 'undefined' && window.location)) || { hostname: '' };
    this.config = getSiteConfig(loc.hostname);
    this.processed = new WeakSet();
    this.queue = [];
    this._expandTimers = [];
    this.busy = false;
    this.stats = { processed: 0, flagged: 0 };
    this._idle = null;
    this._observer = null;
    this._obTimer = null;
    this._visCb = null; // 页面不可见时挂起的 visibilitychange 回调
  }

  /** 启动监听 */
  start() {
    if (!this.config && !this.useHeuristic) return; // 未匹配站点且未启用启发式
    const scan = () => {
      const roots = this.config ? this.config.leafSelectors : null;
      let found = 0;
      if (roots) {
        for (const sel of roots) {
          for (const el of document.querySelectorAll(sel)) {
            if (this._tryEnqueue(el)) found++;
          }
        }
      } else if (this.useHeuristic) {
        // 启发式：扫描含关键词的叶子节点
        const all = document.querySelectorAll('div, span, p, li, article');
        for (let i = 0; i < all.length; i++) {
          const el = all[i];
          if (el.childElementCount > 6) continue;
          if (!HEURISTIC_RE.test(el.className || '') && !HEURISTIC_RE.test(el.id || '') && !(el.getAttribute && HEURISTIC_RE.test(el.getAttribute('aria-label') || ''))) continue;
          if (this._tryEnqueue(el)) found++;
        }
      }
      if (found) this._flush();
    };

    this._observer = new MutationObserver(() => {
      // 节流：observer 触发后延迟统一扫描
      if (this._obTimer) return;
      this._obTimer = setTimeout(() => {
        this._obTimer = null;
        scan();
      }, 300);
    });
    this._observer.observe(document.documentElement, { childList: true, subtree: true });

    if (document.body) scan();
    else document.addEventListener('DOMContentLoaded', scan, { once: true });

    // 站点配置的评论折叠按钮：自动展开（如知乎「xx 条评论」）
    if (this.config && this.config.expandSelectors) {
      const tryExpand = () => {
        if (document.hidden) return;
        for (const sel of this.config.expandSelectors) {
          const btns = document.querySelectorAll(sel);
          for (const b of btns) {
            const t = (b.textContent || '').replace(/[\u200b\u200c\u200d\u2060\uFEFF]/g, '').trim();
            // 兼容「147 条评论」前可能带零宽空格等不可见字符
            if (/\d+\s*条评论$/.test(t) && t.length < 20) {
              try { b.click(); } catch (e) { /* ignore */ }
              return;
            }
          }
        }
      };
      this._expandTimers.push(setTimeout(tryExpand, 2500));
      this._expandTimers.push(setTimeout(tryExpand, 8000));
      this._expandTimers.push(setTimeout(tryExpand, 15000));
    }
  }

  stop() {
    if (this._observer) this._observer.disconnect();
    if (this._obTimer) { clearTimeout(this._obTimer); this._obTimer = null; }
    if (this._idle) cancelIdleCallback(this._idle);
    if (this._visCb) {
      try { document.removeEventListener('visibilitychange', this._visCb); } catch (e) { /* ignore */ }
      this._visCb = null;
    }
    for (const t of this._expandTimers) clearTimeout(t);
    this._expandTimers = [];
  }

  _tryEnqueue(el) {
    if (this.processed.has(el)) return false;
    this.processed.add(el);
    if (!isEligible(el)) return false;
    const text = extractText(el);
    if (!text) return false;
    this.queue.push({ el, text });
    return true;
  }

  _flush() {
    if (this.busy || !this.queue.length) return;
    this.busy = true;
    const schedule = () => {
      this._idle = (typeof requestIdleCallback !== 'undefined'
        ? requestIdleCallback(() => this._processSlice(), { timeout: 800 })
        : setTimeout(() => this._processSlice(), 50));
    };
    schedule();
  }

  _pageHidden() {
    return typeof document !== 'undefined' &&
      (document.hidden === true || document.visibilityState === 'hidden');
  }

  /** 页面不可见时不空转轮询：挂起，待恢复可见后再处理队列 */
  _waitVisible() {
    if (this._visCb || typeof document === 'undefined' || !document.addEventListener) return;
    const onVis = () => {
      if (this._pageHidden()) return;
      document.removeEventListener('visibilitychange', onVis);
      this._visCb = null;
      if (this.queue.length && !this.busy) this._flush();
    };
    this._visCb = onVis;
    document.addEventListener('visibilitychange', onVis);
  }

  async _processSlice() {
    try {
      if (this._pageHidden()) {
        this.busy = false;
        this._idle = null;
        this._waitVisible(); // 页面不可见时挂起，而非反复重排空闲回调
        return;
      }
      const slice = this.queue.splice(0, 10); // 批量推理（WASM 批量比逐条快，10 条一批平衡流畅度）
      if (!slice.length) { this.busy = false; return; }

      const texts = slice.map((x) => x.text);
      let results = [];
      try {
        results = await this.classifyBatch(texts);
      } catch (e) {
        results = texts.map((t) => ({ text: t, flagged: false, label: 'neutral', score: 0, engine: 'pending' }));
      }
      for (let i = 0; i < slice.length; i++) {
        const item = slice[i];
        const res = results[i] || {};
        this.stats.processed++;
        if (this.onResult) {
          try { this.onResult(item.el, res); } catch (e) { /* 单个元素处理失败不影响其他 */ }
        }
        if (res.flagged) {
          this.stats.flagged++;
          if (this.onFlagged) {
            try { this.onFlagged(item.el, res); } catch (e) { /* ignore */ }
          }
        }
      }
      if (this.onFirstBatch && !this._firstBatchDone) {
        this._firstBatchDone = true;
        try { this.onFirstBatch(); } catch (e) { /* ignore */ }
      }
    } finally {
      this.busy = false;
      if (this._pageHidden()) {
        this._idle = null;
        this._waitVisible();
      } else if (this.queue.length) {
        this._flush();
      } else {
        this._idle = null;
      }
    }
  }
}

module.exports = { CommentWatcher, getSiteConfig, extractText, SITE_CONFIGS };
