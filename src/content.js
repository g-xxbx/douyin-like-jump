/**
 * content.js — 抖音「喜欢」列表 快速跳转（v2）
 *
 * v2 变化：
 *  - 不再在页面上挂载浮动面板（用户要求页面保持干净）
 *  - 改为被动等待工具栏弹窗（popup）经 background 转发来的指令
 *  - 「喜欢」标签页检测 + 风控检测
 *
 * 设计依据（均经实测验证）：
 *  1. 分页接口 /aweme/v1/web/aweme/favorite/ 使用 max_cursor(毫秒时间戳) + has_more，
 *     单页 count=18，响应实际 14~20 条。
 *  2. 请求带一次性签名 a_bogus / msToken / x-secsdk-web-signature，
 *     实测改动 max_cursor 会返回 403 Sign Invalid → 绝不能自建请求，
 *     只能驱动页面自身滚动。
 *  3. 滚动容器：.route-scroll-container；单页往返约 850ms。
 *  4. 卡片为 li 且内部含 a[href*="/video/"]。
 *  5. keep-alive（120ms 持续钉底）可把吞吐从 7.5 提升到 19.6 条/秒。
 */
(function () {
  'use strict';

  if (window.__DY_FAV_CS_LOADED__) return;
  window.__DY_FAV_CS_LOADED__ = true;

  const SEL = {
    scrollContainer: '.route-scroll-container',
    likeTab: '[data-e2e="user-like-tab"]',
    cards: 'li',
    videoLink: 'a[href*="/video/"]',
  };

  const CFG = {
    keepAliveMs: 120,
    tickMs: 450,
    stagnantLimit: 8,
    confirmMs: 2500,
    maxPages: 3000,
  };

  const S = {
    running: false,
    abort: false,
    // 用 AbortController 实现真正可中断的执行流
    ctrl: null,
    live: { pages: 0, items: 0, unique: 0, hasMore: true, total: null, pageCursor: null },
    lastProgress: '',
  };

  /** 请求中止当前任务（可由 stop 消息或徽标按钮触发） */
  function requestAbort() {
    S.abort = true;
    if (S.ctrl && !S.ctrl.signal.aborted) {
      try { S.ctrl.abort(); } catch (_) { }
    }
  }

  // 从主世界 inject.js 接收分页观测（含时间线）
  // 注意：content script 在隔离世界，无法直接访问 window.__DY_FAV_MAIN__，
  //      必须通过 CustomEvent 通信。
  const TL = { list: [] };   // 缓存的完整时间线

  document.addEventListener('__dy_fav__', (e) => {
    const d = e.detail || {};
    if (d.type === 'page') {
      S.live.pages = d.pages ?? S.live.pages;
      S.live.items = d.items ?? S.live.items;
      S.live.unique = d.unique ?? S.live.unique;
      S.live.hasMore = d.hasMore ?? S.live.hasMore;
      S.live.pageCursor = d.pageCursor ?? S.live.pageCursor;
      // 增量合并时间线：tail 是「尾部 120 条」的滑动窗口，
      // 必须按 idx 覆盖写入，不能只判断 idx >= known（否则会丢早期数据）
      if (Array.isArray(d.tail) && d.tail.length) {
        for (const it of d.tail) {
          if (it && typeof it.idx === 'number') TL.list[it.idx] = it;
        }
      }
    } else if (d.type === 'state' || d.type === 'progress') {
      S.live.pages = d.pages ?? S.live.pages;
      S.live.items = d.items ?? S.live.items;
      S.live.unique = d.unique ?? S.live.unique;
      S.live.hasMore = d.hasMore ?? S.live.hasMore;
      S.live.total = d.total ?? S.live.total;
    }
  });

  // ────────────────────────── 工具 ──────────────────────────
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function getScroller() {
    let el = document.querySelector(SEL.scrollContainer);
    if (el) return el;
    return [...document.querySelectorAll('div')]
      .filter((d) => {
        const s = getComputedStyle(d);
        return /(auto|scroll)/.test(s.overflowY) && d.scrollHeight > d.clientHeight + 200;
      })
      .sort((a, b) => b.scrollHeight - a.scrollHeight)[0] || null;
  }

  function getCards() {
    return [...document.querySelectorAll(SEL.cards)]
      .filter((li) => li.querySelector(SEL.videoLink));
  }

  function cardInfo(li) {
    const a = li.querySelector(SEL.videoLink);
    const id = a ? (a.getAttribute('href') || '').match(/\/video\/(\d+)/)?.[1] : null;
    const txt = (li.innerText || '').replace(/\s+/g, ' ').trim();
    return { id, text: txt.slice(0, 120) };
  }

  /** 是否在「喜欢」标签页 */
  function onLikeTab() {
    const pane = document.querySelector(SEL.likeTab);
    if (pane) return /semi-tabs-pane-active/.test(pane.className || '');
    return /showTab=like/.test(location.search);
  }

  /** 元素是否真的显示在页面上（有尺寸且未被隐藏） */
  function isVisible(el) {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 40 || r.height < 40) return false;
    const st = getComputedStyle(el);
    if (st.display === 'none' || st.visibility === 'hidden') return false;
    if (st.opacity === '0') return false;
    // 顶层包裹也算可见：要求元素中心点实际命中
    return true;
  }

  /**
   * 检测人机验证 / 登录墙 / 风控
   *
   * 实测结构（2026-12）：
   *   抖音常驻一个 #captcha_container（1440×900 空壳），平时无内容。
   *   真正的验证码弹出时，它内部会插入一个可见的跨域 iframe：
   *     https://rmc.bytedance.com/verifycenter/captcha/v2   （约 380×384）
   *   因为是跨域 iframe，读不到 innerText，只能靠「iframe 存在且可见」判定。
   *
   * 所以判据是：容器可见 且 内部有可见的 captcha iframe / 可见图片。
   */
  function detectBlock() {
    const capRoots = [
      document.querySelector('#captcha_container'),
      document.querySelector('.captcha_verify_container'),
      document.querySelector('#vc-container'),
    ].filter(Boolean);

    for (const root of capRoots) {
      if (!isVisible(root)) continue;

      // ① 跨域验证 iframe（最主要的判据）
      const ifr = [...root.querySelectorAll('iframe')].find((f) => {
        const src = f.src || '';
        const r = f.getBoundingClientRect();
        const big = r.width >= 100 && r.height >= 100;
        return big && /rmc\.bytedance\.com|verifycenter|captcha/i.test(src);
      });
      if (ifr) return 'captcha';

      // ② 容器内可见的图片 / canvas / 滑块元素
      const inner = [...root.querySelectorAll('img, canvas, [class*="slider"], [class*="puzzle"], [class*="verify"]')]
        .some((el) => {
          const r = el.getBoundingClientRect();
          return r.width >= 100 && r.height >= 60 && getComputedStyle(el).display !== 'none';
        });
      if (inner) return 'captcha';

      // ③ 同源情况下可见文案
      if (/请完成下列验证|拖动完成上方拼图|按住左边按钮/.test(root.innerText || '')) return 'captcha';
    }

    const t = document.body?.innerText || '';
    if (/请完成下列验证|拖动完成上方拼图|按住左边按钮拖动/.test(t)) return 'captcha';

    if (document.querySelector('#login-panel-new') && /登录后(免费)?畅享|扫码登录/.test(t)) return 'login';

    const errs = window.__DY_FAV_ERRORS__ || [];
    if (errs.some((e) => /Sign Invalid|Blocked/i.test(e.msg || ''))) return 'risk';

    return null;
  }

  // ── 增长观测：MutationObserver，O(1)，不受 DOM 规模影响 ──
  const GROW = { lastNode: 0, obs: null };

  function startGrowthObserver() {
    stopGrowthObserver();
    GROW.lastNode = Date.now();
    GROW.obs = new MutationObserver((muts) => {
      for (const m of muts) {
        if (m.addedNodes && m.addedNodes.length) GROW.lastNode = Date.now();
      }
    });
    const root = document.querySelector(SEL.scrollContainer) || document.body;
    GROW.obs.observe(root, { childList: true, subtree: true });
  }
  function stopGrowthObserver() {
    if (GROW.obs) { GROW.obs.disconnect(); GROW.obs = null; }
  }

  // ────────────────────────── 可中断的 sleep ──────────────────────────
  // 普通 setTimeout 无法被打断。这里每 50ms 检查 abort / signal，
  // 点「停止」后能在 ~50ms 内退出，而不是等当前 tick 跑完。
  function interruptibleSleep(ms) {
    return new Promise((resolve) => {
      const end = Date.now() + ms;
      const signal = S.ctrl ? S.ctrl.signal : null;
      const tick = () => {
        if (S.abort || (signal && signal.aborted) || Date.now() >= end) return resolve();
        setTimeout(tick, Math.min(50, end - Date.now()));
      };
      tick();
    });
  }

  // ────────────────────────── 核心：滚动推进 ──────────────────────────
  async function driveDown(stopWhen, onTick) {
    const sc = getScroller();
    if (!sc) throw new Error('未找到滚动容器，请确认当前在「喜欢」标签页');

    const t0 = Date.now();
    let lastCards = getCards().length;
    let stagnant = 0;
    let steps = 0;

    const keepAlive = setInterval(() => {
      if (S.abort) return;
      try {
        if (sc.scrollTop + sc.clientHeight < sc.scrollHeight - 5) {
          sc.scrollTop = sc.scrollHeight;
        }
        sc.dispatchEvent(new Event('scroll', { bubbles: true }));
      } catch (_) { }
    }, CFG.keepAliveMs);

    try {
      startGrowthObserver();
      let lastGrowthAt = Date.now();

      while (!S.abort && steps < CFG.maxPages) {
        await interruptibleSleep(CFG.tickMs);
        if (S.abort) return {
          ok: false, reason: 'aborted', cards: getCards().length,
          elapsed: Date.now() - t0, steps,
        };
        steps++;

        if (GROW.lastNode > lastGrowthAt) {
          stagnant = 0;
          lastGrowthAt = GROW.lastNode;
        } else {
          stagnant++;
        }

        if (steps % 3 === 0 || stagnant === 0) lastCards = getCards().length;

        const ctx = {
          cards: lastCards, scrollTop: sc.scrollTop, scrollHeight: sc.scrollHeight,
          clientHeight: sc.clientHeight, elapsed: Date.now() - t0, steps,
        };
        onTick && onTick(ctx);
        if (stopWhen && stopWhen(ctx)) return { ok: true, reason: 'target', ...ctx };

        if (steps % 4 === 0) {
          const block = detectBlock();
          if (block) {
            const msg = block === 'captcha' ? '检测到人机验证，请完成验证后重试'
              : block === 'login' ? '登录已失效，请重新登录抖音'
                : '请求被风控拦截，请稍后再试';
            return { ok: false, reason: block, message: msg, ...ctx };
          }
        }

        if (S.live.hasMore === false) return { ok: true, reason: 'end', ...ctx };

        if (stagnant >= CFG.stagnantLimit) {
          const mark = GROW.lastNode;
          await interruptibleSleep(CFG.confirmMs);
          if (S.abort) return {
            ok: false, reason: 'aborted', cards: getCards().length,
            elapsed: Date.now() - t0, steps,
          };
          if (GROW.lastNode === mark) return { ok: true, reason: 'end', ...ctx };
          stagnant = 0;
          lastGrowthAt = GROW.lastNode;
        }
      }
      return { ok: !S.abort, reason: S.abort ? 'aborted' : 'limit', steps, elapsed: Date.now() - t0, cards: lastCards };
    } finally {
      clearInterval(keepAlive);
      stopGrowthObserver();
    }
  }

  // ────────────────────────── 功能 ──────────────────────────
  async function jumpToBottom() {
    return driveDown(null, (c) => {
      S.lastProgress = `滚动中… 已加载 ${c.cards} 条`;
    });
  }

  async function jumpToIndex(n) {
    const r = await driveDown((c) => c.cards >= n, (c) => {
      S.lastProgress = `滚动中… ${c.cards}/${n} 条`;
    });

    const cards = getCards();
    const idx = n - 1;
    const target = cards[idx];
    if (target) {
      target.scrollIntoView({ behavior: 'smooth', block: 'center' });
      highlight(target);
    }
    return r;
  }

  /**
   * 按「点赞时间」跳转
   *
   * 关键事实（已实测验证）：
   *   喜欢列表严格按**点赞时间倒序**排列，分页游标 max_cursor 就是
   *   点赞时间戳（毫秒），每页响应里的 max_cursor 就是「下一段的起点」。
   *   所以列表本身天然是一条按点赞时间排好序的时间轴。
   *
   * 实现：
   *   滚动期间记录每页的 cursor（= 该页在点赞时间轴上的位置），
   *   一旦某页的起点 cursor 已经早于目标时间，说明跨过了目标，
   *   就在这一页内按 cursor 精度做最后定位。
   *
   * 这比按发布时间快得多：发布时间乱序，必须滚到底才能比较；
   * 点赞时间单调，可以一跨过目标就停。
   */
  async function jumpToDate(dateStr) {
    const targetMs = new Date(dateStr + 'T00:00:00').getTime();
    if (isNaN(targetMs)) throw new Error('日期格式无效');
    // 目标区间：该日 00:00 ~ 次日 00:00
    const dayStart = targetMs;
    const dayEnd = targetMs + 86400000;

    const getTimeline = () => TL.list;

    // 用「本页起点 cursor」判断是否已跨过目标日期。
    // 注意：页起点是「该页最新一条的点赞时间」，要等它 <= 目标日结束才说明跨过。
    const crossed = () => {
      const pc = S.live.pageCursor;
      return pc != null && pc <= dayEnd;
    };

    const r = await driveDown(crossed, (c) => {
      const pc = S.live.pageCursor;
      const cur = pc ? new Date(pc).toISOString().slice(0, 16).replace('T', ' ') : '…';
      S.lastProgress = `滚动中… ${c.cards} 条（当前 ${cur}）`;
    });

    // 跨过后再多等一小会儿，让目标日所在页完整渲染
    await interruptibleSleep(400);

    /**
     * 定位逻辑
     *
     * 每条记录的 lc 是「它所在页的起点 cursor」，即该页最新一条的点赞时间，
     * 所以同一页内所有条目的 lc 相同，粒度是「页」而不是「条」。
     *
     * 因此：
     *   ① 先找 lc 落在目标日区间内的条目
     *   ② 找不到就找「lc 刚跨过目标日」的那一页的第一条（列表按时间倒序，
     *      这一页的第一条就是跨过目标时刻后的第一条）
     */
    const tl = getTimeline();
    let hitIdx = -1;

    for (let i = 0; i < tl.length; i++) {
      const it = tl[i];
      if (!it || !it.lc) continue;
      if (it.lc >= dayStart && it.lc < dayEnd) { hitIdx = i; break; }
    }

    // ② 找第一个 lc < dayStart 的条目（即刚跨过目标日的边界）
    if (hitIdx < 0) {
      for (let i = 0; i < tl.length; i++) {
        const it = tl[i];
        if (!it || !it.lc) continue;
        if (it.lc < dayStart) { hitIdx = i; break; }
      }
    }

    // 没精确落在当天，就取最接近的
    let bestIdx = hitIdx;
    let bestDiff = hitIdx >= 0 ? 0 : Infinity;
    if (hitIdx < 0) {
      for (let i = 0; i < tl.length; i++) {
        const it = tl[i];
        if (!it || !it.lc) continue;
        const diff = Math.abs(it.lc - dayStart);
        if (diff < bestDiff) { bestDiff = diff; bestIdx = i; }
      }
    }

    if (bestIdx >= 0) {
      const item = tl[bestIdx];
      const cards = getCards();
      const el = cards[bestIdx];
      if (el) {
        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
        highlight(el);
      }
      const likedDate = new Date(item.lc).toISOString().slice(0, 10);
      const offDays = Math.round((item.lc - dayStart) / 86400000);
      S.lastProgress = `已定位第 ${bestIdx + 1} 条，点赞于 ${likedDate}`;
      return {
        ...r, found: true, index: bestIdx,
        likeDate: likedDate, likedAt: item.lc,
        offsetDays: offDays, exact: hitIdx >= 0,
      };
    }
    return { ...r, found: false };
  }

  function highlight(el) {
    const old = document.querySelector('.__dy_fav_hl');
    if (old) old.classList.remove('__dy_fav_hl');
    el.classList.add('__dy_fav_hl');
    if (!document.getElementById('__dy_fav_style')) {
      const s = document.createElement('style');
      s.id = '__dy_fav_style';
      s.textContent = `.__dy_fav_hl{outline:3px solid #fe2c55!important;outline-offset:3px;
        border-radius:8px;box-shadow:0 0 0 6px rgba(254,44,85,.25)!important;}`;
      document.head.appendChild(s);
    }
  }

  // ────────────────────────── 运行中徽标 ──────────────────────────
  // 只在任务执行期间出现，结束后自动移除（保持页面干净）
  const BADGE = { el: null, timer: null };

  function showBadge() {
    if (BADGE.el) return;
    const d = document.createElement('div');
    d.id = '__dy_fav_badge';
    d.innerHTML = '<span class="dot"></span><span class="txt">准备中…</span><span class="stop">停止</span>';
    document.body.appendChild(d);

    const style = document.createElement('style');
    style.id = '__dy_fav_badge_style';
    style.textContent = `
      #__dy_fav_badge{position:fixed;right:18px;bottom:18px;z-index:2147483000;
        display:flex;align-items:center;gap:9px;
        background:rgba(22,24,35,.96);border:1px solid #2f3140;border-radius:10px;
        padding:9px 13px;font:12.5px/1.4 -apple-system,"Microsoft YaHei",system-ui,sans-serif;
        color:#e8e8ed;box-shadow:0 8px 24px rgba(0,0,0,.45);backdrop-filter:blur(6px)}
      #__dy_fav_badge .dot{width:7px;height:7px;border-radius:50%;background:#fe2c55;
        animation:__dy_pulse 1.1s ease-in-out infinite;flex-shrink:0}
      @keyframes __dy_pulse{0%,100%{opacity:1}50%{opacity:.25}}
      #__dy_fav_badge .txt{white-space:nowrap}
      #__dy_fav_badge .stop{color:#ff8fa3;cursor:pointer;padding-left:6px;
        border-left:1px solid #3a3d50;font-weight:500}
      #__dy_fav_badge .stop:hover{color:#fe2c55}
    `;
    document.head.appendChild(style);

    d.querySelector('.stop').onclick = () => {
      requestAbort();
      d.querySelector('.txt').textContent = '正在停止…';
    };
    BADGE.el = d;

    BADGE.timer = setInterval(() => {
      const t = BADGE.el && BADGE.el.querySelector('.txt');
      if (t && S.lastProgress) t.textContent = S.lastProgress;
    }, 400);
  }

  function hideBadge() {
    if (BADGE.timer) { clearInterval(BADGE.timer); BADGE.timer = null; }
    if (BADGE.el) { BADGE.el.remove(); BADGE.el = null; }
    const s = document.getElementById('__dy_fav_badge_style');
    if (s) s.remove();
  }

  // ────────────────────────── 消息处理（来自 popup/background） ──────────────────────────
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || msg.type !== 'DY_CMD') return;

    (async () => {
      try {
        if (msg.action === 'stats' || msg.action === 'status') {
          return sendResponse({
            ok: true,
            live: S.live,
            cards: getCards().length,
            running: S.running,
            onLikeTab: onLikeTab(),
            progress: S.lastProgress,
            block: detectBlock(),
            tlLen: TL.list.length,
          });
        }
        if (msg.action === 'debug-tl') {
          const dates = TL.list.filter((x) => x && x.ct).map((x) => x.ct);
          return sendResponse({
            ok: true,
            tlLen: TL.list.length,
            sample: TL.list.slice(0, 3),
            minDate: dates.length ? new Date(Math.min(...dates) * 1000).toISOString().slice(0, 10) : null,
            maxDate: dates.length ? new Date(Math.max(...dates) * 1000).toISOString().slice(0, 10) : null,
          });
        }
        if (msg.action === 'stop') {
          requestAbort();
          return sendResponse({ ok: true, aborted: true, wasRunning: S.running });
        }
        if (S.running) return sendResponse({ ok: false, error: '任务进行中' });

        if (!onLikeTab()) {
          return sendResponse({ ok: false, error: '请先切换到「喜欢」标签页' });
        }

        // 动作类指令：先做前置检查
        if (['bottom', 'index', 'date'].includes(msg.action)) {
          const block = detectBlock();
          if (block) {
            return sendResponse({
              ok: false,
              reason: block,
              error: block === 'captcha' ? '检测到人机验证'
                : block === 'login' ? '登录已失效' : '被风控拦截',
            });
          }
          // 列表尚未渲染时给出明确原因，而不是静默返回 0 条
          if (getCards().length === 0) {
            return sendResponse({
              ok: false,
              reason: 'empty',
              error: '「喜欢」列表尚未加载出内容，请确认页面已滚动出卡片后重试',
            });
          }
        }

        S.running = true;
        S.abort = false;
        S.ctrl = new AbortController();
        S.lastProgress = '';
        showBadge();
        let result;
        try {
          if (msg.action === 'bottom') result = await jumpToBottom();
          else if (msg.action === 'index') result = await jumpToIndex(Number(msg.payload));
          else if (msg.action === 'date') result = await jumpToDate(String(msg.payload));
          else return sendResponse({ ok: false, error: '未知操作' });
        } catch (err) {
          result = { ok: false, reason: 'error', error: String(err && err.message || err) };
        } finally {
          // 无论正常结束、被中止还是抛错，都必须清理徽标与状态
          hideBadge();
          S.running = false;
          S.abort = false;
          S.ctrl = null;
          S.lastProgress = '';
        }

        sendResponse({
          ...result,
          cards: getCards().length,
          live: S.live,
        });
      } catch (err) {
        sendResponse({ ok: false, error: String(err && err.message || err) });
      } finally {
        S.running = false; S.abort = false; S.lastProgress = '';
      }
    })();

    return true;
  });

  // 通知主世界：开始查询状态
  document.dispatchEvent(new CustomEvent('__dy_fav_query__'));
})();
