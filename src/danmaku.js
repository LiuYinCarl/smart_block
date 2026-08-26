/**
 * danmaku.js — B 站弹幕拦截模块
 *
 * 能力：
 *  1. WebSocket 钩子：在页面创建 WebSocket 之前替换 window.WebSocket，
 *     拦截直播弹幕（broadcastlv.chat.bilibili.com）的 DANMU_MSG 帧，
 *     丢弃被判定为「负面/攻击性」的弹幕，其余原样透传（fail-open）。
 *  2. fetch / XHR 钩子：拦截弹幕历史接口（seg.so protobuf / list.so XML），
 *     从响应中剔除问题弹幕后再交给页面。
 *  3. 内置最小 protobuf 编解码器（仅需 varint + length-delimited），
 *     已用真实 B 站 seg.so 数据验证（逐字节往返一致）。
 *
 * 所有钩子均「失败放行」：任何解析/分类异常都会原样透传，绝不影响页面功能。
 */

/* global module, window, document, WebSocket, fetch, XMLHttpRequest, DOMParser, XMLSerializer, MessageEvent, Blob */

// ============================ 最小 protobuf 编解码 ============================

function readVarint(buf, off) {
  let result = 0, shift = 0;
  while (true) {
    if (off >= buf.length) throw new Error('varint overflow');
    const b = buf[off++];
    result += (b & 0x7f) * 2 ** shift;
    if (!(b & 0x80)) break;
    shift += 7;
    if (shift > 60) throw new Error('varint too long');
  }
  return { value: result, offset: off };
}

/** 解析 protobuf 为原始分段（保留原始字节，可无损重组） */
function parseSegments(buf) {
  const segs = [];
  let off = 0;
  while (off < buf.length) {
    const tagStart = off;
    const { value: tag, offset: off1 } = readVarint(buf, off);
    const num = Math.floor(tag / 8), wire = tag % 8;
    let payloadStart, end;
    if (wire === 0) {
      const r = readVarint(buf, off1);
      payloadStart = off1;
      end = r.offset;
    } else if (wire === 2) {
      const r = readVarint(buf, off1);
      if (r.value > buf.length) throw new Error('bad len');
      payloadStart = r.offset;
      end = r.offset + r.value;
      if (end > buf.length) throw new Error('len overflow');
    } else if (wire === 5) {
      payloadStart = off1;
      end = off1 + 4;
    } else if (wire === 1) {
      payloadStart = off1;
      end = off1 + 8;
    } else {
      throw new Error('unsupported wire ' + wire);
    }
    segs.push({ num, wire, payload: buf.subarray(payloadStart, end), raw: buf.subarray(tagStart, end) });
    off = end;
  }
  return segs;
}

/** 按原始分段重组为 Uint8Array */
function concatSegments(segs) {
  let total = 0;
  for (const s of segs) total += s.raw.length;
  const out = new Uint8Array(total);
  let p = 0;
  for (const s of segs) { out.set(s.raw, p); p += s.raw.length; }
  return out;
}

function utf8Encode(str) {
  if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(str);
  return new Uint8Array(require('buffer').Buffer.from(str, 'utf8'));
}
function utf8Decode(u8) {
  if (typeof TextDecoder !== 'undefined') return new TextDecoder('utf-8').decode(u8);
  return require('buffer').Buffer.from(u8).toString('utf8');
}

// ============================ zlib（raw deflate） ============================

