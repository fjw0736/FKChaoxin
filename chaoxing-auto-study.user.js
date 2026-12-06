// ==UserScript==
// @name         超星学习通 · 视频秒过 / 自动下一节 / 阅读滚底 / 课外链接
// @namespace    https://mooc1.chaoxing.com/
// @version      1.0.5
// @description  识别超星学习页视频并跳到结束前 1 秒，播完后自动切下一个任务点/下一节；阅读课文自动滚到底；自动点击课外链接。
// @author       ChatGPT
// @match        *://*.chaoxing.com/*
// @match        *://chaoxing.com/*
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        unsafeWindow
// @run-at       document-idle
// ==/UserScript==

/*
 * 说明：
 * 1. 脚本会同时运行在顶层学习页和同源/跨域的视频、文档 iframe 中。
 *    顶层负责切标签、切章节；iframe 负责播放自己里面的视频。
 * 2. 默认行为：
 *    - 视频跳到 duration - 1 秒，然后 1 倍速等它自然播完；
 *    - 当前标签没有未播完的视频后，等待几秒，点“下一节/下一张卡片”；
 *    - 阅读类标签自动滚到最底部，遇到“下一页”会连续点击；
 *    - #hyperlink / 带“课外、拓展、链接”等文字的链接自动点一次；
 *    - 测验/作业页默认只跳过、不答题；可在面板里改成“测验页暂停”。
 * 3. 平台可能会把“拖动进度条”记为异常，甚至不计进度。
 *    如果发现任务点没有完成，请关闭面板里的“视频跳结尾”，让它正常播放。
 */

