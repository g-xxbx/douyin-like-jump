/**
 * popup.js — 弹窗界面逻辑
 * 所有实际动作都转发给页面 content script 执行。
 */
'use strict';

const $ = (id) => document.getElementById(id);
const els = {
  live: $('live'), err: $('err'), prog: $('prog'), log: $('log'),
  btnBottom: $('btnBottom'), btnIndex: $('btnIndex'), btnDate: $('btnDate'),
  btnStop: $('btnStop'), inpIndex: $('inpIndex'), inpDate: $('inpDate'),
  controls: $('controls'),
};

let running = false;
let pollTimer = null;

// ────────────────────────── 通信 ──────────────────────────
function send(action, payload) {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage({ from: 'popup', action, payload }, (res) => {
        if (chrome.runtime.lastError) {
          resolve({ ok: false, error: chrome.runtime.lastError.message });
        } else {
          resolve(res || { ok: false, error: '无响应' });
        }
      });
    } catch (e) {
      resolve({ ok: false, error: String(e && e.message || e) });
    }
  });
}

// ────────────────────────── UI ──────────────────────────
function log(msg) {
  const d = document.createElement('div');
  d.textContent = msg;
  els.log.appendChild(d);
  els.log.scrollTop = els.log.scrollHeight;
  while (els.log.children.length > 60) els.log.removeChild(els.log.firstChild);
}

function progress(t) { els.prog.textContent = t || ''; }

function showError(msg) {
  els.err.textContent = msg;
  els.err.classList.remove('hidden');
}
function hideError() { els.err.classList.add('hidden'); }

function setRunning(b) {
  running = b;
  [els.btnBottom, els.btnIndex, els.btnDate].forEach((x) => { x.disabled = b; });
  els.btnStop.disabled = !b;
}

function renderLive(live, cards, extra) {
  if (!live) { els.live.textContent = '暂无数据'; return; }
  const n = live.unique || live.items || 0;
  let html =
    `已观测 <b>${live.pages || 0}</b> 页 · <b>${n}</b> 条` +
    `<br>当前 DOM 卡片：<b>${cards ?? 0}</b> 条` +
    `<br>has_more：<b>${live.hasMore ? 'true' : 'false'}</b>`;
  if (extra) html += `<br>${extra}`;
  els.live.innerHTML = html;
}

// 运行中轮询状态，实时刷新进度
function startPolling() {
  stopPolling();
  pollTimer = setInterval(async () => {
    const st = await send('status');
    if (st && st.ok) {
      renderLive(st.live, st.cards);
      if (st.running !== undefined) {
        // 页面端任务真正结束后自动收尾
        if (!st.running && running) {
          setRunning(false);
          progress('已完成');
        }
      }
    }
  }, 1000);
}
function stopPolling() {
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
}

// ────────────────────────── 动作 ──────────────────────────
async function run(action, payload, label) {
  if (running) return;
  hideError();
  setRunning(true);
  progress(label + '…');
  log(label);

  const t0 = Date.now();
  const res = await send(action, payload);
  const dur = ((Date.now() - t0) / 1000).toFixed(1);

  setRunning(false);

  if (!res.ok) {
    progress('');
    const msg = res.error || res.message || '执行失败';
    if (res.reason === 'captcha') showError('页面上有人机验证，请先在抖音页面完成滑块验证');
    else if (res.reason === 'login') showError('登录已失效，请重新登录抖音');
    else if (res.reason === 'risk') showError('请求被抖音风控拦截，请等几分钟再试');
    else if (res.reason === 'empty') showError('「喜欢」列表还没加载出卡片，请先在页面上往下滚一点，再点按钮');
    else showError(msg);
    log('✗ ' + msg);
    return;
  }

  progress(`完成 · ${dur}s`);
  const c = res.cards ?? 0;
  log(`✓ 完成，共 ${c} 条，用时 ${dur}s`);
  if (res.live) renderLive(res.live, c);
  const st = await send('status');
  if (st && st.ok) renderLive(st.live, st.cards);

  // 日期跳转的额外反馈
  if (res.found === true && res.likeDate) {
    const off = res.offsetDays;
    const txt = res.exact
      ? `已定位到「点赞于 ${res.likeDate}」的视频（第 ${res.index + 1} 条）`
      : `该日期没有点赞记录，已定位到最近的一条：点赞于 ${res.likeDate}（偏差 ${Math.abs(off)} 天，第 ${res.index + 1} 条）`;
    progress(txt);
    log(txt);
  } else if (res.found === false) {
    progress('未找到匹配日期');
    log('✗ 已加载的所有视频中都没有该日期附近的内容');
    showError('已滚到底，但没有那个时间段的点赞记录，请换个日期试试');
  }
}

