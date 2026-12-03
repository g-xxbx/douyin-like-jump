/**
 * background.js — Service Worker
 * 职责：弹窗 ↔ 页面 content script 之间转发消息。
 *
 * 查找顺序：
 *   1) 当前活动标签页（最常见）
 *   2) 若活动页不是抖音，则找任意一个已打开的抖音标签页
 * 这样即使用户刚切换过标签页，也能正常工作。
 */

const DOUYIN_RE = /^https:\/\/www\.douyin\.com\//;

/** 找目标抖音标签页 */
async function getDouyinTab() {
  // 1) 优先活动标签页
  const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (active && active.url && DOUYIN_RE.test(active.url)) return { tab: active, usedActive: true };

  // 2) 退而求其次：任意已打开的抖音标签页
  const all = await chrome.tabs.query({ url: 'https://www.douyin.com/*' });
  if (all.length) {
    // 优先「喜欢」列表页
    const like = all.find((t) => /showTab=like/.test(t.url || ''));
    return { tab: like || all[0], usedActive: false };
  }

  if (!active) return { error: '没有活动标签页' };
  return { error: '未找到抖音页面，请先打开抖音「喜欢」列表' };
}

/** 向页面发命令 */
async function sendToTab(action, payload) {
  const { tab, error } = await getDouyinTab();
  if (error) return { ok: false, error };

  try {
    const res = await chrome.tabs.sendMessage(tab.id, { type: 'DY_CMD', action, payload });
    return res || { ok: false, error: '页面无响应' };
  } catch (e) {
    return { ok: false, error: '插件未注入该页面，请刷新抖音页面后重试' };
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.from !== 'popup') return;

  (async () => {
    try {
      sendResponse(await sendToTab(msg.action, msg.payload));
    } catch (e) {
      sendResponse({ ok: false, error: String((e && e.message) || e) });
    }
  })();

  return true; // 保持通道开放以异步响应
});