(function () {
  'use strict';

  /* ============================== 基础配置 ============================== */

  const CFG_KEY = 'cx_auto_study_cfg_v1';

  const CONFIG = {
    seekToEnd: true,       // 视频跳到结束前 1 秒
    leadSeconds: 1,        // 提前量（秒）
    mute: true,            // 静音，避免自动播放被浏览器拦截
    autoNext: true,        // 自动切下一张卡片 / 下一节
    autoRead: true,        // 阅读课文自动滚到底 / 翻页
    autoLink: true,        // 自动点击课外链接
    pauseOnQuiz: false,    // true = 遇到未完成测验就暂停；false = 先跳过，最后一页再统一卡任务点
    humanize: true,        // 随机化节奏（间隔/步长/点击延时）
    requireForeground: true, // 页面切到后台时暂停播放和自动操作
    lowRisk: false,        // 低风险模式：不跳视频结尾，正常播放
    advanceDelay: 3500,    // 视频结束后等多久再切
    readDelay: 6500,       // 阅读滚到底后等多久再切
    linkDelay: 3000,       // 点完链接后等多久再切
    probeDelay: 10000,     // 空白标签最多等多久，给懒加载留时间
    quizDelay: 8000,       // 跳过测验前等多久
    maxReadPages: 80,      // 阅读“下一页”最多点多少次
    pdfStepPx: 1500,       // PDF 每步滚动像素（1500px / 0.4s ≈ 3750px/s）
    pdfStepMs: 400,        // PDF 每步间隔
    pdfTaskWaitMs: 25000   // PDF 任务点一直未完成时，最多再等多久
  };

  const SEL = {
    tabs: '#prev_tab .prev_ul li, .prev_ul li',
    nextCard: '#prevNextFocusNext',
    nextSection: '.nextChapter, .prev_next.next, #right1',
    chapterRows: '#coursetree .posCatalog_select, [onclick*="getTeacherAjax"]',
    chapterName: '.posCatalog_name',
    hyperlink: '#hyperlink',
    reading: '#img.imglook, .imglook, #reader, .readerPager, #panView, ' +
      'iframe[name="bookifame"], iframe.insertdoc-online-pdf, iframe.insertdoc-online-ppt, ' +
      '.doc-wrapper, .doc-player-component, .file-doc',
    quiz: '.TiMu, .questionLi, .Zy_TItle, .Py_Tk'
  };

  const READ_TAB_RE = /阅读|课文|文档|PPT|图书|资料|教材|讲义/i;
  const QUIZ_TAB_RE = /测验|作业|考试|讨论|问卷|测试/i;
  const NEXT_LINK_RE = /课外|拓展|参考|链接|原文|点击查看|前往|外部/i;

  // 所有跨 frame 消息统一加前缀，避免和超星自己的 postMessage 协议冲突
  const MSG = {
    MEDIA_FOUND: 'cx-auto:media-found',
    MEDIA_STATE: 'cx-auto:media-state',
    MEDIA_ENDED: 'cx-auto:media-ended',
    GESTURE: 'cx-auto:gesture-needed',
    STOPPED: 'cx-auto:stopped',
    PAUSE: 'cx-auto:pause',
    RESUME: 'cx-auto:resume',
    RETRY_PLAY: 'cx-auto:retry-play',
    READING_BUSY: 'cx-auto:reading-busy',
    READING_DONE: 'cx-auto:reading-done',
    NUDGE_PDF: 'cx-auto:nudge-pdf',
    FRAME_READY: 'cx-auto:frame-ready'
  };

  /* ============================== 小工具 ============================== */

  const pageWin = (typeof unsafeWindow !== 'undefined' && unsafeWindow) ? unsafeWindow : window;

  function log() {
    try {
      const args = Array.prototype.slice.call(arguments);
      console.log.apply(console, ['%c[CX-AUTO]', 'color:#38bdf8;font-weight:bold'].concat(args));
    } catch (e) { /* ignore */ }
  }

  function sleep(ms) {
    return new Promise(function (resolve) { setTimeout(resolve, ms); });
  }

  // 随机化节奏，避免所有间隔都一模一样
  function jitter(ms, ratio) {
    const n = Number(ms) || 0;
    if (!CONFIG.humanize) return Math.max(0, n);
    const r = (typeof ratio === 'number') ? ratio : 0.25;
    const factor = 1 + (Math.random() * 2 - 1) * r;
    return Math.max(40, Math.round(n * factor));
  }

  function getParam(name) {
    try { return new URL(location.href).searchParams.get(name) || ''; } catch (e) { return ''; }
  }

  function normText(t) {
    return String(t || '').replace(/\s+/g, '').replace(/\d+/g, '#').slice(0, 40);
  }

  function isTopFrame() {
    try { return window.top === window.self; } catch (e) { return false; }
  }

  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    try {
      const r = el.getBoundingClientRect();
      if (r.width < 2 && r.height < 2) return false;
      const win = el.ownerDocument.defaultView || window;
      const s = win.getComputedStyle(el);
      if (s.display === 'none' || s.visibility === 'hidden') return false;
      if (parseFloat(s.opacity) === 0) return false;
      return true;
    } catch (e) {
      return false;
    }
  }

  function frameChainVisible(win) {
    let w = win;
    for (let i = 0; i < 12 && w && w !== window.top; i++) {
      let fe;
      try { fe = w.frameElement; } catch (e) { return false; }
      if (!fe) return false;
      if (!isVisible(fe)) return false;
      try { w = w.parent; } catch (e) { return false; }
    }
    return true;
  }

  function isDocVisible(doc) {
    if (!doc) return false;
    try { return frameChainVisible(doc.defaultView); } catch (e) { return false; }
  }

  // 递归收集当前窗口下所有同源 document（跨域会抛异常，直接跳过）
  function allDocs() {
    const out = [];
    const seen = new Set();
    (function walk(win) {
      let doc;
      try { doc = win.document; } catch (e) { return; }
      if (!doc || seen.has(doc)) return;
      seen.add(doc);
      out.push(doc);
      let frames;
      try { frames = doc.querySelectorAll('iframe, frame'); } catch (e) { return; }
      for (let i = 0; i < frames.length; i++) {
        let cw;
        try { cw = frames[i].contentWindow; } catch (e) { continue; }
        if (cw) walk(cw);
      }
    })(window);
    return out;
  }

  function topDoc() {
    try { return window.top.document; } catch (e) { return document; }
  }

  function postToTop(type, data) {
    try {
      // 顶层自己能看到所有同源视频，不需要给自己发消息
      if (isTopFrame()) return;
      window.top.postMessage(Object.assign({ __cxAuto: true, type: type }, data || {}), '*');
    } catch (e) { /* ignore */ }
  }

  function broadcastToFrames(type) {
    let frames = [];
    try { frames = window.frames; } catch (e) { return; }
    for (let i = 0; i < frames.length; i++) {
      try { frames[i].postMessage({ __cxAuto: true, type: type }, '*'); } catch (e) { /* ignore */ }
    }
  }

  function readStore(key, def) {
    try {
      if (typeof GM_getValue === 'function') {
        const v = GM_getValue(key, null);
        return v === null || v === undefined ? def : v;
      }
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : def;
    } catch (e) { return def; }
  }

  function writeStore(key, value) {
    try {
      if (typeof GM_setValue === 'function') {
        GM_setValue(key, value);
        return;
      }
      localStorage.setItem(key, JSON.stringify(value));
    } catch (e) { /* ignore */ }
  }

  function loadConfig() {
    const saved = readStore(CFG_KEY, null);
    if (saved && typeof saved === 'object') {
      Object.keys(CONFIG).forEach(function (k) {
        if (saved[k] !== undefined) CONFIG[k] = saved[k];
      });
    }
    if (!(CONFIG.leadSeconds >= 0.2)) CONFIG.leadSeconds = 1;
  }

  function saveConfig() {
    writeStore(CFG_KEY, JSON.parse(JSON.stringify(CONFIG)));
  }

  /* ============================== 全局状态 ============================== */

  let running = true;
  let pausedByMessage = false;
  let advancing = false;
  let pageEnteredAt = Date.now();
  let idleAt = 0;
  let lastSignature = '';
  let lastChapterId = '';
  let lastTabText = '';
  let lastAdvanceAt = 0;
  let lastStatsAt = 0;
  let quizWarnedFor = '';
  let gestureTipShown = false;

  // 跨域 iframe 通过 postMessage 报告的视频
  const remoteMedia = new Map();
  // 跨域 pan-yz PDF 阅读器的慢翻状态
  let remoteReadingBusyAt = 0;
  let remoteReadingDoneAt = 0;
  let pdfTaskUnfinishedSince = 0;
  let pdfDomWaitSince = 0;
  let lastPdfNudgeAt = 0;
  let lastMediaDoneAt = 0;
  let mediaTaskWaitSince = 0;
  let pageTaskWaitSince = 0;
  let foregroundPaused = false;

  // 防止同一篇文档被反复滚动的节流
  const readDocState = new WeakMap();
  const bestScrollCache = new WeakMap();

  // 当前页面点过的链接（属性 + href 双保险）
  const clickedHrefs = new Set();
  let lastLinkClickAt = 0;

  /* ============================== 视频处理 ============================== */

  function collectMediaInDoc(doc) {
    if (!doc) return [];
    const out = [];
    const seen = new Set();

    function push(v) {
      if (!v || seen.has(v)) return;
      const tag = String(v.tagName || '').toUpperCase();
      if (tag !== 'VIDEO' && tag !== 'AUDIO') return;
      seen.add(v);
      out.push(v);
    }

    try {
      const list = doc.querySelectorAll('video, audio');
      for (let i = 0; i < list.length; i++) push(list[i]);
    } catch (e) { /* ignore */ }

    // 新版播放器偶尔把 video 藏进 Shadow DOM
    if (!out.length) {
      try {
        const all = doc.querySelectorAll('*');
        for (let i = 0; i < all.length && i < 1200; i++) {
          const sr = all[i].shadowRoot;
          if (!sr) continue;
          const vs = sr.querySelectorAll('video, audio');
          for (let j = 0; j < vs.length; j++) push(vs[j]);
        }
      } catch (e) { /* ignore */ }
    }

    return out.filter(function (v) {
      // 音频播放器往往没有尺寸，直接保留
      if (String(v.tagName).toUpperCase() === 'AUDIO') return true;
      try {
        const r = v.getBoundingClientRect();
        if (r.width < 20 || r.height < 20) return false;
      } catch (e) { return false; }
      return true;
    });
  }

  function collectAllMedia() {
    const out = [];
    const seen = new Set();
    const docs = allDocs();
    for (let i = 0; i < docs.length; i++) {
      let visibleFrame = false;
      try { visibleFrame = frameChainVisible(docs[i].defaultView); } catch (e) { visibleFrame = false; }
      if (!visibleFrame) continue;
      const list = collectMediaInDoc(docs[i]);
      for (let j = 0; j < list.length; j++) {
        if (seen.has(list[j])) continue;
        seen.add(list[j]);
        out.push(list[j]);
      }
    }
    return out;
  }

  function mediaDuration(v) {
    try {
      const d = Number(v.duration);
      return (isFinite(d) && d > 0) ? d : 0;
    } catch (e) { return 0; }
  }

  function isMediaDone(v) {
    const st = v.__cxState;
    if (st && st.failed) return true;
    try {
      if (v.ended) return true;
      const d = mediaDuration(v);
      if (!d) return false;
      return v.currentTime >= d - 0.35;
    } catch (e) { return false; }
  }

  function isMediaPlaying(v) {
    try {
      if (v.ended) return false;
      // 已经到结尾附近但 ended 还没触发（缓冲/播放器延迟）也算播完，避免死等
      if (isMediaDone(v)) return false;
      return !v.paused;
    } catch (e) { return false; }
  }

  function safePlay(v) {
    if (!v || !running) return;
    try {
      if (v.ended) return;
      v.muted = !!CONFIG.mute;
      const p = v.play();
      if (p && typeof p.catch === 'function') {
        p.catch(function () {
          // 自动播放被拦截，降级为静音再试一次
          try {
            v.muted = true;
            const p2 = v.play();
            if (p2 && typeof p2.catch === 'function') {
              p2.catch(function () {
                if (isTopFrame()) showGestureTip();
                else postToTop(MSG.GESTURE, { href: location.href });
              });
            }
          } catch (e) { /* ignore */ }
        });
      }
    } catch (e) { /* ignore */ }
  }

  function maybeSeekToEnd(v) {
    const st = v.__cxState;
    if (!st || st.ended || st.failed) return;
    if (!CONFIG.seekToEnd || CONFIG.lowRisk) return;

    const d = mediaDuration(v);
    if (!d || d < 5) return;

    let t = 0;
    try { t = v.currentTime || 0; } catch (e) { return; }

    // 已经在结尾附近，等它自己结束
    if (t >= d - 1.6) {
      st.seeked = true;
      safePlay(v);
      return;
    }

    if (st.attempts >= 5) return;
    if (Date.now() - st.lastSeekAt < 1200) return;

    const target = Math.max(0, d - Math.max(0.2, Number(CONFIG.leadSeconds) || 1));
    st.lastSeekAt = Date.now();
    st.attempts++;
    st.seeked = true;
    st.target = target;

    try {
      v.currentTime = target;
      log('跳转到结束前 ' + Math.max(0.2, Number(CONFIG.leadSeconds) || 1).toFixed(1) + ' 秒（第 ' + st.attempts + ' 次）');
    } catch (e) {
      log('设置 currentTime 失败：' + (e && e.message ? e.message : e));
      return;
    }

    setTimeout(function () {
      if (st.ended || !running) return;
      let cur = 0;
      try { cur = v.currentTime || 0; } catch (e) { return; }
      // 有些播放器会把进度拉回去，重试；多次失败就正常播放
      if (cur < target - 3 && st.attempts < 5) {
        maybeSeekToEnd(v);
      } else {
        safePlay(v);
      }
    }, 1200);
  }

  function mediaSrc(v) {
    try { return String(v.currentSrc || v.getAttribute('src') || ''); } catch (e) { return ''; }
  }

  function resetMedia(v) {
    const st = v.__cxState;
    if (st) {
      if (st.timer) {
        try { clearInterval(st.timer); } catch (e) { /* ignore */ }
      }
      try {
        if (st.onEnded) v.removeEventListener('ended', st.onEnded);
        if (st.onReady) {
          v.removeEventListener('loadedmetadata', st.onReady);
          v.removeEventListener('durationchange', st.onReady);
          v.removeEventListener('canplay', st.onReady);
        }
        if (st.onPlaying) v.removeEventListener('playing', st.onPlaying);
        if (st.onPause) v.removeEventListener('pause', st.onPause);
      } catch (e) { /* ignore */ }
    }
    try { delete v.__cxState; } catch (e) { /* ignore */ }
    try {
      v.removeAttribute('data-cx-media');
      v.removeAttribute('data-cx-ended');
    } catch (e) { /* ignore */ }
  }

  function ensureMedia(v) {
    if (!v) return;

    const src = mediaSrc(v);

    // 跨 world / 跨 iframe 的重复初始化保护
    if (v.getAttribute && v.getAttribute('data-cx-media') === '1') {
      const old = v.__cxState;
      let changed = false;
      if (old) {
        if (!old.src && src) {
          old.src = src;
        } else if (old.src && src && old.src !== src) {
          changed = true;
        } else if (old.ended && !v.ended && (function () { try { return v.currentTime || 0; } catch (e) { return 0; } })() < 2) {
          // 播放器复用同一个 <video> 元素播下一个视频
          changed = true;
        } else if (old.failed && mediaDuration(v) > 0) {
          // 之前加载超时，现在视频又加载出来了，重新接管
          changed = true;
        }
      }
      if (!changed) {
        if (!isMediaDone(v) && !isMediaPlaying(v) && v.readyState >= 1) safePlay(v);
        return;
      }
      resetMedia(v);
    }
    if (v.getAttribute) v.setAttribute('data-cx-media', '1');

    const st = {
      id: 'cxm_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7),
      armedAt: Date.now(),
      attempts: 0,
      lastSeekAt: 0,
      seeked: false,
      ended: false,
      failed: false,
      target: 0,
      src: src,
      timer: null
    };
    v.__cxState = st;

    try { v.muted = !!CONFIG.mute; } catch (e) { /* ignore */ }
    try { v.playsInline = true; } catch (e) { /* ignore */ }

    function onEnded() {
      if (st.ended) return;
      st.ended = true;
      try { v.setAttribute('data-cx-ended', '1'); } catch (e) { /* ignore */ }
      log('视频播放完毕：' + (v.currentSrc || v.src || '').slice(0, 80));
      postToTop(MSG.MEDIA_ENDED, { id: st.id, duration: mediaDuration(v), href: location.href });
    }

    function onReady() {
      if (!running) return;
      safePlay(v);
      setTimeout(function () { maybeSeekToEnd(v); }, 250);
    }

    function onPlaying() {
      setTimeout(function () { maybeSeekToEnd(v); }, 400);
    }
    function onPause() {
      if (st.ended || !running) return;
      setTimeout(function () { if (!isMediaDone(v)) safePlay(v); }, jitter(500, 0.4));
    }

    st.onEnded = onEnded;
    st.onReady = onReady;
    st.onPlaying = onPlaying;
    st.onPause = onPause;

    v.addEventListener('ended', onEnded);
    v.addEventListener('loadedmetadata', onReady);
    v.addEventListener('durationchange', onReady);
    v.addEventListener('canplay', onReady);
    v.addEventListener('playing', onPlaying);
    v.addEventListener('pause', onPause);

    // 首次通知顶层：这个标签里有视频
    postToTop(MSG.MEDIA_FOUND, { id: st.id, duration: mediaDuration(v), href: location.href });

    const timer = setInterval(function () {
      if (!running) return;
      if (st.ended) { clearInterval(timer); return; }

      // 加载超过 30 秒还没有时长，认定为坏视频，允许跳过
      if (!mediaDuration(v) && Date.now() - st.armedAt > 30000) {
        st.failed = true;
        log('视频 30 秒内没有加载出时长，跳过该视频');
        postToTop(MSG.MEDIA_ENDED, { id: st.id, failed: true, href: location.href });
        clearInterval(timer);
        return;
      }

      if (isMediaPlaying(v)) {
        maybeSeekToEnd(v);
      } else if (!isMediaDone(v)) {
        safePlay(v);
      }

      postToTop(MSG.MEDIA_STATE, {
        id: st.id,
        ended: isMediaDone(v),
        playing: isMediaPlaying(v),
        t: (function () { try { return v.currentTime; } catch (e) { return 0; } })(),
        d: mediaDuration(v),
        href: location.href
      });
    }, 2000);
    st.timer = timer;

    onReady();
  }

  function retryAllMedia() {
    const docs = allDocs();
    for (let i = 0; i < docs.length; i++) {
      const list = collectMediaInDoc(docs[i]);
      for (let j = 0; j < list.length; j++) {
        if (!isMediaDone(list[j])) safePlay(list[j]);
      }
    }
  }

  function pauseAllMedia() {
    const docs = allDocs();
    for (let i = 0; i < docs.length; i++) {
      const list = collectMediaInDoc(docs[i]);
      for (let j = 0; j < list.length; j++) {
        try {
          if (!list[j].ended) list[j].pause();
        } catch (e) { /* ignore */ }
      }
    }
  }

  /* ============================== 阅读处理 ============================== */

  function hasReadingSignal(doc) {
    try {
      const el = doc.querySelector(SEL.reading);
      // 隐藏标签里的阅读容器不算，否则视频页会被误滚/误点下一页
      return !!el && isVisible(el);
    } catch (e) { return false; }
  }

  function hasAnyReadingSignal() {
    if (READ_TAB_RE.test(activeTabText())) return true;
    const docs = allDocs();
    for (let i = 0; i < docs.length; i++) {
      if (!isDocVisible(docs[i])) continue;
      if (hasReadingSignal(docs[i]) || isPdfDocLike(docs[i])) return true;
    }
    return false;
  }

  function isReaderPage(doc) {
    try {
      if (/\/readsvr\/book\/mooc/i.test(doc.location.pathname)) return true;
      return !!doc.querySelector('#reader, .readerPager, #pagejump');
    } catch (e) { return false; }
  }

  function isPdfLikePage() {
    try {
      if (isTopFrame()) return false;
      if (/\/pdf\/|\/pdfjs\/|\/pan\/|\/panView|\/screen\/v2\//i.test(location.pathname)) return true;
      return !!document.querySelector('embed[type="application/pdf"], .pdfViewer, #pdfContainer, canvas');
    } catch (e) { return false; }
  }

  function isPdfDocLike(doc) {
    try {
      const href = String(doc.location.href || '');
      if (!/\/screen\/v2\/|\/pdf\/|\/pdfjs\/|\/panView/i.test(href)) return false;
      return !!findPdfScrollContainer(doc);
    } catch (e) { return false; }
  }

  function isWholeTopDoc(doc) {
    try { return doc === document && isTopFrame(); } catch (e) { return false; }
  }

  function isOverflowScroller(el, win) {
    if (!el) return false;
    try {
      const s = win.getComputedStyle(el);
      if (!/(auto|scroll)/.test(s.overflowY)) return false;
      return el.scrollHeight > el.clientHeight + 40;
    } catch (e) { return false; }
  }

  function hasNestedDocFrame(doc) {
    try {
      return !!doc.querySelector('iframe#panView, iframe[id="panView"], iframe.insertdoc-online-pdf, iframe.insertdoc-online-ppt, iframe[name="bookifame"]');
    } catch (e) { return false; }
  }

  function scrollRange(el) {
    if (!el) return 0;
    try { return Math.max(0, el.scrollHeight - el.clientHeight); } catch (e) { return 0; }
  }

  // 选“真正能滚最多”的容器。PDF 阅读器经常是 html 能滚一点、内部容器才是全文，
  // 只滚 scrollingElement 会停在半路。
  // 当前可见 PDF 任务点的状态：true 已完成，false 未完成，null 判断不了/不是任务点
  function getPdfTaskState() {
    let saw = false;
    let unfinished = false;
    let finished = false;

    const docs = allDocs();
    for (let i = 0; i < docs.length; i++) {
      let visible = false;
      try { visible = frameChainVisible(docs[i].defaultView); } catch (e) { visible = false; }
      if (!visible) continue;

      let panes = [];
      try {
        panes = docs[i].querySelectorAll(
          'iframe#panView, iframe[id="panView"], iframe[src*="/screen/v2/"], ' +
          'iframe[src*="/ananas/modules/pdf"], iframe.insertdoc-online-pdf, iframe[class*="insertdoc-online-pdf"]'
        );
      } catch (e) { panes = []; }

      for (let j = 0; j < panes.length; j++) {
        const pane = panes[j];
        if (!isVisible(pane)) continue;
        saw = true;

        let box = null;
        try { box = pane.closest('.ans-attach-ct, .ans-attach, .ans-job-icon'); } catch (e) { box = null; }

        if (box && box.classList.contains('ans-job-finished')) {
          finished = true;
          continue;
        }

        let icon = null;
        if (box) {
          if (box.classList && box.classList.contains('ans-job-icon')) {
            icon = box;
          } else {
            try { icon = box.querySelector('.ans-job-icon'); } catch (e) { icon = null; }
            if (!icon && box.previousElementSibling && box.previousElementSibling.classList &&
                box.previousElementSibling.classList.contains('ans-job-icon')) {
              icon = box.previousElementSibling;
            }
          }
        }

        if (!icon) {
          let p = pane.parentElement;
          for (let k = 0; p && k < 4; k++, p = p.parentElement) {
            try { icon = p.querySelector('.ans-job-icon'); } catch (e) { icon = null; }
            if (icon) break;
          }
        }

        if (icon) {
          const label = String(icon.getAttribute('aria-label') || '');
          if (/已完成/.test(label) || (icon.classList && icon.classList.contains('ans-job-finished'))) finished = true;
          else if (/未完成/.test(label)) unfinished = true;
        }
      }
    }

    if (!saw) return null;
    if (unfinished) return false;
    if (finished) return true;
    return null;
  }

  function getMediaTaskBox(v) {
    if (!v) return null;
    try {
      const d = v.ownerDocument;
      let box = v.closest ? v.closest('.ans-attach-ct') : null;
      if (box) return box;

      let w = d.defaultView;
      for (let i = 0; i < 6 && w && w !== window.top; i++) {
        let fe = null;
        try { fe = w.frameElement; } catch (e) { fe = null; }
        if (!fe) break;
        if (fe.closest) {
          box = fe.closest('.ans-attach-ct');
          if (box) return box;
        }
        try { w = w.parent; } catch (e) { break; }
      }
    } catch (e) { /* ignore */ }
    return null;
  }

  function getBoxTaskState(box) {
    if (!box) return null;
    try {
      if (box.classList && box.classList.contains('ans-job-finished')) return true;

      let icon = null;
      try { icon = box.querySelector('.ans-job-icon'); } catch (e) { icon = null; }
      if (!icon && box.previousElementSibling && box.previousElementSibling.classList &&
          box.previousElementSibling.classList.contains('ans-job-icon')) {
        icon = box.previousElementSibling;
      }
      if (!icon) return null;

      const label = String(icon.getAttribute('aria-label') || '');
      if (/已完成/.test(label)) return true;
      if (/未完成/.test(label)) return false;
      if (icon.classList && icon.classList.contains('ans-job-finished')) return true;
      // 有任务图标但既没写已完成、也没挂 finished，按未完成处理
      return false;
    } catch (e) { return null; }
  }

  // 当前页所有视频的“任务点已完成”状态；false = 还有没完成，null = 找不到图标
  function getMediaTaskGate(media) {
    let sawTask = false;
    let unknown = false;
    for (let i = 0; i < media.length; i++) {
      const v = media[i];
      if (!isMediaDone(v)) continue;
      const box = getMediaTaskBox(v);
      if (!box) { unknown = true; continue; }
      const state = getBoxTaskState(box);
      if (state === false) return false;
      if (state === true) sawTask = true;
      else unknown = true;
    }
    if (!sawTask) return null;
    return unknown ? null : true;
  }

  // 当前页（当前章节卡片页）所有任务点是否都已完成
  function getCurrentPageTaskState() {
    let saw = false;
    let unfinished = false;
    const docs = allDocs();
    for (let i = 0; i < docs.length; i++) {
      let visible = false;
      try { visible = frameChainVisible(docs[i].defaultView); } catch (e) { visible = false; }
      if (!visible) continue;

      let icons = [];
      try { icons = docs[i].querySelectorAll('.ans-job-icon'); } catch (e) { icons = []; }
      for (let j = 0; j < icons.length; j++) {
        const icon = icons[j];
        saw = true;

        let box = null;
        try { box = icon.closest('.ans-attach-ct'); } catch (e) { box = null; }
        if (box && box.classList.contains('ans-job-finished')) continue;

        const label = String(icon.getAttribute('aria-label') || '');
        if (/未完成/.test(label)) {
          unfinished = true;
          continue;
        }
        if (/已完成/.test(label)) continue;

        if (!box || !box.classList.contains('ans-job-finished')) unfinished = true;
      }
    }
    if (!saw) return null;
    return !unfinished;
  }

  function hasVisiblePdfPane() {
    const docs = allDocs();
    for (let i = 0; i < docs.length; i++) {
      let visible = false;
      try { visible = frameChainVisible(docs[i].defaultView); } catch (e) { visible = false; }
      if (!visible) continue;
      let panes = [];
      try {
        panes = docs[i].querySelectorAll(
          'iframe#panView, iframe[id="panView"], iframe[src*="/screen/v2/"], ' +
          'iframe[src*="/ananas/modules/pdf"], iframe.insertdoc-online-pdf, iframe[class*="insertdoc-online-pdf"]'
        );
      } catch (e) { panes = []; }
      for (let j = 0; j < panes.length; j++) {
        if (isVisible(panes[j])) return true;
      }
    }
    return false;
  }

  function isPdfDomDone() {
    const docs = allDocs();
    for (let i = 0; i < docs.length; i++) {
      let visible = false;
      try { visible = frameChainVisible(docs[i].defaultView); } catch (e) { visible = false; }
      if (!visible) continue;
      if (!isPdfDocLike(docs[i])) continue;
      try {
        const sc = findPdfScrollContainer(docs[i]);
        if (sc && sc.getAttribute && sc.getAttribute('data-cx-pdf-done') === '1') return true;
        if (docs[i].documentElement && docs[i].documentElement.getAttribute('data-cx-pdf-done') === '1') return true;
      } catch (e) { /* ignore */ }
    }
    return false;
  }

  function findBestScrollContainer(doc) {
    if (!doc) return null;
    const cached = bestScrollCache.get(doc);
    if (cached && cached.el && cached.el.isConnected && Date.now() - cached.at < 3000) {
      return cached.el;
    }

    const list = [];
    const seen = new Set();

    function add(el, name) {
      if (!el || seen.has(el)) return;
      seen.add(el);
      if (!isVisible(el)) return;
      const max = scrollRange(el);
      if (max > 4) list.push({ el: el, max: max, name: name });
    }

    add(doc.scrollingElement, 'scrollingElement');
    add(doc.documentElement, 'html');

    const known = [
      '#viewerContainer', '.pdfViewer', '.pdf-viewer', '.document-viewer',
      '.doc-wrapper', '.doc-player-component', '.file-doc', '#reader',
      '.readerPager', '.reader-wrap', '.swiper-container', '.ppt-viewer',
      '.slide-viewer', '.scroll-container', '.scroll-wrapper', '.viewer'
    ];
    for (let i = 0; i < known.length; i++) {
      let el = null;
      try { el = doc.querySelector(known[i]); } catch (e) { /* ignore */ }
      add(el, known[i]);
    }

    let nodes = [];
    try { nodes = doc.querySelectorAll('div, section, article, main'); } catch (e) { nodes = []; }
    for (let i = 0; i < nodes.length && i < 2000; i++) {
      const el = nodes[i];
      try {
        if (el.closest('#coursetree, #selector, .prev_ul, .chapter_list, header, .header, #footer, .footer, .nav')) continue;
        if (isOverflowScroller(el, doc.defaultView || window)) add(el, 'div');
      } catch (e) { /* ignore */ }
    }

    if (!list.length) return null;
    list.sort(function (a, b) { return b.max - a.max; });
    const best = list[0].el;
    bestScrollCache.set(doc, { el: best, at: Date.now() });
    return best;
  }

  // pan-yz 的 PDF 阅读器官方滚动域就是 scrollingElement，优先用它；
  // 其他阅读器再选可滚范围最大的容器。
  function findPdfScrollContainer(doc) {
    try {
      const se = doc.scrollingElement || doc.documentElement;
      const best = findBestScrollContainer(doc);
      const seMax = scrollRange(se);
      const bestMax = scrollRange(best);
      // scrollingElement 能覆盖绝大部分内容就用它；否则说明全文在内部容器里
      if (seMax > 4 && seMax >= bestMax * 0.8) return se;
      return best || (seMax > 4 ? se : null);
    } catch (e) {
      return findBestScrollContainer(doc);
    }
  }

  function findDocScrollContainer(doc) {
    if (!doc) return null;
    const win = doc.defaultView || window;
    const whole = isWholeTopDoc(doc);

    // 已知的文档 / 阅读器容器
    const known = [
      '#panView', '.panView', '#viewerContainer', '.pdfViewer', '.pdf-viewer',
      '.document-viewer', '.doc-wrapper', '.doc-player-component', '.file-doc',
      '#reader', '.readerPager', '.reader-wrap', '.swiper-container',
      '.ppt-viewer', '.slide-viewer'
    ];
    for (let i = 0; i < known.length; i++) {
      let el = null;
      try { el = doc.querySelector(known[i]); } catch (e) { /* ignore */ }
      if (!el || !isVisible(el)) continue;
      if (isOverflowScroller(el, win)) return el;
    }

    // 文档内容在子 iframe 里时，父文档不要滚，交给子 iframe 自己处理
    if (hasNestedDocFrame(doc)) return null;

    // 顶层学习页绝不滚整页；只有真正的文档容器才滚
    if (whole) return null;

    let nodes = [];
    try { nodes = doc.querySelectorAll('div, section, article, main'); } catch (e) { nodes = []; }
    for (let i = 0; i < nodes.length && i < 1200; i++) {
      const el = nodes[i];
      try {
        if (el.closest('#coursetree, #selector, .prev_ul, .chapter_list, header, .header, #footer, .footer, .nav')) continue;
        if (isOverflowScroller(el, win)) return el;
      } catch (e) { /* ignore */ }
    }

    const se = doc.scrollingElement || doc.documentElement;
    if (se && se.scrollHeight > se.clientHeight + 40) return se;
    return null;
  }

  function findScrollHandle(doc, container) {
    if (!doc) return null;
    const win = doc.defaultView || window;
    const base = container || doc.documentElement;
    let cr;
    try { cr = base.getBoundingClientRect(); } catch (e) { cr = null; }
    const ch = (cr && cr.height) || win.innerHeight || 600;
    const right = (cr && cr.right) || win.innerWidth || 800;

    const found = [];

    // 竖向 range（有些文档阅读器用它做拖动条）
    let ranges = [];
    try { ranges = doc.querySelectorAll('input[type="range"]'); } catch (e) { ranges = []; }
    for (let i = 0; i < ranges.length; i++) {
      const el = ranges[i];
      if (!isVisible(el)) continue;
      const r = el.getBoundingClientRect();
      let vertical = r.height > r.width * 1.5;
      try {
        const st = win.getComputedStyle(el);
        if (/vertical/i.test(st.writingMode || '') || /vertical/i.test(st.webkitAppearance || '')) vertical = true;
      } catch (e) { /* ignore */ }
      if (!vertical) continue;
      found.push(el);
    }

    // 常见自定义滚动条类名
    const sel = '[role="scrollbar"], .scrollbar, .scroll-bar, .scrollBar, .scrollbar-thumb, ' +
      '.scroll-thumb, .thumb, .drag-bar, .dragbar, .slider-thumb, .vscrollbar, ' +
      '.ps__thumb-y, .jspDrag, .mCSB_dragger, .nano-slider, .os-scrollbar-handle, ' +
      '[class*="scrollbar"], [class*="scroll-bar"], [class*="scroll_thumb"], ' +
      '[class*="drag-bar"], [class*="drag_thumb"]';
    let list = [];
    try { list = doc.querySelectorAll(sel); } catch (e) { list = []; }
    for (let i = 0; i < list.length; i++) {
      const el = list[i];
      if (el === container || !isVisible(el)) continue;
      const r = el.getBoundingClientRect();
      if (r.width > 34 || r.height < 8) continue;
      if (ch > 40 && r.height > ch * 0.98) continue; // 整条轨道不算
      const cls = String(el.className || '') + ' ' + String(el.id || '');
      const looksThumb = /thumb|drag|handle|slider/i.test(cls);
      if (!looksThumb && r.left < right - 40) continue;
      found.push(el);
    }

    // 通用兜底：贴右边、细长、absolute/fixed 的小条
    if (!found.length) {
      let all = [];
      try { all = doc.querySelectorAll('div, span'); } catch (e) { all = []; }
      for (let i = 0; i < all.length && i < 1500; i++) {
        const el = all[i];
        if (el === container || !isVisible(el)) continue;
        let s;
        try { s = win.getComputedStyle(el); } catch (e) { continue; }
        if (!/absolute|fixed/.test(s.position)) continue;
        const r = el.getBoundingClientRect();
        if (r.width < 3 || r.width > 22 || r.height < 10) continue;
        if (ch > 40 && r.height > ch * 0.9) continue;
        if (r.left < right - 30) continue;
        found.push(el);
      }
    }

    if (!found.length) return null;
    // 优先取最靠右、最像 thumb 的
    found.sort(function (a, b) {
      const ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect();
      const ca = /thumb|drag|handle|slider/i.test(String(a.className || '') + a.id) ? 1 : 0;
      const cb = /thumb|drag|handle|slider/i.test(String(b.className || '') + b.id) ? 1 : 0;
      if (ca !== cb) return cb - ca;
      return rb.left - ra.left;
    });
    return found[0];
  }

  function fireMouseLike(target, type, x, y, buttons) {
    if (!target) return;
    let doc;
    let win;
    try {
      doc = target.document || target.ownerDocument || document;
      win = target.defaultView || doc.defaultView || window;
    } catch (e) { return; }

    const opts = {
      bubbles: true,
      cancelable: true,
      view: win,
      clientX: x,
      clientY: y,
      button: 0,
      buttons: buttons || 0
    };

    try {
      if (type.indexOf('pointer') === 0 && typeof win.PointerEvent === 'function') {
        target.dispatchEvent(new win.PointerEvent(type, Object.assign({
          pointerId: 1,
          pointerType: 'mouse',
          isPrimary: true
        }, opts)));
      }
    } catch (e) { /* ignore */ }

    try {
      const mouseType = type.indexOf('pointer') === 0 ? type.replace(/^pointer/, 'mouse') : type;
      target.dispatchEvent(new win.MouseEvent(mouseType, opts));
    } catch (e) { /* ignore */ }
  }

  function dragHandleToBottom(handle, container) {
    if (!handle) return;
    const doc = handle.ownerDocument || document;
    const win = doc.defaultView || window;

    // range 拖动条：直接设到最大值
    if (String(handle.tagName).toUpperCase() === 'INPUT') {
      try {
        const max = Number(handle.max);
        handle.value = String((isFinite(max) && max > 0) ? max : 100);
        handle.dispatchEvent(new win.Event('input', { bubbles: true }));
        handle.dispatchEvent(new win.Event('change', { bubbles: true }));
      } catch (e) { /* ignore */ }
      try {
        if (container) container.scrollTop = container.scrollHeight;
      } catch (e) { /* ignore */ }
      return;
    }

    let r;
    let cr;
    try { r = handle.getBoundingClientRect(); } catch (e) { return; }
    try { cr = (container || doc.documentElement).getBoundingClientRect(); } catch (e) { cr = null; }

    const jx = CONFIG.humanize ? (Math.random() * 4 - 2) : 0;
    const sx = r.left + r.width / 2 + jx;
    const sy = r.top + r.height / 2;
    const endY = Math.max(sy + 20, ((cr && cr.bottom) || win.innerHeight || 600) - 6);

    fireMouseLike(handle, 'pointerdown', sx, sy, 1);

    let step = 0;
    const steps = CONFIG.humanize ? (10 + Math.floor(Math.random() * 5)) : 12;
    const stepDelay = CONFIG.humanize ? (20 + Math.random() * 25) : 25;
    function move() {
      step++;
      const y = sy + (endY - sy) * (step / steps);
      fireMouseLike(doc, 'pointermove', sx, y, 1);
      fireMouseLike(win, 'pointermove', sx, y, 1);
      if (step < steps) {
        setTimeout(move, stepDelay);
      } else {
        fireMouseLike(doc, 'pointerup', sx, y, 0);
        fireMouseLike(win, 'pointerup', sx, y, 0);
        // 拖完再直接设置一次，兼容只改样式不改内容的自定义条
        try {
          if (container) {
            container.scrollTop = container.scrollHeight;
            container.dispatchEvent(new win.Event('scroll', { bubbles: true }));
          }
        } catch (e) { /* ignore */ }
      }
    }
    setTimeout(move, stepDelay);
  }

  function dragDocumentToEnd(doc) {
    if (!doc) return false;
    if (hasNestedDocFrame(doc)) return false; // 交给里面的文档 frame
    const whole = isWholeTopDoc(doc);
    let container = findDocScrollContainer(doc);
    if (whole && !container) return false; // 顶层学习页绝不拖整个网页

    const st = readDocState.get(doc) || {};
    readDocState.set(doc, st);
    if (Date.now() - (st.lastDrag || 0) < 1800) return true;

    if (!container) container = doc.scrollingElement || doc.documentElement;
    const handle = findScrollHandle(doc, container);
    if (!handle) return false;

    st.lastDrag = Date.now();
    dragHandleToBottom(handle, container);
    log('拖动文档右侧小滚动条到底部');
    return true;
  }

  function scrollDocToEnd(doc) {
    if (!doc) return;
    if (hasNestedDocFrame(doc)) return; // 文档在子 iframe 里，交给子文档

    const st = readDocState.get(doc) || { lastScroll: 0, pages: 0, lastClick: 0 };
    readDocState.set(doc, st);
    if (Date.now() - st.lastScroll < 1800) return;
    st.lastScroll = Date.now();

    let win;
    try { win = doc.defaultView || window; } catch (e) { win = window; }

    // 只滚文档自己的滚动域；顶层学习页绝不滚整个网页
    if (!isWholeTopDoc(doc)) {
      try {
        const se = doc.scrollingElement || doc.documentElement;
        const max = Math.max(
          se ? se.scrollHeight : 0,
          doc.body ? doc.body.scrollHeight : 0
        );
        if (max > 0) {
          try { win.scrollTo(0, max); } catch (e) { /* ignore */ }
          if (se) se.scrollTop = max;
          if (doc.body) doc.body.scrollTop = max;
        }
      } catch (e) { /* ignore */ }
    }

    // 滚动内部容器（PDF 的 panView、阅读区等），但不要动左侧目录
    let count = 0;
    let nodes;
    try { nodes = doc.querySelectorAll('div, section, article, main, .readerPager'); } catch (e) { return; }
    for (let i = 0; i < nodes.length && count < 1200; i++) {
      const el = nodes[i];
      count++;
      try {
        if (el.closest('#coursetree, #selector, .prev_ul, .chapter_list, header, .header, #footer, .footer, .cx-robot-wrapper')) continue;
        const s = win.getComputedStyle(el);
        if (!/(auto|scroll)/.test(s.overflowY)) continue;
        if (el.scrollHeight <= el.clientHeight + 40) continue;
        el.scrollTop = el.scrollHeight;
        try { el.dispatchEvent(new win.Event('scroll', { bubbles: true })); } catch (e) { /* ignore */ }
      } catch (e) { /* ignore */ }
    }
  }

  function jumpReaderToEnd(doc) {
    let win;
    try { win = doc.defaultView || window; } catch (e) { win = window; }

    const st = readDocState.get(doc) || { lastScroll: 0, pages: 0, lastClick: 0, readerJumped: false };
    readDocState.set(doc, st);

    if (!st.readerJumped) {
      let did = false;

      // readsvr 的翻页下拉框：直接选最后一页
      try {
        const jump = doc.querySelector('#pagejump');
        if (jump && jump.options && jump.options.length) {
          const last = jump.options[jump.options.length - 1];
          if (last) {
            jump.value = last.value;
            jump.selectedIndex = jump.options.length - 1;
            jump.dispatchEvent(new win.Event('change', { bubbles: true }));
            jump.dispatchEvent(new win.Event('input', { bubbles: true }));
            log('阅读器已跳到最后一页');
            did = true;
          }
        }
      } catch (e) { /* ignore */ }

      // 有些阅读页暴露了 finishJob
      try {
        if (typeof win.finishJob === 'function') {
          win.finishJob();
          log('已调用阅读页 finishJob()');
          did = true;
        }
      } catch (e) { /* ignore */ }

      if (did) st.readerJumped = true;
    }

    scrollDocToEnd(doc);
  }

  function findReadNextButton(doc) {
    let btn = null;
    try {
      btn = doc.querySelector('#img .mkeRbtn, .imglook .mkeRbtn, .mkeRbtn, .next-page-btn.cursor, .nextPageBtn, .page-next, #nextPage, #next');
    } catch (e) { return null; }
    if (!btn) return null;
    try {
      if (btn.style && btn.style.visibility === 'hidden') return null;
      if (!isVisible(btn)) return null;
      if (btn.classList && (btn.classList.contains('disabled') || btn.classList.contains('forbid'))) return null;
    } catch (e) { return null; }
    return btn;
  }

  function clickNextReadPage(doc) {
    const btn = findReadNextButton(doc);
    if (!btn) return false;

    const st = readDocState.get(doc) || { lastScroll: 0, pages: 0, lastClick: 0 };
    readDocState.set(doc, st);

    if (st.pages >= CONFIG.maxReadPages) return false;
    if (Date.now() - st.lastClick < 1300) return false;

    st.lastClick = Date.now();
    st.pages++;
    try {
      btn.click();
      log('阅读翻页：第 ' + st.pages + ' 页');
      return true;
    } catch (e) {
      return false;
    }
  }

  // 只要“下一页”还可见，就认为阅读还没结束，即使这一秒因为节流没有点
  function hasReadNextButton(doc) {
    if (!findReadNextButton(doc)) return false;
    const st = readDocState.get(doc);
    return !st || st.pages < CONFIG.maxReadPages;
  }

  function processReadingDoc(doc, force) {
    if (!doc) return false;
    if (!force && !hasReadingSignal(doc) && !isPdfDocLike(doc)) return false;

    // 文档内容在子 iframe 里（例如 pan-yz PDF），交给子文档自己慢翻
    if (hasNestedDocFrame(doc)) return false;

    // pan-yz PDF：由它自己的 frame 慢翻，顶层只观察是否到底，绝不瞬间跳到底
    if (isPdfDocLike(doc)) {
      try {
        const sc = findPdfScrollContainer(doc);
        if (!sc) return false;
        const max = scrollRange(sc);
        const top = sc.scrollTop || 0;
        if (max > 4 && top < max - 6) return true;

        // 到“当前底部”还不算完成，PDF frame 还在等图片/高度稳定
        let done = false;
        try {
          done = sc.getAttribute('data-cx-pdf-done') === '1' ||
            (doc.documentElement && doc.documentElement.getAttribute('data-cx-pdf-done') === '1');
        } catch (e) { done = false; }
        if (!done) {
          let started = 0;
          try { started = Number((doc.documentElement && doc.documentElement.getAttribute('data-cx-pdf-started')) || 0); } catch (e) { started = 0; }
          // frame 没跑脚本或卡死时，90 秒后放弃等待
          if (started && Date.now() - started > 90000) return false;
          return true;
        }
      } catch (e) { /* ignore */ }
      return false;
    }

    // 视频还在播/没播完时不要乱滚；视频播完后同一页的阅读区仍可滚到底
    const media = collectMediaInDoc(doc);
    if (media.length && media.some(function (v) { return !isMediaDone(v); })) return false;

    let busy = false;
    if (isReaderPage(doc)) {
      jumpReaderToEnd(doc);
    } else {
      // 优先拖文档右侧的小滚动条；没有小条才用 scrollTop 兜底
      dragDocumentToEnd(doc);
      scrollDocToEnd(doc);
      clickNextReadPage(doc);
      // 按钮还在就继续等，不要因为 1.3 秒节流误判成“阅读完成”
      busy = hasReadNextButton(doc);
    }
    return busy;
  }

  // pan-yz PDF 阅读器：慢速 300px/秒滚动，每步补发 scroll 事件
  function startPdfSlowScroll() {
    try {
      if (document.documentElement) {
        document.documentElement.setAttribute('data-cx-pdf-started', String(Date.now()));
        document.documentElement.removeAttribute('data-cx-pdf-done');
      }
    } catch (e) { /* ignore */ }

    let stable = 0;
    let lastMax = -1;
    let lastTop = -1;
    let stuck = 0;
    let done = false;
    let loggedContainer = false;
    let dragTried = false;

    function step() {
      if (window.__cxPdfNudge) {
        window.__cxPdfNudge = false;
        if (done) {
          done = false;
          stable = 0;
          lastMax = -1;
          dragTried = false;
          try { document.documentElement.removeAttribute('data-cx-pdf-done'); } catch (e) { /* ignore */ }
        }
      }
      if (!running || !CONFIG.autoRead || done) return;

      let doc;
      try { doc = document; } catch (e) { return; }
      const win = doc.defaultView || window;

      // 选滚动范围最大的容器：有时 html 只能滚一点，真正的全文在内部容器里
      let container = null;
      try { container = findPdfScrollContainer(doc); } catch (e) { container = null; }
      if (!container) container = doc.scrollingElement || doc.documentElement;
      if (!container) return;

      let max = 0;
      let top = 0;
      try {
        max = scrollRange(container);
        top = container.scrollTop || 0;
      } catch (e) { return; }
      if (max <= 4) return;

      if (!loggedContainer) {
        loggedContainer = true;
        log('PDF 滚动容器：' + (container.id ? '#' + container.id : container.className || container.tagName) +
          '，可滚动 ' + max + 'px');
      }

      if (max !== lastMax) {
        lastMax = max;
        stable = 0;
      }

      if (top >= max - 6) {
        stable++;
        // 到“当前底部”后再强制贴一次底，防止浏览器取整/自定义滚动条差几像素
        try { container.scrollTop = max; } catch (e) { /* ignore */ }
        try { container.dispatchEvent(new win.Event('scroll', { bubbles: true })); } catch (e) { /* ignore */ }

        // 如果阅读器右侧有自定义小拖动条，最后再把它拖到底
        if (!dragTried) {
          const handle = findScrollHandle(doc, container);
          if (handle) {
            dragTried = true;
            log('PDF 到达当前底部，补拖一次文档小滚动条');
            dragHandleToBottom(handle, container);
          }
        }

        postToTop(MSG.READING_BUSY, { href: location.href, top: top, max: max, waiting: true });

        // 图片/页面还在加载时 scrollHeight 会变，必须等它稳定
        let pendingImages = 0;
        try {
          const imgs = doc.images || [];
          for (let i = 0; i < imgs.length; i++) {
            if (!imgs[i].complete) pendingImages++;
          }
        } catch (e) { pendingImages = 0; }

        if (pendingImages > 0) {
          stable = 0;
          return;
        }
        if (stable >= 8 && (doc.readyState === 'complete' || stable >= 20)) {
          done = true;
          try {
            if (container && container.setAttribute) container.setAttribute('data-cx-pdf-done', '1');
            if (doc.documentElement) doc.documentElement.setAttribute('data-cx-pdf-done', '1');
          } catch (e) { /* ignore */ }
          postToTop(MSG.READING_DONE, { href: location.href, max: max });
          log('PDF 已慢速滚动到底部，max=' + max);
        }
        return;
      }

      stable = 0;

      // scrollTop 设了但位置不动：说明这是自定义拖动条，改成拖它
      if (lastTop >= 0 && Math.abs(top - lastTop) < 5) {
        stuck++;
      } else {
        stuck = 0;
      }
      lastTop = top;
      if (stuck >= 3 && !dragTried) {
        const handle = findScrollHandle(doc, container);
        if (handle) {
          dragTried = true;
          log('文档 scrollTop 不动，改为拖动右侧小滚动条');
          dragHandleToBottom(handle, container);
        }
      }

      try {
        if (win.getComputedStyle(container).scrollBehavior === 'smooth') {
          container.style.scrollBehavior = 'auto';
        }
      } catch (e) { /* ignore */ }
      const baseStep = Number(CONFIG.pdfStepPx) || 1500;
      const stepPx = CONFIG.humanize
        ? Math.max(300, Math.round(baseStep * (0.85 + Math.random() * 0.3)))
        : baseStep;
      const next = Math.min(max, top + stepPx);
      try { container.scrollTop = next; } catch (e) { /* ignore */ }

      // 页面隐藏时原生 scroll 不触发，必须手动补发
      try { container.dispatchEvent(new win.Event('scroll', { bubbles: true })); } catch (e) { /* ignore */ }
      try { if (doc.body) doc.body.dispatchEvent(new win.Event('scroll', { bubbles: true })); } catch (e) { /* ignore */ }
      try { doc.dispatchEvent(new win.Event('scroll', { bubbles: true })); } catch (e) { /* ignore */ }
      try { win.dispatchEvent(new win.Event('scroll')); } catch (e) { /* ignore */ }

      postToTop(MSG.READING_BUSY, { href: location.href, top: next, max: max });
    }

    function loop() {
      try { step(); } catch (e) { /* ignore */ }
      setTimeout(loop, jitter(Number(CONFIG.pdfStepMs) || 400, 0.3));
    }
    loop();
  }

  function processAllReading() {
    let busy = false;
    const docs = allDocs();
    for (let i = 0; i < docs.length; i++) {
      let visible = false;
      try { visible = frameChainVisible(docs[i].defaultView); } catch (e) { visible = false; }
      if (!visible) continue;
      if (processReadingDoc(docs[i], false)) busy = true;
    }

    // 标签文字明确是“阅读/课文/资料”，即使没有专用选择器也滚到底
    if (READ_TAB_RE.test(activeTabText())) {
      const d = topDoc();
      if (processReadingDoc(d, true)) busy = true;
      const docs2 = allDocs();
      for (let i = 0; i < docs2.length; i++) {
        if (docs2[i] === d) continue;
        let visible = false;
        try { visible = frameChainVisible(docs2[i].defaultView); } catch (e) { visible = false; }
        if (!visible) continue;
        if (processReadingDoc(docs2[i], true)) busy = true;
      }
    }
    return busy;
  }

  /* ============================== 点击链接 ============================== */

  function inNav(el) {
    try {
      return !!el.closest('#coursetree, #selector, .prev_ul, .chapter_list, header, .header, #footer, .footer, .nav, .navbar, .menu');
    } catch (e) { return false; }
  }

  function findHyperlinksInDoc(doc) {
    const out = [];
    if (!doc) return out;

    // 超星“链接任务点”有固定 id
    let task = null;
    try { task = doc.querySelector(SEL.hyperlink); } catch (e) { /* ignore */ }
    if (task) {
      if (String(task.tagName).toUpperCase() === 'A') {
        if (isVisible(task)) out.push(task);
      } else {
        const as = task.querySelectorAll('a[href]');
        for (let i = 0; i < as.length; i++) {
          if (isVisible(as[i])) out.push(as[i]);
        }
        // 有些“链接任务点”本身就是可点击的 div/span
        if (!out.length && isVisible(task) && (task.onclick || task.getAttribute('onclick'))) out.push(task);
      }
      if (out.length) return out;
    }

    // 普通课外链接：只找正文区域里、文字像“拓展/课外/原文”的链接
    let anchors;
    try { anchors = doc.querySelectorAll('a[target="_blank"], a[href^="http"]'); } catch (e) { return out; }
    for (let i = 0; i < anchors.length && out.length < 8; i++) {
      const a = anchors[i];
      if (!isVisible(a) || inNav(a)) continue;
      const txt = (a.textContent || '').replace(/\s+/g, '');
      if (!NEXT_LINK_RE.test(txt)) continue;
      // 限定在正文/任务区，避免点到页头页尾的推广链接。
      // 注意：iframe 内部的 anchor 无法 closest 到父页的 #iframe，所以内部文档放行。
      let inContent = false;
      try {
        inContent = !isTopFrame() ||
          !!a.closest('#iframe, .ans-attach-ct, #content, .content, .article, .doc-wrapper');
      } catch (e) { inContent = false; }
      if (!inContent) continue;
      out.push(a);
    }
    return out;
  }

  function clickLinkSafely(a) {
    if (!a || !CONFIG.autoLink) return false;
    if (Date.now() - lastLinkClickAt < 1200) return false;
    lastLinkClickAt = Date.now();
    try {
      if (a.getAttribute('data-cx-link-clicked') === '1') return false;
      a.setAttribute('data-cx-link-clicked', '1');
    } catch (e) { return false; }

    const href = String(a.href || a.getAttribute('href') || '');
    if (href) {
      if (clickedHrefs.has(href)) return false;
      clickedHrefs.add(href);
    }

    const doc = a.ownerDocument;
    let win;
    try { win = doc.defaultView || window; } catch (e) { win = window; }

    let opened = null;
    let oldOpen = null;
    let patched = false;

    // 拦截 window.open，稍后把弹出的窗口关掉
    try {
      oldOpen = win.open;
      if (typeof oldOpen === 'function') {
        win.open = function () {
          try {
            opened = oldOpen.apply(win, arguments);
            return opened;
          } catch (e) {
            return null;
          }
        };
        patched = true;
      }
    } catch (e) { /* ignore */ }

    // 阻止 <a target=_blank> 真的新开标签，但保留页面自己的 click 监听
    function preventDefault(e) {
      if (e && (e.target === a || a.contains(e.target))) {
        try { e.preventDefault(); } catch (err) { /* ignore */ }
      }
    }
    try { win.addEventListener('click', preventDefault, true); } catch (e) { /* ignore */ }

    try {
      a.click();
      log('已点击课外链接：' + ((a.textContent || '').trim().slice(0, 30) || href));
    } catch (e) {
      log('点击链接失败：' + (e && e.message ? e.message : e));
    }

    // 如果链接是正常 http(s)，再用隐藏 iframe 打开一次，确保平台记录访问
    if (/^https?:\/\//i.test(href) && href.indexOf(location.origin) !== 0) {
      try {
        const box = doc.createElement('iframe');
        box.src = href;
        box.style.cssText = 'position:fixed;width:0;height:0;border:0;visibility:hidden;left:-9999px;top:-9999px;';
        (doc.body || doc.documentElement).appendChild(box);
        setTimeout(function () {
          try { box.remove(); } catch (e) { /* ignore */ }
        }, 8000);
      } catch (e) { /* ignore */ }
    }

    setTimeout(function () {
      try { win.removeEventListener('click', preventDefault, true); } catch (e) { /* ignore */ }
      if (patched) {
        try { win.open = oldOpen; } catch (e) { /* ignore */ }
      }
      if (opened) {
        try { if (!opened.closed) opened.close(); } catch (e) { /* ignore */ }
      }
    }, jitter(2600, 0.25));

    return true;
  }

  function processAllLinks() {
    let clicked = false;
    const docs = allDocs();
    for (let i = 0; i < docs.length; i++) {
      let visible = false;
      try { visible = frameChainVisible(docs[i].defaultView); } catch (e) { visible = false; }
      if (!visible) continue;
      const links = findHyperlinksInDoc(docs[i]);
      for (let j = 0; j < links.length && j < 4; j++) {
        if (clickLinkSafely(links[j])) clicked = true;
      }
    }
    return clicked;
  }

  /* ============================== 弹窗 / 风控 ============================== */

  function textOf(el) {
    try { return String(el.innerText || el.textContent || '').replace(/\s+/g, ''); } catch (e) { return ''; }
  }

  function stopAuto(reason) {
    if (!running) return;
    running = false;
    lastAdvanceAt = Date.now();
    broadcastToFrames(MSG.PAUSE);
    postToTop(MSG.STOPPED, { reason: reason });
    if (ui.pauseBtn) ui.pauseBtn.textContent = '继续';
    if (ui.dot) ui.dot.classList.add('off');
    log('已暂停：' + reason);
    setStatus('已暂停：' + reason, 'warn');
  }

  function handleProctor(doc) {
    // 人脸/抓拍/验证码/限流：不做绕过，直接暂停并提示
    let nodes = [];
    try {
      nodes = doc.querySelectorAll('#chapterVerificationCode, #identifyCodeRandom, #chapterCapture, .face-recognition, .capture-dialog, .cx-face');
    } catch (e) { return false; }

    for (let i = 0; i < nodes.length; i++) {
      if (!isVisible(nodes[i])) continue;
      const txt = textOf(nodes[i]);
      if (nodes[i].id === 'chapterVerificationCode' || nodes[i].id === 'identifyCodeRandom' || nodes[i].id === 'chapterCapture' ||
          /人脸|抓拍|验证码/.test(txt)) {
        stopAuto(txt.slice(0, 40) || '检测到人脸/验证码');
        return true;
      }
    }

    // 限流/时长上限通常是可见遮罩，不能当做普通“继续学习”弹窗点掉
    let masks = [];
    try { masks = doc.querySelectorAll('.maskDiv, .popup, .dialog, .layui-layer'); } catch (e) { return false; }
    for (let i = 0; i < masks.length; i++) {
      if (!isVisible(masks[i])) continue;
      const txt = textOf(masks[i]);
      if (!txt) continue;
      if (/本次学习时长已达上限|今日.{0,8}上限|请休息|人脸识别|请进行人脸|抓拍/.test(txt)) {
        stopAuto(txt.slice(0, 40));
        return true;
      }
    }
    return false;
  }

  function handleDialogs(doc) {
    if (!doc) return false;
    if (handleProctor(doc)) return true;

    let masks = [];
    try {
      masks = doc.querySelectorAll('.maskDiv, #workpop, #freezePage2, .popup, .modal, .ans-videoquiz, .jobFinishTip');
    } catch (e) { return false; }

    for (let i = 0; i < masks.length; i++) {
      const m = masks[i];
      if (!isVisible(m)) continue;
      const txt = textOf(m);
      if (!txt) continue;

      // 绝对不要自动提交测验/作业
      if (/确认提交|提交试卷|提交作业|交卷/.test(txt)) continue;
      // 开启“测验暂停”时，不要替用户点掉测验相关的确认框
      if (CONFIG.pauseOnQuiz && /测验|作业|考试/.test(txt)) continue;

      // 防挂机 / 下一节确认（学习时长已达上限由 handleProctor 处理，不能点掉）
      if (/继续学习|继续观看|是否继续|进入下一节|进入下一章|下一节|下一章|任务点已完成/.test(txt)) {
        const btn = pickButton(m, /继续|确定|进入|知道了|关闭/);
        if (btn) {
          try { btn.click(); log('已处理弹窗：' + txt.slice(0, 30)); } catch (e) { /* ignore */ }
          return true;
        }
      }

      // 视频弹题：只点“跳过/关闭”，不自动作答
      if (/视频题|弹题|答题/.test(txt) && /跳过|关闭|忽略/.test(txt)) {
        const skip = pickButton(m, /跳过|关闭|忽略/);
        if (skip) {
          try { skip.click(); log('已关闭视频弹题'); } catch (e) { /* ignore */ }
          return true;
        }
      }
    }
    return false;
  }

  function pickButton(root, re) {
    let list = [];
    try { list = root.querySelectorAll('a, button, .jb_btn, #popok, input[type="button"]'); } catch (e) { return null; }
    for (let i = 0; i < list.length; i++) {
      const el = list[i];
      const t = (el.innerText || el.value || el.textContent || '').trim();
      if (re.test(t) && isVisible(el)) return el;
    }
    // 常见确认按钮兜底
    try {
      const ok = root.querySelector('#popok, .jb_btn, .popBtn');
      if (ok && isVisible(ok)) return ok;
    } catch (e) { /* ignore */ }
    return null;
  }

  /* ============================== 章节 / 标签 ============================== */

  function cleanTabs(list) {
    return list.filter(function (li) {
      try { return !li.querySelector('li'); } catch (e) { return true; }
    });
  }

  function getTabs() {
    // 学习通的标签栏在顶层文档里，优先只看顶层，避免误取 iframe 里的导航
    const d = topDoc();
    let topList = [];
    try { topList = cleanTabs(Array.prototype.slice.call(d.querySelectorAll(SEL.tabs))); } catch (e) { topList = []; }
    if (topList.length) return topList;

    // 兜底：有些版本把标签栏放在内容 iframe 里
    const docs = allDocs();
    let best = [];
    for (let i = 0; i < docs.length; i++) {
      let list = [];
      try { list = cleanTabs(Array.prototype.slice.call(docs[i].querySelectorAll(SEL.tabs))); } catch (e) { continue; }
      if (list.length > best.length) best = list;
    }
    return best;
  }

  function getActiveTabIndex() {
    const tabs = getTabs();
    for (let i = 0; i < tabs.length; i++) {
      const li = tabs[i];
      try {
        if (li.classList.contains('active') || li.classList.contains('current') || li.classList.contains('on') ||
            li.classList.contains('cur') || li.classList.contains('selected')) return i;
        if (li.querySelector('.active, .current, .on, .cur, .selected')) return i;
      } catch (e) { /* ignore */ }
    }
    return -1;
  }

  function activeTabText() {
    const tabs = getTabs();
    const idx = getActiveTabIndex();
    if (idx < 0 || !tabs[idx]) return '';
    return normText(tabs[idx].textContent || tabs[idx].innerText || '');
  }

  function getChapterRows() {
    const d = topDoc();
    const out = [];
    const seen = new Set();

    function push(el) {
      if (!el || seen.has(el)) return;
      let row = el;
      try { row = el.closest('.posCatalog_select, .chapter_item') || el; } catch (e) { /* ignore */ }
      if (!row || seen.has(row)) return;
      seen.add(row);
      out.push(row);
    }

    try {
      const list = d.querySelectorAll(SEL.chapterRows);
      for (let i = 0; i < list.length; i++) push(list[i]);
    } catch (e) { /* ignore */ }

    // 新版 / 旧版兜底
    try {
      const list = d.querySelectorAll('.chapter_item[id^="cur"], .chapter_item[onclick*="toOld"]');
      for (let i = 0; i < list.length; i++) push(list[i]);
    } catch (e) { /* ignore */ }

    // 过滤掉单元标题：只留带 chapterId / getTeacherAjax / toOld 的小节。
    return out.filter(function (row) {
      const id = row.id || '';
      const oc = row.getAttribute ? (row.getAttribute('onclick') || '') : '';
      if (/^cur\d+/.test(id) || /getTeacherAjax/.test(oc) || /toOld/.test(oc)) return true;
      try {
        return !!row.querySelector('[onclick*="getTeacherAjax"], [onclick*="toOld"]');
      } catch (e) { return false; }
    });
  }

  function getActiveRowIndex() {
    const rows = getChapterRows();
    for (let i = 0; i < rows.length; i++) {
      try {
        if (rows[i].classList.contains('posCatalog_active') || rows[i].classList.contains('active') ||
            rows[i].classList.contains('current') || rows[i].classList.contains('on')) return i;
        if (rows[i].querySelector('.posCatalog_active, .active, .current, .on')) return i;
      } catch (e) { /* ignore */ }
    }
    return -1;
  }

  function getChapterId() {
    const docs = allDocs();
    for (let i = 0; i < docs.length; i++) {
      try {
        const input = docs[i].querySelector('#curChapterId');
        if (input && input.value) return String(input.value);
      } catch (e) { /* ignore */ }
    }
    const fromUrl = getParam('chapterId');
    if (fromUrl) return fromUrl;
    const rows = getChapterRows();
    const idx = getActiveRowIndex();
    if (idx >= 0 && rows[idx] && /^cur\d+/.test(rows[idx].id || '')) return rows[idx].id.replace(/^cur/, '');
    return '';
  }

  function isLastChapter() {
    const rows = getChapterRows();
    if (rows.length < 2) return false; // 目录还没加载全时不要误判“最后一节”
    const idx = getActiveRowIndex();
    return idx >= 0 && idx >= rows.length - 1;
  }

  function pageSignature() {
    const parts = [];
    parts.push(getParam('chapterId'));
    parts.push(getChapterId());
    const tabs = getTabs();
    parts.push(String(tabs.length));
    parts.push(String(getActiveTabIndex()));
    parts.push(activeTabText());
    parts.push(String(getActiveRowIndex()));

    const docs = allDocs();
    for (let i = 0; i < docs.length; i++) {
      try {
        const c = docs[i].querySelector('#cardId');
        if (c) parts.push(String(c.value || c.textContent || '').trim());
      } catch (e) { /* ignore */ }
    }
    return parts.join('|');
  }

  function clickNextTab() {
    const tabs = getTabs();
    const idx = getActiveTabIndex();
    if (idx < 0 || idx >= tabs.length - 1) return false;
    const li = tabs[idx + 1];
    if (!li || !isVisible(li) || !isDocVisible(li.ownerDocument)) return false;
    try {
      const target = li.querySelector('a') || li;
      target.click();
      log('点击顶部标签：' + (li.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 30));
      return true;
    } catch (e) {
      return false;
    }
  }

  function clickNextCard() {
    const docs = allDocs();
    for (let i = 0; i < docs.length; i++) {
      if (!isDocVisible(docs[i])) continue;
      let btn = null;
      try { btn = docs[i].querySelector(SEL.nextCard); } catch (e) { continue; }
      if (!btn || !isVisible(btn)) continue;
      if (btn.disabled || (btn.classList && btn.classList.contains('disabled'))) continue;
      if (btn.style && btn.style.pointerEvents === 'none') continue;
      try {
        btn.click();
        log('点击“下一张卡片/下一节”按钮');
        return true;
      } catch (e) { /* ignore */ }
    }
    return false;
  }

  function clickNextSectionButton() {
    const selectors = SEL.nextSection.split(',').map(function (s) { return s.trim(); });
    const docs = allDocs();
    for (let i = 0; i < docs.length; i++) {
      if (!isDocVisible(docs[i])) continue;
      for (let k = 0; k < selectors.length; k++) {
        let btn = null;
        try { btn = docs[i].querySelector(selectors[k]); } catch (e) { continue; }
        if (!btn || !isVisible(btn)) continue;
        if (btn.disabled || (btn.classList && btn.classList.contains('disabled'))) continue;
        const t = (btn.innerText || btn.textContent || '').trim();
        if (t && !/下一|继续|next/i.test(t)) continue;
        try {
          btn.click();
          log('点击“下一节”按钮：' + (t || selectors[k]));
          return true;
        } catch (e) { /* ignore */ }
      }
    }
    return false;
  }

  function clickNextByText() {
    const docs = allDocs();
    for (let i = 0; i < docs.length; i++) {
      if (!isDocVisible(docs[i])) continue;
      let list = [];
      try { list = docs[i].querySelectorAll('a, button'); } catch (e) { continue; }
      for (let j = 0; j < list.length; j++) {
        const el = list[j];
        if (!isVisible(el) || inNav(el)) continue;
        const t = (el.innerText || el.textContent || '').replace(/\s+/g, '');
        if (!/^(下一节|下一章|下一讲|下一课|继续学习)$/.test(t)) continue;
        if (el.disabled || (el.classList && el.classList.contains('disabled'))) continue;
        try {
          el.click();
          log('点击文字按钮：' + t);
          return true;
        } catch (e) { /* ignore */ }
      }
    }
    return false;
  }

  function callPCountNext() {
    let P = null;
    try { P = pageWin.PCount || (pageWin.top && pageWin.top.PCount); } catch (e) { P = null; }
    if (!P || typeof P.next !== 'function') {
      try { P = window.PCount; } catch (e) { P = null; }
    }
    if (!P || typeof P.next !== 'function') return false;

    let chapterId = '';
    let courseId = '';
    let clazzId = '';
    const docs = allDocs();
    for (let i = 0; i < docs.length; i++) {
      try {
        const c = docs[i].querySelector('#curChapterId');
        const co = docs[i].querySelector('#curCourseId');
        const cl = docs[i].querySelector('#curClazzId');
        if (c && c.value && !chapterId) chapterId = c.value;
        if (co && co.value && !courseId) courseId = co.value;
        if (cl && cl.value && !clazzId) clazzId = cl.value;
      } catch (e) { /* ignore */ }
    }
    chapterId = chapterId || getParam('chapterId');
    courseId = courseId || getParam('courseId');
    clazzId = clazzId || getParam('clazzid');
    if (!chapterId || !courseId || !clazzId) return false;

    const tabs = getTabs();
    try {
      P.next(String(tabs.length), chapterId, courseId, clazzId, '');
      log('调用 PCount.next() 进入下一节');
      return true;
    } catch (e) {
      log('PCount.next() 调用失败：' + (e && e.message ? e.message : e));
      return false;
    }
  }

  function clickNextChapterRow() {
    const rows = getChapterRows();
    if (rows.length < 2) return false;
    const idx = getActiveRowIndex();
    if (idx < 0 || idx >= rows.length - 1) return false;
    const next = rows[idx + 1];
    if (!next) return false;
    try {
      const name = next.querySelector(SEL.chapterName) || next;
      if (name.scrollIntoView) name.scrollIntoView({ block: 'center' });
      name.click();
      log('点击目录下一节：' + (next.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 40));
      return true;
    } catch (e) {
      return false;
    }
  }

  function loadNextChapterUrl() {
    const rows = getChapterRows();
    const idx = getActiveRowIndex();
    if (idx < 0 || idx >= rows.length - 1) return false;
    const next = rows[idx + 1];
    const m = (next && next.id || '').match(/^cur(\d+)/);
    if (!m) return false;
    try {
      const u = new URL(location.href);
      u.searchParams.set('chapterId', m[1]);
      log('目录点击失败，改用 URL 进入下一节：' + m[1]);
      location.href = u.href;
      return true;
    } catch (e) {
      return false;
    }
  }

  function hasVisibleDialog() {
    const docs = allDocs();
    for (let i = 0; i < docs.length; i++) {
      if (!isDocVisible(docs[i])) continue;
      let list = [];
      try { list = docs[i].querySelectorAll('.maskDiv, #workpop, #freezePage2, .popup, .modal, .jobFinishTip'); } catch (e) { continue; }
      for (let j = 0; j < list.length; j++) {
        if (!isVisible(list[j])) continue;
        const t = textOf(list[j]);
        if (!t) continue;
        // 只把“确认/继续/下一节”类弹窗当作跳转进展，避免右下角聊天框之类误判
        if (/是否继续|继续学习|下一节|下一章|进入下一|任务点已完成|确认|提示/.test(t)) return true;
      }
    }
    return false;
  }

  function advance(reason, force) {
    if (advancing) return;
    if (!running && !force) return;
    if (!CONFIG.autoNext && !force) return;
    if (!force && isLastChapter()) {
      setStatus('已经是最后一节，停止自动跳转', 'ok');
      return;
    }
    if (!force && Date.now() - lastAdvanceAt < 2500) return;

    advancing = true;
    const before = pageSignature();
    const why = reason || '空闲';

    (async function () {
      try {
        setStatus('准备跳转（' + why + '）…', 'info');

        // 有多个标签时优先点“下一个标签”，保证一节的多个视频都处理完
        if (clickNextTab()) {
          await sleep(jitter(2000, 0.3));
          if (pageSignature() !== before || hasVisibleDialog()) {
            lastAdvanceAt = Date.now();
            setStatus('已切到下一个标签', 'ok');
            return;
          }
          log('顶部标签点击没有产生变化，尝试“下一张卡片”按钮');
        }

        if (clickNextCard()) {
          await sleep(jitter(2200, 0.3));
          if (pageSignature() !== before || hasVisibleDialog()) {
            lastAdvanceAt = Date.now();
            setStatus('已切到下一张卡片', 'ok');
            return;
          }
          log('“下一张卡片”按钮没有产生变化，尝试下一节');
        }

        if (clickNextSectionButton()) {
          await sleep(jitter(2400, 0.3));
          if (pageSignature() !== before || hasVisibleDialog()) {
            lastAdvanceAt = Date.now();
            setStatus('已进入下一节', 'ok');
            return;
          }
          log('“下一节”按钮没有产生变化，尝试文字按钮');
        }

        if (clickNextByText()) {
          await sleep(jitter(2200, 0.3));
          if (pageSignature() !== before || hasVisibleDialog()) {
            lastAdvanceAt = Date.now();
            setStatus('已进入下一节', 'ok');
            return;
          }
          log('文字“下一节”按钮没有产生变化，尝试 PCount.next');
        }

        if (callPCountNext()) {
          await sleep(jitter(2600, 0.3));
          if (pageSignature() !== before || hasVisibleDialog()) {
            lastAdvanceAt = Date.now();
            setStatus('已进入下一节', 'ok');
            return;
          }
          log('PCount.next 没有产生变化，尝试目录下一节');
        }

        if (clickNextChapterRow()) {
          await sleep(jitter(2600, 0.3));
          if (pageSignature() !== before) {
            lastAdvanceAt = Date.now();
            setStatus('已进入目录下一节', 'ok');
            return;
          }
          log('目录下一节没有产生变化，尝试 URL 跳转');
        }

        if (loadNextChapterUrl()) {
          lastAdvanceAt = Date.now();
          setStatus('正在通过 URL 进入下一节…', 'ok');
          return;
        }

        lastAdvanceAt = Date.now();
        setStatus('未找到可用的下一节入口，请手动点击“下一节”', 'warn');
      } catch (e) {
        log('跳转异常：' + (e && e.message ? e.message : e));
        setStatus('跳转异常，请查看控制台', 'err');
      } finally {
        advancing = false;
        idleAt = 0;
        pageEnteredAt = Date.now();
      }
    })();
  }

  /* ============================== 测验检测 ============================== */

  function findQuizPage() {
    const tabText = activeTabText();
    const tabLooksQuiz = QUIZ_TAB_RE.test(tabText);

    const docs = allDocs();
    for (let i = 0; i < docs.length; i++) {
      let visible = false;
      try { visible = frameChainVisible(docs[i].defaultView); } catch (e) { visible = false; }
      if (!visible) continue;

      let q = null;
      try { q = docs[i].querySelector(SEL.quiz); } catch (e) { q = null; }
      if (!q || !isVisible(q)) continue;
      if (isQuizDone(docs[i])) continue;
      return { doc: docs[i], text: tabText || '测验/作业' };
    }

    if (tabLooksQuiz) {
      const d = topDoc();
      if (!isQuizDone(d)) return { doc: d, text: tabText };
    }
    return null;
  }

  function isQuizDone(doc) {
    if (!doc) return false;
    try {
      if (doc.querySelector('.testTit_status_complete, .result-panel, .score, .finished, .completed')) return true;
      const submit = doc.querySelector('.Zy_bottom input[value="提交"], .Zy_bottom button, .preview_submit, .Btn_cx, .Btn_blue_2, .btn_submit, .Btn_blue_1');
      if (submit && isVisible(submit)) return false;
      const body = (doc.body && doc.body.innerText) || '';
      if (/(提交成功|已完成|本次成绩|得分[:：]?\s*\d|成绩[:：]?\s*\d)/.test(body)) return true;
      if (doc.querySelector('.right_answer, .answer_p, .right-answer, .answerRight, .answer-right, .complete-btn')) return true;
    } catch (e) { /* ignore */ }
    return false;
  }

  /* ============================== 顶层控制器 ============================== */

  function setStatus(text, level) {
    if (!ui.status) return;
    if (ui.status.textContent !== text) ui.status.textContent = text;
    ui.status.setAttribute('data-level', level || 'info');
  }

  function updateStats() {
    if (!ui.stats) return;
    if (Date.now() - lastStatsAt < 2500) return;
    lastStatsAt = Date.now();
    try {
      const media = collectAllMedia();
      const tabs = getTabs();
      const idx = getActiveTabIndex();
      const rows = getChapterRows();
      const rowIdx = getActiveRowIndex();
      let unfinished = 0;
      const docs = allDocs();
      for (let i = 0; i < docs.length; i++) {
        try {
          const list = docs[i].querySelectorAll('.ans-job-icon[aria-label="任务点未完成"]');
          unfinished += list.length;
        } catch (e) { /* ignore */ }
      }
      ui.stats.textContent =
        '视频 ' + media.length +
        ' · 未完成 ' + unfinished +
        ' · 小节 ' + (rowIdx >= 0 ? (rowIdx + 1) : '?') + '/' + (rows.length || '?') +
        ' · 标签 ' + (idx >= 0 ? (idx + 1) : '?') + '/' + (tabs.length || '?');
    } catch (e) { /* ignore */ }
  }

  function onPageChanged(sig) {
    const chapterId = getChapterId();
    const tabText = activeTabText();

    if (chapterId && chapterId !== lastChapterId) {
      lastChapterId = chapterId;
      log('进入章节：' + chapterId);
    }
    if (tabText && tabText !== lastTabText) {
      lastTabText = tabText;
      log('当前标签：' + tabText);
    }

    lastSignature = sig;
    pageEnteredAt = Date.now();
    idleAt = 0;
    remoteMedia.clear();
    remoteReadingBusyAt = 0;
    remoteReadingDoneAt = 0;
    pdfTaskUnfinishedSince = 0;
    pdfDomWaitSince = 0;
    lastPdfNudgeAt = 0;
    lastMediaDoneAt = 0;
    mediaTaskWaitSince = 0;
    pageTaskWaitSince = 0;
    clickedHrefs.clear();
    quizWarnedFor = '';
    setStatus('运行中 · ' + (chapterId ? '章节 ' + chapterId : '等待加载') + (tabText ? ' · ' + tabText : ''), 'info');
    updateStats();
  }

  function tick() {
    if (!running) return;

    if (foregroundPaused && (!CONFIG.requireForeground || !document.hidden)) {
      foregroundPaused = false;
      broadcastToFrames(MSG.RESUME);
      retryAllMedia();
      setStatus('回到前台，继续运行', 'info');
    }
    if (CONFIG.requireForeground && document.hidden) {
      if (!foregroundPaused) {
        foregroundPaused = true;
        broadcastToFrames(MSG.PAUSE);
        pauseAllMedia();
      }
      setStatus('页面在后台，已暂停播放和自动操作', 'warn');
      return;
    }

    try {
      // 先处理弹窗/风控，避免它们挡住后续操作
      const docs = allDocs();
      for (let i = 0; i < docs.length; i++) {
        if (!isDocVisible(docs[i])) continue;
        if (handleDialogs(docs[i])) break;
      }

      // 本地视频/阅读/链接
      for (let i = 0; i < docs.length; i++) {
        let visible = false;
        try { visible = frameChainVisible(docs[i].defaultView); } catch (e) { visible = false; }
        if (!visible) continue;

        const media = collectMediaInDoc(docs[i]);
        for (let j = 0; j < media.length; j++) ensureMedia(media[j]);

        if (CONFIG.autoRead) processReadingDoc(docs[i], false);

        if (CONFIG.autoLink) {
          const links = findHyperlinksInDoc(docs[i]);
          for (let j = 0; j < links.length && j < 3; j++) clickLinkSafely(links[j]);
        }
      }

      const sig = pageSignature();
      if (sig !== lastSignature) {
        onPageChanged(sig);
        return;
      }

      const localMedia = collectAllMedia();
      let localPlaying = false;
      let localHas = localMedia.length > 0;
      let localDone = true;
      for (let i = 0; i < localMedia.length; i++) {
        const v = localMedia[i];
        if (isMediaPlaying(v)) localPlaying = true;
        if (!isMediaDone(v)) localDone = false;
      }

      let remotePending = 0;
      let remotePlaying = false;
      remoteMedia.forEach(function (m, key) {
        if (!m || m.ended) return;
        // 跨域 iframe 每 2 秒会报一次状态；90 秒没消息说明 frame 已经没了，别一直等
        if (Date.now() - (m.at || 0) > 90000) {
          remoteMedia.delete(key);
          return;
        }
        remotePending++;
        if (m.playing) remotePlaying = true;
      });

      const hasMedia = localHas || remotePending > 0;
      const mediaDone = (localHas ? localDone : true) && remotePending === 0;

      if (localPlaying || remotePlaying) {
        idleAt = 0;
        setStatus('视频播放中…', 'info');
        updateStats();
        return;
      }

      // 跨域 pan-yz PDF 正在慢翻，别提前跳下一节
      if (remoteReadingBusyAt && Date.now() - remoteReadingBusyAt < 5000) {
        idleAt = 0;
        setStatus('PDF 文档慢速翻阅中…', 'info');
        updateStats();
        return;
      }

      // PDF 任务点没完成就绝不跳节；同时定时催 PDF frame 继续滚/补发 scroll
      const pdfTask = getPdfTaskState();
      let pdfGiveUp = false;
      if (pdfTask === false) {
        if (!pdfTaskUnfinishedSince) pdfTaskUnfinishedSince = Date.now();
        if (Date.now() - pdfTaskUnfinishedSince < (CONFIG.pdfTaskWaitMs || 25000)) {
          idleAt = 0;
          setStatus('PDF 任务点未完成，继续滚动…', 'warn');
          if (Date.now() - lastPdfNudgeAt > 3000) {
            lastPdfNudgeAt = Date.now();
            broadcastToFrames(MSG.NUDGE_PDF);
          }
          updateStats();
          return;
        }
        pdfGiveUp = true;
        setStatus('PDF 任务点仍未完成，先继续下一节', 'warn');
      } else {
        pdfTaskUnfinishedSince = 0;
      }

      const quiz = findQuizPage();
      if (quiz) {
        if (CONFIG.pauseOnQuiz) {
          if (quizWarnedFor !== quiz.text) {
            quizWarnedFor = quiz.text;
            setStatus('检测到未完成测验/作业，已暂停（面板可关闭“测验暂停”）', 'warn');
          }
          return;
        }
        setStatus('测验/作业页：不自动答题，稍后跳过', 'warn');
      }

      let readingBusy = false;
      if (CONFIG.autoRead) {
        readingBusy = processAllReading();
      }

      // 只要当前有可见 PDF，就必须等文档 frame 自己滚到底并稳定
      if (hasVisiblePdfPane()) {
        const domDone = isPdfDomDone() ||
          (remoteReadingDoneAt > 0 && Date.now() - remoteReadingDoneAt < 60000);
        if (!domDone) {
          if (!pdfDomWaitSince) pdfDomWaitSince = Date.now();
          const limit = pdfTask === true ? 15000 : 30000;
          if (Date.now() - pdfDomWaitSince < limit) readingBusy = true;
          else readingBusy = false;
        } else {
          pdfDomWaitSince = 0;
          readingBusy = false;
        }
      } else {
        pdfDomWaitSince = 0;
      }

      // 任务点超时仍未完成时，不再被 PDF 的 busy 卡住
      if (pdfTask === false && pdfGiveUp) readingBusy = false;

      let linkClicked = false;
      if (CONFIG.autoLink) {
        linkClicked = processAllLinks();
      }

      const readingSignal = hasAnyReadingSignal() ||
        (remoteReadingDoneAt > 0 && Date.now() - remoteReadingDoneAt < 60000);

      if (hasMedia && !mediaDone) {
        idleAt = 0;
        lastMediaDoneAt = 0;
        mediaTaskWaitSince = 0;
        setStatus('等待视频加载/播放…', 'info');
        updateStats();
        return;
      }

      // 视频播完不等于任务点完成：必须等 aria-label / ans-job-finished 变成已完成
      if (hasMedia && mediaDone) {
        if (!lastMediaDoneAt) lastMediaDoneAt = Date.now();
        const mediaTask = getMediaTaskGate(localMedia);
        if (mediaTask === false) {
          if (!mediaTaskWaitSince) mediaTaskWaitSince = Date.now();
          idleAt = 0;
          setStatus('视频已播完，等待任务点标记完成…', 'warn');
          if (Date.now() - mediaTaskWaitSince > 90000) {
            setStatus('视频任务点长时间未完成，已暂停，请手动检查或点“下一节”', 'err');
            stopAuto('视频任务点未完成');
          }
          updateStats();
          return;
        }
        if (mediaTask === null && Date.now() - lastMediaDoneAt < 5000) {
          idleAt = 0;
          setStatus('等待视频任务点状态…', 'info');
          updateStats();
          return;
        }
        mediaTaskWaitSince = 0;
      }

      if (!idleAt) idleAt = Date.now();

      if (hasMedia && mediaDone) {
        setStatus('视频已播完，准备切下一节…', 'ok');
      } else if (readingBusy) {
        idleAt = Date.now(); // 还在翻阅读页，继续等
        setStatus('阅读翻页中…', 'info');
      } else if (readingSignal) {
        setStatus('阅读内容已滚到底，准备切下一节…', 'ok');
      } else if (linkClicked) {
        setStatus('已点击课外链接，准备切下一节…', 'ok');
      } else if (quiz && !CONFIG.pauseOnQuiz) {
        setStatus('测验页不处理，准备跳过…', 'warn');
      } else {
        setStatus('当前标签无视频/阅读任务，等待…', 'info');
      }

      updateStats();

      const sincePage = Date.now() - pageEnteredAt;
      const idleFor = Date.now() - idleAt;

      let need = CONFIG.probeDelay;
      if (hasMedia) need = CONFIG.advanceDelay;
      else if (readingSignal || readingBusy) need = CONFIG.readDelay;
      else if (linkClicked) need = CONFIG.linkDelay;
      else if (quiz) need = CONFIG.quizDelay;

      if (sincePage < 3200) return;
      if (idleFor < need) return;

      // 最后一页：当前页所有任务点都完成才允许跳下一节
      const tabs = getTabs();
      const tabIdx = getActiveTabIndex();
      const isLastTab = tabs.length <= 1 || tabIdx < 0 || tabIdx >= tabs.length - 1;
      if (isLastTab) {
        const pageState = getCurrentPageTaskState();
        if (pageState === false) {
          if (!pageTaskWaitSince) pageTaskWaitSince = Date.now();
          idleAt = 0;
          setStatus('当前页还有任务点未完成，暂不跳下一节', 'warn');
          if (Date.now() - pageTaskWaitSince > 180000) {
            setStatus('当前页任务点长时间未完成，已暂停，请手动处理', 'err');
            stopAuto('当前页任务点未完成');
          }
          updateStats();
          return;
        }
        pageTaskWaitSince = 0;
      }

      advance(hasMedia ? '视频结束' : '当前标签完成');
    } catch (e) {
      log('tick 异常：' + (e && e.stack ? e.stack : e));
    }
  }

  /* ============================== 面板 ============================== */

  const ui = { host: null, status: null, stats: null, pauseBtn: null, body: null, chevron: null };

  function initPanel() {
    if (document.getElementById('cx-auto-host')) return;

    const host = document.createElement('div');
    host.id = 'cx-auto-host';
    host.style.cssText = 'position:fixed!important;right:14px!important;bottom:14px!important;z-index:2147483647!important;';
    const shadow = host.attachShadow({ mode: 'open' });

    shadow.innerHTML = `
      <style>
        :host { all: initial; }
        * { box-sizing: border-box; }
        .panel {
          width: 256px;
          background: rgba(15,23,42,.96);
          color: #e2e8f0;
          border: 1px solid #334155;
          border-radius: 12px;
          box-shadow: 0 12px 30px rgba(0,0,0,.38);
          overflow: hidden;
          font: 12px/1.55 -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif;
          user-select: none;
        }
        .head {
          display: flex; align-items: center; gap: 8px;
          padding: 8px 10px;
          background: linear-gradient(135deg, #0f172a, #1e293b);
          cursor: pointer;
        }
        .dot {
          width: 8px; height: 8px; border-radius: 50%;
          background: #22c55e; box-shadow: 0 0 0 3px rgba(34,197,94,.16);
          flex: 0 0 auto;
        }
        .dot.off { background: #f59e0b; box-shadow: 0 0 0 3px rgba(245,158,11,.16); }
        .title { font-weight: 700; font-size: 12px; letter-spacing: .2px; flex: 1; }
        .chev { opacity: .7; font-size: 12px; }
        .body { padding: 8px 10px 10px; }
        .status {
          min-height: 34px; margin-bottom: 6px;
          color: #cbd5e1; word-break: break-all;
          background: rgba(30,41,59,.7);
          border: 1px solid #334155; border-radius: 8px;
          padding: 6px 8px;
        }
        .status[data-level="ok"] { color: #86efac; border-color: rgba(34,197,94,.35); }
        .status[data-level="warn"] { color: #fcd34d; border-color: rgba(245,158,11,.4); }
        .status[data-level="err"] { color: #fca5a5; border-color: rgba(239,68,68,.4); }
        .stats { color: #94a3b8; font-size: 11px; margin-bottom: 8px; }
        .toggles { display: flex; flex-wrap: wrap; gap: 4px 8px; margin-bottom: 8px; }
        .toggles label {
          display: flex; align-items: center; gap: 3px;
          color: #cbd5e1; font-size: 11px; cursor: pointer;
          white-space: nowrap;
        }
        .toggles input { width: 12px; height: 12px; margin: 0; accent-color: #0ea5e9; }
        .btns { display: flex; gap: 6px; }
        .btns button {
          flex: 1; border: 1px solid #334155; border-radius: 7px;
          background: #1e293b; color: #e2e8f0; padding: 5px 4px;
          font-size: 11px; cursor: pointer;
        }
        .btns button:hover { background: #334155; }
        .btns button.primary { background: #0369a1; border-color: #0ea5e9; }
        .btns button.primary:hover { background: #0284c7; }
        .foot { margin-top: 6px; color: #64748b; font-size: 10px; line-height: 1.4; }
      </style>
      <div class="panel">
        <div class="head" id="head">
          <span class="dot" id="dot"></span>
          <span class="title">超星自动学习</span>
          <span class="chev" id="chev">▾</span>
        </div>
        <div class="body" id="body">
          <div class="status" id="status" data-level="info">初始化…</div>
          <div class="stats" id="stats">视频 0 · 未完成 0</div>
          <div class="toggles">
            <label><input type="checkbox" data-key="seekToEnd">视频跳结尾</label>
            <label><input type="checkbox" data-key="autoNext">自动下一节</label>
            <label><input type="checkbox" data-key="autoRead">阅读滚到底</label>
            <label><input type="checkbox" data-key="autoLink">自动点链接</label>
            <label><input type="checkbox" data-key="mute">静音</label>
            <label><input type="checkbox" data-key="pauseOnQuiz">测验暂停</label>
            <label><input type="checkbox" data-key="humanize">随机节奏</label>
            <label><input type="checkbox" data-key="requireForeground">前台运行</label>
            <label><input type="checkbox" data-key="lowRisk">低风险模式</label>
          </div>
          <div class="btns">
            <button id="pauseBtn" class="primary">暂停</button>
            <button id="nextBtn">下一节</button>
            <button id="probeBtn">探测</button>
          </div>
          <div class="foot">跳到结尾可能被平台判为快进；如进度不记录，请关闭“视频跳结尾”。</div>
        </div>
      </div>`;

    const $ = function (sel) { return shadow.querySelector(sel); };
    ui.host = host;
    ui.status = $('#status');
    ui.stats = $('#stats');
    ui.pauseBtn = $('#pauseBtn');
    ui.body = $('#body');
    ui.chevron = $('#chev');
    ui.dot = $('#dot');

    // 恢复开关
    shadow.querySelectorAll('input[data-key]').forEach(function (cb) {
      const key = cb.getAttribute('data-key');
      cb.checked = !!CONFIG[key];
      cb.addEventListener('change', function () {
        CONFIG[key] = cb.checked;
        if (key === 'lowRisk' && cb.checked) {
          // 低风险模式强制不跳视频结尾
          CONFIG.seekToEnd = false;
          const seek = shadow.querySelector('input[data-key="seekToEnd"]');
          if (seek) seek.checked = false;
        }
        saveConfig();
        if (key === 'mute') {
          const docs = allDocs();
          for (let i = 0; i < docs.length; i++) {
            const list = collectMediaInDoc(docs[i]);
            for (let j = 0; j < list.length; j++) {
              try { list[j].muted = !!CONFIG.mute; } catch (e) { /* ignore */ }
            }
          }
        }
        if (key === 'pauseOnQuiz' && !cb.checked) quizWarnedFor = '';
        log('设置 ' + key + ' = ' + cb.checked);
      });
    });

    $('#head').addEventListener('click', function () {
      const hidden = ui.body.style.display === 'none';
      ui.body.style.display = hidden ? '' : 'none';
      ui.chevron.textContent = hidden ? '▾' : '▸';
    });

    ui.pauseBtn.addEventListener('click', function () {
      running = !running;
      broadcastToFrames(running ? MSG.RESUME : MSG.PAUSE);
      ui.pauseBtn.textContent = running ? '暂停' : '继续';
      ui.dot.classList.toggle('off', !running);
      if (running) {
        pageEnteredAt = Date.now();
        idleAt = 0;
        setStatus('已继续运行', 'info');
      } else {
        setStatus('已暂停', 'warn');
      }
    });

    $('#nextBtn').addEventListener('click', function () {
      if (advancing) return;
      advance('手动', true);
    });

    $('#probeBtn').addEventListener('click', function () {
      dumpInfo();
      setStatus('结构已输出到控制台（F12）', 'info');
    });

    document.documentElement.appendChild(host);
    setStatus('已启动，等待页面加载…', 'info');
  }

  function dumpInfo() {
    const docs = allDocs();
    const info = docs.map(function (d, i) {
      const videos = [];
      try {
        const list = d.querySelectorAll('video, audio');
        for (let j = 0; j < list.length; j++) {
          const v = list[j];
          videos.push({
            tag: v.tagName,
            duration: v.duration,
            currentTime: v.currentTime,
            paused: v.paused,
            ended: v.ended,
            src: String(v.currentSrc || v.src || '').slice(0, 120)
          });
        }
      } catch (e) { /* ignore */ }
      const tabs = [];
      try {
        const list = d.querySelectorAll(SEL.tabs);
        for (let j = 0; j < list.length; j++) tabs.push((list[j].textContent || '').trim().slice(0, 40));
      } catch (e) { /* ignore */ }
      const chapters = [];
      try {
        const list = d.querySelectorAll('#coursetree .posCatalog_select');
        for (let j = 0; j < list.length && j < 8; j++) {
          chapters.push({ id: list[j].id, active: list[j].classList.contains('posCatalog_active'), text: (list[j].textContent || '').trim().slice(0, 30) });
        }
      } catch (e) { /* ignore */ }
      const jobs = [];
      try {
        const list = d.querySelectorAll('.ans-job-icon');
        for (let j = 0; j < list.length && j < 10; j++) jobs.push({ label: list[j].getAttribute('aria-label'), cls: list[j].className });
      } catch (e) { /* ignore */ }

      // 文档阅读器的小滚动条 / range 拖动条，排查“拖不动”时用
      const scrollBars = [];
      try {
        const list = d.querySelectorAll('[role="scrollbar"], input[type="range"], [class*="scroll"], [class*="drag"], [class*="thumb"]');
        for (let j = 0; j < list.length && scrollBars.length < 20; j++) {
          const el = list[j];
          const r = el.getBoundingClientRect();
          if (r.width > 40 || r.height < 8) continue;
          scrollBars.push({
            tag: el.tagName,
            id: el.id || '',
            cls: String(el.className || '').slice(0, 120),
            w: Math.round(r.width),
            h: Math.round(r.height),
            left: Math.round(r.left),
            top: Math.round(r.top)
          });
        }
      } catch (e) { /* ignore */ }

      return {
        index: i,
        href: (function () { try { return d.location.href; } catch (e) { return ''; } })(),
        ready: d.readyState,
        scrollHeight: (function () { try { const se = d.scrollingElement || d.documentElement; return se.scrollHeight; } catch (e) { return 0; } })(),
        clientHeight: (function () { try { const se = d.scrollingElement || d.documentElement; return se.clientHeight; } catch (e) { return 0; } })(),
        videos: videos,
        tabs: tabs,
        chapters: chapters,
        jobs: jobs,
        scrollBars: scrollBars,
        hasHyperlink: !!d.querySelector('#hyperlink'),
        hasRead: !!d.querySelector(SEL.reading)
      };
    });
    log('页面结构：');
    try { console.log(info); } catch (e) { /* ignore */ }
    try { console.table(info.map(function (x) { return { index: x.index, href: x.href, videos: x.videos.length, tabs: x.tabs.length, jobs: x.jobs.length }; })); } catch (e) { /* ignore */ }
    return info;
  }

  /* ============================== 跨域消息 ============================== */

  function onMessage(e) {
    const d = e && e.data;
    if (!d || d.__cxAuto !== true) return;

    if (d.type === MSG.GESTURE) {
      showGestureTip();
      return;
    }
    if (d.type === MSG.STOPPED) {
      stopAuto('iframe：' + (d.reason || 'iframe 已暂停'));
      return;
    }

    // 顶层自己发的消息不用记；同源 iframe 顶层本来就能直接看到 video，也不用记。
    // 只有跨域 iframe（读不到 document）才依赖 postMessage。
    if (!e || e.source === window) return;
    try { if (e.source && e.source.document) return; } catch (err) { /* 跨域，需要保留 */ }

    if (d.type === MSG.READING_BUSY) {
      remoteReadingBusyAt = Date.now();
      remoteReadingDoneAt = 0;
      return;
    }
    if (d.type === MSG.READING_DONE) {
      remoteReadingDoneAt = Date.now();
      remoteReadingBusyAt = 0;
      log('跨域 PDF 已阅读到底');
      return;
    }

    const id = String(d.id || '');
    const now = Date.now();

    if (d.type === MSG.MEDIA_FOUND) {
      remoteMedia.set(id, { ended: false, playing: true, at: now });
      log('收到跨域视频报告：' + (d.href || '').slice(0, 80));
    } else if (d.type === MSG.MEDIA_STATE) {
      remoteMedia.set(id, { ended: !!d.ended, playing: !!d.playing, at: now });
    } else if (d.type === MSG.MEDIA_ENDED) {
      remoteMedia.set(id, { ended: true, playing: false, at: now });
      log('跨域视频播放完毕' + (d.failed ? '（加载失败跳过）' : ''));
    }
  }

  function showGestureTip() {
    if (gestureTipShown || !isTopFrame()) return;
    gestureTipShown = true;
    try {
      const tip = document.createElement('div');
      tip.id = 'cx-auto-gesture-tip';
      tip.textContent = '浏览器拦截了自动播放，请点击页面任意位置继续';
      tip.style.cssText = 'position:fixed;left:50%;top:18px;transform:translateX(-50%);z-index:2147483646;' +
        'background:#f59e0b;color:#111827;padding:8px 14px;border-radius:999px;font:13px/1.4 sans-serif;' +
        'box-shadow:0 6px 20px rgba(0,0,0,.25);cursor:pointer;';
      tip.addEventListener('click', function () {
        retryAllMedia();
        broadcastToFrames(MSG.RETRY_PLAY);
        tip.remove();
      });
      document.documentElement.appendChild(tip);
      setTimeout(function () { try { tip.remove(); } catch (e) { /* ignore */ } }, 12000);
    } catch (e) { /* ignore */ }
  }

  /* ============================== 启动 ============================== */

  function startFrameWorker() {
    // 自己文档里的视频
    const scan = function () {
      if (!running) return;
      // iframe 里也可能弹“继续学习/防挂机”，每个 frame 自己处理
      try { handleDialogs(document); } catch (e) { /* ignore */ }

      const docs = allDocs();
      for (let i = 0; i < docs.length; i++) {
        let visible = false;
        try { visible = frameChainVisible(docs[i].defaultView); } catch (e) { visible = false; }
        if (!visible) continue;
        const media = collectMediaInDoc(docs[i]);
        for (let j = 0; j < media.length; j++) ensureMedia(media[j]);
      }
    };

    scan();
    setInterval(scan, 1500);

    // PDF / 文档阅读器：慢速滚动，每步补发 scroll
    const pdfLike = isPdfLikePage();
    if (pdfLike) {
      startPdfSlowScroll();
    } else {
      // 普通阅读页（含 readsvr）
      setInterval(function () {
        if (!running || !CONFIG.autoRead) return;
        processReadingDoc(document, false);
      }, 2200);
    }

    // 链接任务点
    setInterval(function () {
      if (!running || !CONFIG.autoLink) return;
      const links = findHyperlinksInDoc(document);
      for (let i = 0; i < links.length && i < 2; i++) clickLinkSafely(links[i]);
    }, 2500);

    // 顶层面板/提示发来的控制消息
    window.addEventListener('message', function (e) {
      const d = e && e.data;
      if (!d || d.__cxAuto !== true) return;
      if (d.type === MSG.PAUSE) {
        pausedByMessage = true;
        running = false;
        pauseAllMedia();
        broadcastToFrames(MSG.PAUSE);
      } else if (d.type === MSG.RESUME) {
        pausedByMessage = false;
        running = true;
        retryAllMedia();
        broadcastToFrames(MSG.RESUME);
      } else if (d.type === MSG.RETRY_PLAY) {
        retryAllMedia();
        broadcastToFrames(MSG.RETRY_PLAY);
      } else if (d.type === MSG.NUDGE_PDF) {
        window.__cxPdfNudge = true;
        broadcastToFrames(MSG.NUDGE_PDF);
      }
    });

    // 用户点一下页面后，重试被拦截的播放
    document.addEventListener('pointerdown', retryAllMedia, true);
    document.addEventListener('keydown', retryAllMedia, true);
    window.addEventListener('visibilitychange', function () {
      if (CONFIG.requireForeground) {
        if (document.hidden) {
          running = false;
          pauseAllMedia();
        } else {
          if (!pausedByMessage) {
            running = true;
            retryAllMedia();
          }
        }
      } else {
        retryAllMedia();
      }
    });

    postToTop(MSG.FRAME_READY, { href: location.href });
  }

  function startTopController() {
    startFrameWorker();
    initPanel();

    window.addEventListener('message', onMessage);

    document.addEventListener('visibilitychange', function () {
      if (!CONFIG.requireForeground) return;
      if (document.hidden) {
        if (!running) return;
        foregroundPaused = true;
        broadcastToFrames(MSG.PAUSE);
        pauseAllMedia();
        setStatus('页面在后台，已暂停播放和自动操作', 'warn');
      } else if (foregroundPaused) {
        foregroundPaused = false;
        if (!running) return;
        broadcastToFrames(MSG.RESUME);
        retryAllMedia();
        setStatus('回到前台，继续运行', 'info');
      }
    });

    // 顶层也定期扫一遍（覆盖同源嵌套 iframe）
    setInterval(function () {
      if (!running) return;
      try { tick(); } catch (e) { log('主循环异常：' + (e && e.stack ? e.stack : e)); }
    }, 1000);

    // 首次延迟，给页面加载留时间
    setTimeout(function () {
      try {
        const sig = pageSignature();
        onPageChanged(sig);
        tick();
      } catch (e) { log('初始化失败：' + (e && e.stack ? e.stack : e)); }
    }, 1200);

    log('顶层控制器已启动');
  }

  // 只处理学习相关页面，避免在登录页/个人空间乱跑
  const KNOWN_PATH = /\/mycourse\/studentstudy|\/knowledge\/cards|\/ananas\/modules\/|\/readsvr\/book\/mooc|\/panView|\/pan\/|\/pdf\/|\/pdfjs\/|\/book\/mooc|\/screen\/v2\//i.test(location.pathname);
  if (!KNOWN_PATH) return;

  loadConfig();

  const isStudyPath = /\/mycourse\/studentstudy/i.test(location.pathname);
  const isSubPath = /\/knowledge\/cards|\/ananas\/modules\/|\/readsvr\/book\/mooc|\/panView|\/pan\/|\/pdf\//i.test(location.pathname);
  if (isStudyPath && (isTopFrame() || !isSubPath)) {
    startTopController();
  } else {
    startFrameWorker();
  }
})();
