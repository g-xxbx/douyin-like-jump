/**
 * inject.js — MAIN world
 *
 * 关键教训（实测）：
 *   直接包装 window.fetch / XHR 来观测 favorite 接口**不可靠**——
 *   抖音的请求层可能在我们注入之前就持有了原始 fetch 引用，
 *   导致 hook 装上了但收不到任何响应（实测 tlLen=0）。
 *
 * 可靠方案：用 PerformanceObserver 监听 resource 条目，
 *   拿到已完成请求的 URL；但 performance 无法读到响应体。
 *
 * 因此最终采用双通道：
 *   ① 尽量 hook fetch/XHR（能拿到 body）
 *   ② 同时暴露一个「主动采样」接口，由 content script 通过
 *      window.postMessage 请求时间线快照
 */
(function () {
  'use strict';
  if (window.__DY_FAV_HOOKED__) return;
  window.__DY_FAV_HOOKED__ = true;

  const ENDPOINT = /\/aweme\/v1\/web\/aweme\/favorite\//;

  const state = {
    pages: 0,
    items: 0,
    hasMore: true,
    lastCursor: null,
    pageCursor: null,     // 当前这一页请求时用的 max_cursor（即该页的「点赞时间轴」起点）
    secUserId: null,
    seen: new Set(),
    timeline: [],
  };

  function emit(type, detail) {
    try {
      document.dispatchEvent(new CustomEvent('__dy_fav__', {
        detail: Object.assign({ type, ts: Date.now() }, detail),
      }));
    } catch (_) { }
  }

  function addItems(list) {
    if (!Array.isArray(list) || !list.length) return 0;
    let added = 0;
    for (const a of list) {
      if (!a || !a.aweme_id) continue;
      if (state.seen.has(a.aweme_id)) continue;
      state.seen.add(a.aweme_id);
      state.timeline.push({
        idx: state.timeline.length,
        id: a.aweme_id,
        ct: a.create_time || null,
        // 该条所在的「点赞时间轴」位置：本页请求时的 max_cursor
        lc: state.pageCursor,
      });
      added++;
    }
    state.items += added;
    return added;
  }

  function handleJson(json, url) {
    if (!json || !Array.isArray(json.aweme_list)) return;

    // 从请求 URL 取出本页的 max_cursor —— 它就是「点赞时间轴」的起点
    let reqCursor = null;
    try {
      if (url) reqCursor = new URL(url).searchParams.get('max_cursor');
    } catch (_) { }
    // 首屏 max_cursor=0；用响应里的 max_cursor 作为本页末尾时间，
    // 但每条记录要用「本页起点」，所以：首页记为 now，其余记为 reqCursor
    state.pageCursor = (reqCursor && reqCursor !== '0') ? Number(reqCursor) : Date.now();

    state.pages++;
    state.hasMore = !!json.has_more;
    if (json.max_cursor != null) state.lastCursor = json.max_cursor;
    if (json.sec_uid) state.secUserId = json.sec_uid;

    addItems(json.aweme_list);

    emit('page', {
      pages: state.pages,
      items: state.items,
      unique: state.seen.size,
      hasMore: state.hasMore,
      lastCursor: state.lastCursor,
      pageCursor: state.pageCursor,
      tail: state.timeline.slice(-120),
    });
  }

  // ── 通道 ①：hook fetch ──
  const origFetch = window.fetch;
  window.fetch = function (...args) {
    let u = '';
    try { u = typeof args[0] === 'string' ? args[0] : (args[0] && args[0].url) || ''; } catch (_) { }
    const p = origFetch.apply(this, args);
    if (u && ENDPOINT.test(u)) {
      p.then((res) => {
        try {
          const c = res.clone();
          c.text().then((t) => { try { handleJson(JSON.parse(t), u); } catch (_) { } }).catch(() => { });
        } catch (_) { }
      }).catch(() => { });
    }
    return p;
  };

  // ── 通道 ②：hook XHR（实测抖音走 XHR）──
  // 关键：必须在 open 时打标记，并在 send 后通过 readyState 监听。
  // 用 addEventListener('load') 有时会漏（页面可能已 removeEventListener 或复用实例），
  // 所以同时用 onreadystatechange 兜底。
  const origOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    let isFav = false;
    try { isFav = ENDPOINT.test(String(url)); } catch (_) { }
    this.__dyFav = isFav;
    this.__dyUrl = String(url);
    return origOpen.call(this, method, url, ...rest);
  };

  const origSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.send = function (...args) {
    if (this.__dyFav) {
      const self = this;
      const done = () => {
        if (self.__dyDone) return;
        if (self.readyState !== 4) return;
        self.__dyDone = true;
        try {
          const t = self.responseType === 'json' ? JSON.stringify(self.response) : self.responseText;
          handleJson(typeof t === 'string' ? JSON.parse(t) : self.response, self.__dyUrl);
        } catch (_) { }
      };
      this.addEventListener('readystatechange', done);
      this.addEventListener('load', done);
      this.addEventListener('loadend', done);
    }
    return origSend.apply(this, args);
  };

  // ── 通道 ③：从 DOM 卡片反推（兜底）──
  // 卡片本身不含时间，但 aweme_id 可提取，用于序号类操作
  function sampleFromDom() {
    const cards = [...document.querySelectorAll('li')]
      .filter((li) => li.querySelector('a[href*="/video/"]'));
    return cards.length;
  }

  // ── 对外查询 ──
  document.addEventListener('__dy_fav_query__', () => {
    emit('state', {
      pages: state.pages, items: state.items, unique: state.seen.size,
      hasMore: state.hasMore, lastCursor: state.lastCursor,
      timelineLen: state.timeline.length,
    });
  });

  window.__DY_FAV_MAIN__ = {
    timeline: () => state.timeline,
    stats: () => ({
      pages: state.pages, items: state.items, unique: state.seen.size,
      hasMore: state.hasMore, timelineLen: state.timeline.length,
      domCards: sampleFromDom(),
    }),
    cmd(action, payload) {
      return new Promise((resolve) => {
        const id = 'c' + Math.random().toString(36).slice(2) + Date.now().toString(36);
        const handler = (e) => {
          if (!e.detail || e.detail.id !== id) return;
          document.removeEventListener('__dy_fav_result__', handler);
          clearTimeout(timer);
          resolve(e.detail.result);
        };
        const timer = setTimeout(() => {
          document.removeEventListener('__dy_fav_result__', handler);
          resolve({ error: 'timeout', action });
        }, 600000);
        document.addEventListener('__dy_fav_result__', handler);
        document.dispatchEvent(new CustomEvent('__dy_fav_cmd__', { detail: { id, action, payload } }));
      });
    },
  };

  emit('ready', {});
})();