/** 浏览器：DecompressionStream；Node：zlib */
async function inflate(u8) {
  if (typeof DecompressionStream !== 'undefined') {
    const stream = new Blob([u8]).stream().pipeThrough(new DecompressionStream('deflate'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }
  return new Uint8Array(require('zlib').inflateSync(Buffer.from(u8)));
}
async function deflate(u8) {
  if (typeof CompressionStream !== 'undefined') {
    const stream = new Blob([u8]).stream().pipeThrough(new CompressionStream('deflate'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }
  return new Uint8Array(require('zlib').deflateSync(Buffer.from(u8)));
}

// ============================ 弹幕内容提取与过滤 ============================

/**
 * 从 DmSegMobileReply 中提取弹幕文本（顶层 field 1 = DanmakuElem 列表，
 * 每个 elem 的 field 7 = 文本内容）。
 */
function extractDanmakuFromProto(buf) {
  const out = [];
  let segs;
  try { segs = parseSegments(buf); } catch (e) { return out; }
  for (const s of segs) {
    if (s.num === 1 && s.wire === 2) {
      try {
        const inner = parseSegments(s.payload);
        const c = inner.find((x) => x.num === 7 && x.wire === 2);
        if (c) out.push(utf8Decode(c.payload));
      } catch (e) { /* skip */ }
    }
  }
  return out;
}

/**
 * 过滤 DmSegMobileReply：丢弃包含问题弹幕的 elem 分段。
 * 返回 { kept: Uint8Array|null, removed: string[] }，kept 为 null 表示全部被移除。
 */
function filterDanmakuProto(buf, isBad) {
  let segs;
  try { segs = parseSegments(buf); } catch (e) { return { kept: null, removed: [] }; }
  const kept = [];
  const removed = [];
  for (const s of segs) {
    if (s.num === 1 && s.wire === 2) {
      let text = null;
      try {
        const inner = parseSegments(s.payload);
        const c = inner.find((x) => x.num === 7 && x.wire === 2);
        if (c) text = utf8Decode(c.payload);
      } catch (e) { /* skip */ }
      if (text !== null && isBad(text)) {
        removed.push(text);
        continue;
      }
    }
    kept.push(s);
  }
  if (!removed.length) return { kept: null, removed };
  if (!kept.length) return { kept: new Uint8Array(0), removed }; // 全部被移除 → 空响应
  return { kept: concatSegments(kept), removed };
}

/**
 * 过滤直播 WS 消息帧（op=8）。
 * 支持 ver 0/1/2（JSON）与 ver 3（zlib+protobuf Msg）。
 * 返回 { kept: Uint8Array|null, removed: string[] }，kept 为 null 表示整帧被过滤。
 */
async function filterLiveFrame(buf, isBad) {
  if (buf.length < 16) return { kept: buf, removed: [] };
  const headerLen = (buf[4] << 8) | buf[5];
  const ver = (buf[6] << 8) | buf[7];
  const op = ((buf[8] << 24) | (buf[9] << 16) | (buf[10] << 8) | buf[11]) >>> 0;
  if (op !== 8 || headerLen < 16) return { kept: buf, removed: [] };
  const body = buf.subarray(headerLen);

  try {
    if (ver === 3) {
      const plain = await inflate(body);
      return filterMsgProtos(plain, isBad, buf, headerLen, ver, op);
    }
    let text = '';
    if (ver === 2) {
      const plain = await inflate(body);
      text = utf8Decode(plain);
    } else if (ver === 0 || ver === 1) {
      text = utf8Decode(body);
    } else {
      return { kept: buf, removed: [] };
    }
    const parsed = JSON.parse(text);
    if (parsed.cmd === 'DANMU_MSG') {
      const content = Array.isArray(parsed.info) ? parsed.info[1] : null;
      if (typeof content === 'string' && isBad(content)) {
        return { kept: null, removed: [content] };
      }
    }
    return { kept: buf, removed: [] };
  } catch (e) {
    return { kept: buf, removed: [] }; // fail-open
  }
}

/** ver=3：从解压后的 protobuf 流中过滤 DANMU_MSG */
async function filterMsgProtos(plain, isBad, originalBuf, headerLen) {
  let segs;
  try { segs = parseSegments(plain); } catch (e) { return { kept: originalBuf, removed: [] }; }
  // 按 Msg 分组：每个 Msg 以 field1(cmd) 开始
  const groups = [];
  let cur = null;
  for (const s of segs) {
    if (s.num === 1 && s.wire === 2) {
      cur = { cmd: utf8Decode(s.payload), segs: [s] };
      groups.push(cur);
    } else if (cur) {
      cur.segs.push(s);
    }
  }
  let removed = [];
  const keptSegs = [];
  for (const g of groups) {
    let drop = false;
    if (g.cmd === 'DANMU_MSG') {
      const bodySeg = g.segs.find((s) => s.num === 2 && s.wire === 2);
      if (bodySeg) {
        try {
          const json = JSON.parse(utf8Decode(bodySeg.payload));
          const content = Array.isArray(json.info) ? json.info[1] : null;
          if (typeof content === 'string' && isBad(content)) {
            drop = true;
            removed.push(content);
          }
        } catch (e) { /* pass */ }
      }
    }
    if (!drop) for (const s of g.segs) keptSegs.push(s);
  }
  if (!removed.length) return { kept: originalBuf, removed };
  if (!keptSegs.length) return { kept: null, removed };
  const newBody = await deflate(concatSegments(keptSegs));
  const header = new Uint8Array(headerLen);
  header.set(originalBuf.subarray(0, headerLen));
  const total = headerLen + newBody.length;
  header[0] = (total >> 24) & 0xff; header[1] = (total >> 16) & 0xff;
  header[2] = (total >> 8) & 0xff; header[3] = total & 0xff;
  const out = new Uint8Array(total);
  out.set(header, 0);
  out.set(newBody, headerLen);
  return { kept: out, removed };
}

// ============================ XML（list.so） ============================

/** 过滤 list.so 的 XML：剔除 <d> 中的问题弹幕 */
function filterDanmakuXml(text, isBad) {
  try {
    if (typeof DOMParser === 'undefined') return text;
    const parser = new DOMParser();
    const doc = parser.parseFromString(text, 'application/xml');
    if (doc.querySelector('parsererror')) return text; // fail-open
    const removed = [];
    const dNodes = Array.from(doc.querySelectorAll('d'));
    for (const node of dNodes) {
      const content = node.textContent || '';
      if (content && isBad(content)) {
        removed.push(content);
        node.parentNode.removeChild(node);
      }
    }
    if (!removed.length) return text;
    const serializer = new XMLSerializer();
    const head = text.slice(0, text.indexOf('>') + 1); // 保留 <?xml ...?> 头
    return head + serializer.serializeToString(doc.documentElement);
  } catch (e) {
    return text; // fail-open
  }
}

// ============================ WebSocket 钩子 ============================

function installWebSocketHook(getIsBad) {
  const NativeWS = window.WebSocket;
  if (window.__sb_ws_hooked__) return () => {};
  window.__sb_ws_hooked__ = true;

  const isDanmakuHost = (url) => {
    // 测试开关（生产环境不存在该全局）：允许本地模拟弹幕服务器
    if (typeof window !== 'undefined' && window.__sbTestDanmakuHost === true) return true;
    try {
      const u = new URL(url);
      if (/broadcastlv\.chat\.bilibili\.com/.test(u.hostname)) return true;
      return u.hostname.endsWith('.bilibili.com') && u.port === '2243';
    } catch (e) { return false; }
  };

  class FilteredWebSocket {
    constructor(url, protocols) {
      this._ws = protocols ? new NativeWS(url, protocols) : new NativeWS(url);
      this._url = url;
      this._msgListeners = [];
      this._pending = Promise.resolve();

      // 原生 message → 异步过滤 → 按序派发给页面监听器
      this._ws.addEventListener('message', (ev) => {
        const data = ev.data;
        this._pending = this._pending
          .then(async () => {
            const buf = await toBytes(data);
            if (!buf) {
              dispatchMessage(this, ev); // 文本帧直接透传
              return;
            }
            let kept = buf;
            try {
              if (isDanmakuHost(this._url)) {
                const isBad = await getIsBad();
                const r = await filterLiveFrame(buf, isBad);
                kept = r.kept;
                if (kept === null) return; // 整帧被过滤
              }
            } catch (e) { kept = buf; }
            const outEv = makeMessageEvent(this, kept, data);
            dispatchMessage(this, outEv);
          })
          .catch(() => {
            dispatchMessage(this, ev); // fail-open
          });
      });

      for (const type of ['open', 'close', 'error']) {
        this._ws.addEventListener(type, (ev) => {
          const hs = this[`_on${type}`];
          if (hs) { try { hs.call(this, ev); } catch (e) { /* ignore */ } }
        });
      }
    }

    send(data) { this._ws.send(data); }
    close(code, reason) { this._ws.close(code, reason); }

    addEventListener(type, handler, opts) {
      if (type === 'message') this._msgListeners.push(handler);
      else this._ws.addEventListener(type, handler, opts);
    }
    removeEventListener(type, handler, opts) {
      if (type === 'message') {
        const i = this._msgListeners.indexOf(handler);
        if (i >= 0) this._msgListeners.splice(i, 1);
      } else this._ws.removeEventListener(type, handler, opts);
    }

    get readyState() { return this._ws.readyState; }
    get bufferedAmount() { return this._ws.bufferedAmount; }
    get extensions() { return this._ws.extensions; }
    get protocol() { return this._ws.protocol; }
    get url() { return this._ws.url; }
    get binaryType() { return this._ws.binaryType; }
    set binaryType(v) { this._ws.binaryType = v; }
    get CONNECTING() { return 0; }
    get OPEN() { return 1; }
    get CLOSING() { return 2; }
    get CLOSED() { return 3; }
  }

  // onmessage / onopen / onclose / onerror 属性桥接
  for (const evType of ['message', 'open', 'close', 'error']) {
    Object.defineProperty(FilteredWebSocket.prototype, 'on' + evType, {
      get() { return this['_on' + evType] || null; },
      set(fn) { this['_on' + evType] = typeof fn === 'function' ? fn : null; },
    });
  }

  async function toBytes(data) {
    if (typeof Blob !== 'undefined' && data instanceof Blob) return new Uint8Array(await data.arrayBuffer());
    if (data instanceof ArrayBuffer) return new Uint8Array(data);
    if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    return null; // string 帧 → 透传
  }

  function makeMessageEvent(ws, kept, originalData) {
    if (typeof Blob !== 'undefined' && originalData instanceof Blob) {
      return new MessageEvent('message', { data: new Blob([kept]), origin: ws._url });
    }
    const ab = kept.buffer.slice(kept.byteOffset, kept.byteOffset + kept.byteLength);
    return new MessageEvent('message', { data: ab, origin: ws._url });
  }

  function dispatchMessage(ws, ev) {
    for (const h of ws._msgListeners) {
      try { h.call(ws._ws, ev); } catch (e) { /* listener 异常不影响其他 */ }
    }
    if (ws._onmessage) {
      try { ws._onmessage.call(ws._ws, ev); } catch (e) { /* ignore */ }
    }
  }

  window.WebSocket = FilteredWebSocket;
  return () => { window.WebSocket = NativeWS; window.__sb_ws_hooked__ = false; };
}

// ============================ fetch / XHR 钩子 ============================

function isDanmakuApiUrl(url) {
  try {
    const u = new URL(url);
    if (!/\.bilibili\.com/.test(u.hostname)) return false;
    return /\/x\/v[12]\/dm\/|\/dm\/list\.so|\/dm\/web\/seg\.so|\/bfs\/dm\//.test(u.pathname);
  } catch (e) { return false; }
}

function installFetchHook(getIsBad) {
  const origFetch = window.fetch;
  if (window.__sb_fetch_hooked__) return () => {};
  window.__sb_fetch_hooked__ = true;

  window.fetch = async (input, init) => {
    try {
      const url = typeof input === 'string' ? input : (input && input.url) || '';
      const resp = await origFetch(input, init);
      if (!isDanmakuApiUrl(url)) return resp;
      // 注意：浏览器 fetch Response 的 body 会自动解压 content-encoding（gzip/br/zstd），
      // resp.arrayBuffer() 返回解压后的字节，可直接解析（B 站 seg.so 是 gzip 压缩的）
      const isBad = await getIsBad();
      const buf = new Uint8Array(await resp.arrayBuffer());
      let kept = buf;
      if (/list\.so/.test(url)) {
        // XML 弹幕列表（必须先判断，/x/v[12]/dm/ 也匹配 list.so 路径）
        kept = utf8Encode(filterDanmakuXml(utf8Decode(buf), isBad));
      } else if (/seg\.so/.test(url) || /\/x\/v[12]\/dm\//.test(url)) {
        const r = filterDanmakuProto(buf, isBad);
        kept = r.kept || buf;
      }
      return new Response(kept, { status: resp.status, statusText: resp.statusText, headers: resp.headers });
    } catch (e) {
      return origFetch(input, init); // fail-open
    }
  };
  return () => { window.fetch = origFetch; window.__sb_fetch_hooked__ = false; };
}

function installXhrHook(getIsBad, getIsBadSync) {
  const XHR = window.XMLHttpRequest;
  if (window.__sb_xhr_hooked__) return () => {};
  window.__sb_xhr_hooked__ = true;
  const origOpen = XHR.prototype.open;
  const origSend = XHR.prototype.send;

  XHR.prototype.open = function (method, url, ...rest) {
    this.__sb_url = url;
    return origOpen.call(this, method, url, ...rest);
  };
  XHR.prototype.send = function (...args) {
    const self = this;
    const url = this.__sb_url || '';
    if (isDanmakuApiUrl(url) && !this.__sb_hooked) {
      this.__sb_hooked = true;
      try { console.log('[SmartBlock] XHR 弹幕命中:', url.slice(0, 90), '| responseType=', this.responseType, '| async=', this.__sb_async); } catch (e) { /* ignore */ }
      // capture 阶段：先于页面播放器的监听器执行；
      // 判定必须同步（XHR 事件派发期间没有微任务机会，async 会失败）
      this.addEventListener('load', function () {
        try {
          const isBad = (typeof getIsBadSync === 'function' ? getIsBadSync() : () => false);
          if (self.responseType === 'arraybuffer' && self.response instanceof ArrayBuffer) {
            // B 站弹幕 seg.so 用 XHR + arraybuffer（protobuf）
            const r = filterDanmakuProto(new Uint8Array(self.response), isBad);
            if (r.kept && r.kept.length !== self.response.byteLength) {
              const buf = r.kept.buffer.slice(r.kept.byteOffset, r.kept.byteOffset + r.kept.byteLength);
              Object.defineProperty(self, 'response', { configurable: true, get: () => buf });
            }
          } else if (!self.responseType && self.responseText) {
            const text = self.responseText;
            let out = text;
            if (/list\.so/.test(url)) out = filterDanmakuXml(text, isBad);
            else if (/seg\.so|\/x\/v[12]\/dm\/|\/bfs\/dm\//.test(url)) {
              const r = filterDanmakuProto(new Uint8Array(utf8Encode(text)), isBad);
              if (r.kept) out = utf8Decode(r.kept);
            }
            if (out !== text) {
              try {
                Object.defineProperty(self, 'responseText', { configurable: true, get: () => out });
                Object.defineProperty(self, 'response', { configurable: true, get: () => out });
              } catch (e) { /* 只读属性，忽略 */ }
            }
          }
        } catch (e) { /* fail-open */ }
      }, true);
    }
    return origSend.apply(this, args);
  };
  return () => { XHR.prototype.open = origOpen; XHR.prototype.send = origSend; window.__sb_xhr_hooked__ = false; };
}

module.exports = {
  readVarint, parseSegments, concatSegments, utf8Encode, utf8Decode,
  inflate, deflate,
  extractDanmakuFromProto, filterDanmakuProto, filterLiveFrame, filterDanmakuXml,
  installWebSocketHook, installFetchHook, installXhrHook,
  isDanmakuApiUrl,
};