// ────────────────────────── 初始化 ──────────────────────────
async function init() {
  log('就绪');
  els.live.textContent = '正在读取页面状态…';

  const st = await send('status');

  // 连接失败才隐藏操作区；其余情况一律保留按钮，仅提示
  if (!st || !st.ok) {
    showError(st && st.error ? st.error : '无法连接页面，请刷新抖音页面后重试');
    els.live.textContent = '—';
    return;                              // 不隐藏 controls，用户仍可见按钮布局
  }

  hideError();
  renderLive(st.live, st.cards);

  if (st.block === 'captcha') {
    showError('页面上有人机验证，请先在抖音页面完成滑块验证，再回来操作');
  } else if (st.block === 'login') {
    showError('登录已失效，请重新登录抖音');
  } else if (st.block === 'risk') {
    showError('请求被抖音风控拦截，请等几分钟再试');
  } else if (st.onLikeTab === false) {
    showError('当前不是「喜欢」标签页，请先在页面上切换到「喜欢」。');
  } else if (!st.cards) {
    showError('「喜欢」列表还没加载出卡片，请先在页面上往下滚一点再操作');
  }

  if (st.running) {
    setRunning(true);
    progress('任务进行中…');
    startPolling();
  }
}

els.btnBottom.addEventListener('click', () => run('bottom', null, '跳到底部'));
els.btnIndex.addEventListener('click', () => {
  const n = parseInt(els.inpIndex.value, 10);
  if (!n || n < 1) { showError('请输入大于 0 的序号'); return; }
  run('index', n, `跳到第 ${n} 条`);
});
// ── 日期选择 ──
// 交互：点输入框任意位置 → 弹出日历 → 选好后点「跳转」
let dateArmed = false;

function setDateHint(text, ready) {
  const h = document.getElementById('dateHint');
  if (!h) return;
  h.textContent = text;
  h.classList.toggle('ready', !!ready);
}

function openDatePicker() {
  // 限制在最近 5 年内，避免选到不可能存在的日期
  const today = new Date();
  const past = new Date();
  past.setFullYear(today.getFullYear() - 5);
  els.inpDate.max = today.toISOString().slice(0, 10);
  els.inpDate.min = past.toISOString().slice(0, 10);

  if (typeof els.inpDate.showPicker === 'function') {
    try { els.inpDate.showPicker(); return; } catch (_) { }
  }
  els.inpDate.focus();
  els.inpDate.click();
}

// 1) 点击输入框任意位置都能唤起日历（扩大点击范围）
els.inpDate.addEventListener('click', openDatePicker);
els.inpDate.addEventListener('focus', () => {
  // 防止 focus 里重复弹出，仅在尚无值时唤起
  if (!els.inpDate.value) return;
});

// 2) 选定日期后更新提示
els.inpDate.addEventListener('change', () => {
  const v = els.inpDate.value;
  if (!v) { setDateHint('点输入框任意位置即可选择日期', false); return; }
  dateArmed = true;
  const d = new Date(v + 'T00:00:00');
  const days = Math.round((Date.now() - d.getTime()) / 86400000);
  const rel = days <= 0 ? '今天之后' : days + ' 天前';
  setDateHint(`已选 ${v}（${rel}），点「跳转」开始`, true);
});

// 3) 点「跳转」：没选日期就先弹日历，选了就执行
els.btnDate.addEventListener('click', () => {
  const v = els.inpDate.value;
  if (!v) {
    openDatePicker();
    setDateHint('请先选择要跳转到的日期', false);
    return;
  }
  run('date', v, `跳到 ${v}`);
});

// 轮询直到页面端任务真正结束（running === false），最多等 timeoutMs
async function waitUntilStopped(timeoutMs = 8000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const st = await send('status');
    if (st && st.ok && st.running === false) return true;
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

els.btnStop.addEventListener('click', async () => {
  log('正在停止…');
  els.btnStop.disabled = true;
  progress('正在停止…');

  // 1) 发停止指令
  await send('stop');

  // 2) 等页面真正停下来，不要立刻解锁 UI
  const stopped = await waitUntilStopped(8000);

  setRunning(false);
  els.btnStop.disabled = true;

  if (stopped) {
    progress('已停止');
    log('✓ 已停止');
  } else {
    progress('');
    log('⚠ 停止超时，请刷新页面');
    showError('停止未生效，建议刷新抖音页面');
  }

  const st = await send('status');
  if (st && st.ok) renderLive(st.live, st.cards);
});

init();
