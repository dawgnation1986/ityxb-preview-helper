// ==UserScript==
// @name         传智预习助手
// @namespace    local.ityxb.helper
// @version      0.1.9
// @description  传智高校学习平台预习页：视频加速/静音/自动播放、自动切换下一节、习题自动作答
// @match        https://stu.ityxb.com/*
// @match        https://*.ityxb.com/*
// @run-at       document-idle
// @grant        none
// ==/UserScript==

/*
 * 传智预习助手 v0.1.9
 * 单文件、无外部依赖。只做三件事：
 *   1. 视频：静音、倍速、自动播放、切后台续播
 *   2. 目录：看完自动点下一个未完成的小节 / 习题
 *   3. 习题：调 OpenAI 兼容接口作答，自动点选项并提交
 * 不代替学习，不绕过考试，仅减少重复点击。
 */
(function () {
  'use strict';

  try {
    if (window.__cxbHelperLoaded) return;
    window.__cxbHelperLoaded = true;
  } catch (e) {
    // 忽略
  }

  // ---------------- 常量 ----------------

  var CFG_KEY = 'cxb_helper_cfg_v1';
  var UI_KEY = 'cxb_helper_ui_v1';
  var BANK_KEY = 'cxb_bank_v1';
  var RATES = [1, 1.25, 1.5, 2, 2.5, 3, 4, 8, 16];
  var TICK_MS = 1500;
  var MAX_LOG_LINES = 200;

  var DEFAULT_CFG = {
    autoPlay: true,      // 自动播放
    mute: true,          // 静音
    bgKeep: true,        // 切后台保持播放
    rate: 2,             // 倍速
    autoNext: true,      // 看完自动下一节
    autoQuiz: true,      // 自动答题
    quizDelay: 1.5,      // 答题操作间隔（秒）
    apiBase: 'https://api.openai.com/v1',
    apiKey: '',
    model: 'gpt-4o-mini'
  };

  // ---------------- 状态 ----------------

  var state = {
    running: false,
    busy: false,
    timer: 0,
    cfg: null,
    ui: { x: 0, y: 0, open: false },
    kind: 'unknown',
    bank: {},
    lastHref: '',
    video: null,
    lastLogMsg: '',
    lastLogAt: 0,
    lastResumeAt: 0,
    resumeCount: 0,
    lastItemTitle: '',
    lastItemNorm: '',
    lastItemAt: 0,
    nextClickCount: 0,
    quizSig: '',
    quizStuckAt: 0,
    endedAt: 0,
    fillCount: 0,
    fillRate: 0,
    fillItem: '',
    quizTries: 0,
    answering: false,
    lastAnswerAt: 0,
    visShield: false,
    lastPlayClick: 0,
    nativeHidden: null,
    nativeVisState: null
  };

  // ---------------- 工具 ----------------

  function errMsg(e) {
    try {
      return (e && e.message) ? e.message : String(e);
    } catch (x) {
      return '未知错误';
    }
  }

  function pad2(n) {
    return n < 10 ? '0' + n : '' + n;
  }

  function hhmmss(ts) {
    var d = new Date(ts);
    return pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
  }

  function sleep(ms) {
    return new Promise(function (r) {
      setTimeout(r, ms);
    });
  }

  function text(el) {
    if (!el) return '';
    try {
      return String(el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
    } catch (e) {
      return '';
    }
  }

  function $(sel, root) {
    try {
      return (root || document).querySelector(sel);
    } catch (e) {
      return null;
    }
  }

  function $$(sel, root) {
    try {
      return Array.prototype.slice.call((root || document).querySelectorAll(sel));
    } catch (e) {
      return [];
    }
  }

  function hash(str) {
    var h = 5381;
    for (var i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) | 0;
    return 'k' + (h >>> 0).toString(36);
  }

  // 写日志：控制台 + 面板，最多 200 行
  function log(msg, force) {
    var now = Date.now();
    var t = String(msg);
    if (!force && t === state.lastLogMsg && now - state.lastLogAt < 3000) return;
    state.lastLogMsg = t;
    state.lastLogAt = now;
    try {
      console.log('[传智预习助手]', t);
    } catch (e) {
      // 忽略
    }
    var box = document.getElementById('cxb-log');
    if (!box) return;
    try {
      var line = document.createElement('div');
      line.className = 'cxb-line';
      line.textContent = '[' + hhmmss(now) + '] ' + t;
      box.appendChild(line);
      while (box.childNodes.length > MAX_LOG_LINES) box.removeChild(box.firstChild);
      box.scrollTop = box.scrollHeight;
    } catch (e) {
      // 忽略
    }
  }

  function toast(msg) {
    try {
      var el = document.getElementById('cxb-toast');
      if (!el) {
        el = document.createElement('div');
        el.id = 'cxb-toast';
        document.body.appendChild(el);
      }
      el.textContent = String(msg);
      el.className = 'cxb-toast-show';
      clearTimeout(toast._t);
      toast._t = setTimeout(function () {
        el.className = '';
      }, 1600);
    } catch (e) {
      // 忽略
    }
  }

  // ---------------- 配置 ----------------

  function loadCfg() {
    var cfg = {};
    var k;
    for (k in DEFAULT_CFG) {
      if (Object.prototype.hasOwnProperty.call(DEFAULT_CFG, k)) cfg[k] = DEFAULT_CFG[k];
    }
    try {
      var raw = localStorage.getItem(CFG_KEY);
      if (raw) {
        var o = JSON.parse(raw) || {};
        ['autoPlay', 'mute', 'bgKeep', 'autoNext', 'autoQuiz'].forEach(function (f) {
          if (typeof o[f] === 'boolean') cfg[f] = o[f];
        });
        var r = Number(o.rate);
        if (RATES.indexOf(r) >= 0) cfg.rate = r;
        var qd = Number(o.quizDelay);
        if (isFinite(qd)) cfg.quizDelay = Math.min(30, Math.max(0.3, qd));
        if (typeof o.apiBase === 'string' && o.apiBase) cfg.apiBase = o.apiBase;
        if (typeof o.apiKey === 'string') cfg.apiKey = o.apiKey;
        if (typeof o.model === 'string' && o.model) cfg.model = o.model;
      }
    } catch (e) {
      // 忽略
    }
    return cfg;
  }

  function saveCfg() {
    try {
      localStorage.setItem(CFG_KEY, JSON.stringify(state.cfg));
    } catch (e) {
      log('保存配置失败：' + errMsg(e), true);
    }
  }

  function loadBank() {
    try {
      var raw = localStorage.getItem(BANK_KEY);
      var o = raw ? JSON.parse(raw) : {};
      return (o && typeof o === 'object') ? o : {};
    } catch (e) {
      return {};
    }
  }

  function saveBank() {
    try {
      localStorage.setItem(BANK_KEY, JSON.stringify(state.bank));
    } catch (e) {
      // 忽略
    }
  }

  function loadUI() {
    try {
      var raw = localStorage.getItem(UI_KEY);
      if (!raw) return null;
      var o = JSON.parse(raw);
      if (!o || !isFinite(Number(o.x)) || !isFinite(Number(o.y))) return null;
      return { x: Number(o.x), y: Number(o.y), open: o.open === true };
    } catch (e) {
      return null;
    }
  }

  function saveUI() {
    try {
      localStorage.setItem(UI_KEY, JSON.stringify({
        x: Math.round(state.ui.x),
        y: Math.round(state.ui.y),
        open: !!state.ui.open
      }));
    } catch (e) {
      // 忽略
    }
  }

  // ---------------- 视频 ----------------

  function findVideos() {
    var out = [];
    $$('video').forEach(function (v) {
      if (out.indexOf(v) < 0) out.push(v);
    });
    return out;
  }

  // 真的“摆在屏幕上看得见”：切页后旧模块常被隐藏但仍留在 DOM 里
  function isReallyVisible(el) {
    if (!el) return false;
    try {
      var r = el.getBoundingClientRect();
      if (!r || r.width < 4 || r.height < 4) return false;
      var vh = window.innerHeight || document.documentElement.clientHeight || 0;
      var vw = window.innerWidth || document.documentElement.clientWidth || 0;
      if (vh && vw && (r.bottom <= 0 || r.right <= 0 || r.top >= vh || r.left >= vw)) return false;
      var cs = window.getComputedStyle(el);
      if (cs) {
        if (cs.display === 'none' || cs.visibility === 'hidden') return false;
        if (Number(cs.opacity) < 0.05) return false;
      }
      return true;
    } catch (e) {
      return false;
    }
  }

  function pickVideo() {
    var list = findVideos();
    if (!list.length) return null;
    // 优先挑真正显示出来的视频，避免选中切页后残留的隐藏 video
    var shown = list.filter(function (v) {
      return isReallyVisible(v);
    });
    if (shown.length) list = shown;
    var best = null;
    var bestA = -1;
    list.forEach(function (v) {
      var a = 0;
      try {
        a = (v.duration || 0) * (v.offsetWidth || 1);
      } catch (e) {
        a = 0;
      }
      if (a > bestA) {
        bestA = a;
        best = v;
      }
    });
    return best;
  }

  function isVisible(el) {
    if (!el) return false;
    try {
      var r = el.getBoundingClientRect();
      return !!(r && r.width > 0 && r.height > 0);
    } catch (e) {
      return false;
    }
  }

  function clickEl(el) {
    if (!el) return false;
    try {
      el.click();
      return true;
    } catch (e) {
      try {
        el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        return true;
      } catch (e2) {
        return false;
      }
    }
  }

  // 找播放按钮：播放器是 ckplayer 套壳，先把常见的大播放按钮都列上
  function clickPlayButton() {
    if (Date.now() - state.lastPlayClick < 2500) return false;
    var sels = ['.ckplayer .play-btn', '.play-btn', '.vjs-big-play-button', '.prism-big-play-btn',
      '#player .play', '.video-playing-box .play-icon', '[class*="big-play"]'];
    for (var i = 0; i < sels.length; i++) {
      var el = $(sels[i]);
      if (el && isVisible(el)) {
        if (clickEl(el)) {
          state.lastPlayClick = Date.now();
          log('点击播放按钮：' + sels[i]);
          return true;
        }
      }
    }
    return false;
  }

  // 希望播的倍速：补进度期间固定 1 倍速，平时用配置里的倍速
  function wantRate() {
    return state.fillRate > 0 ? state.fillRate : state.cfg.rate;
  }

  // 开始补进度：锁定 1 倍速，并记住是哪一项
  function startFill(v) {
    state.fillRate = 1;
    state.fillItem = normTitle(currentTitle());
    if (v) {
      try {
        v.playbackRate = 1;
      } catch (e) {
        // 忽略
      }
    }
  }

  // 解除补进度锁定，恢复配置倍速（切项 / 改配置时都要调，否则一直卡在 1 倍速）
  function clearFill() {
    state.fillRate = 0;
    state.fillItem = '';
    state.fillCount = 0;
  }

  // 兜底：直接点视频正中间那个大播放按钮（各播放器 class 五花八门，按坐标点最稳）
  function clickPlayOverlay(v) {
    if (!v || !isReallyVisible(v)) return false;
    if (Date.now() - state.lastPlayClick < 2500) return false;
    try {
      var r = v.getBoundingClientRect();
      var el = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      if (!el) return false;
      var target = el;
      for (var i = 0; i < 3 && target.parentElement; i++) {
        if (/play|btn|icon|mask|video/i.test(String(target.className || ''))) break;
        target = target.parentElement;
      }
      state.lastPlayClick = Date.now();
      clickEl(target);
      log('点击播放器中央按钮');
      return true;
    } catch (e) {
      return false;
    }
  }

  function tryPlay(v) {
    if (!v) return false;
    if (state.cfg.mute) {
      try {
        v.muted = true;
        v.volume = 0;
      } catch (e) {
        // 忽略
      }
    }
    try {
      v.playbackRate = wantRate();
    } catch (e) {
      // 忽略
    }
    var p = null;
    try {
      p = v.play();
    } catch (e) {
      p = null;
    }
    if (p && typeof p.then === 'function') {
      p.then(function () {
        // 播放成功
      }, function () {
        if (!clickPlayButton()) clickPlayOverlay(v);
      });
    }
    return true;
  }

  // 视频被平台暂停时自动续播（切后台/失焦时最常发生）
  // 视频是否真的播到结尾：duration 未知或 currentTime 差得多，都不能算“看完”
  function videoReallyEnded(v) {
    try {
      var d = Number(v.duration);
      var t = Number(v.currentTime);
      if (!isFinite(d) || d <= 0) return false;
      return t >= d - 2.5;
    } catch (e) {
      return false;
    }
  }

  function hookResume(v) {
    if (!v || v.__cxbHooked) return;
    v.__cxbHooked = true;
    v.addEventListener('pause', function () {
      if (!state.running || !state.cfg.autoPlay) return;
      if (v.ended) return; // 播完不是“被暂停”，交给 next 逻辑
      if (v.__cxbManual) return; // 用户手动点暂停不抢
      var away = true;
      try {
        away = document.__cxbNativeHidden.call(document) || !document.hasFocus();
      } catch (e) {
        away = true;
      }
      if (!away) return;
      var now = Date.now();
      if (now - state.lastResumeAt < 800) return;
      state.lastResumeAt = now;
      state.resumeCount += 1;
      if (state.resumeCount <= 3 || state.resumeCount % 10 === 0) {
        log('视频被暂停（已离开页面），自动续播（第 ' + state.resumeCount + ' 次）');
      }
      tryPlay(v);
    });
    // 平台会把倍速改回 1，改了立刻纠正（补进度期间保持 1 倍速）
    v.addEventListener('ratechange', function () {
      if (!state.running) return;
      if (Math.abs((v.playbackRate || 1) - wantRate()) > 0.01) {
        try {
          v.playbackRate = wantRate();
        } catch (e) {
          // 忽略
        }
      }
    });
    v.addEventListener('ended', function () {
      if (!videoReallyEnded(v)) {
        log('视频提前触发了结束（进度未到末尾），先不切换', true);
        return;
      }
      log('视频播放结束', true);
      if (!state.running || !state.cfg.autoNext) return;
      setTimeout(function () {
        ensureProgressThenAdvance(v, '视频已结束');
      }, 800);
    });
  }

  function setupVideo(v) {
    state.video = v;
    hookResume(v);
    if (state.cfg.mute) {
      try {
        v.muted = true;
        v.volume = 0;
      } catch (e) {
        // 忽略
      }
    }
    try {
      if (Math.abs((v.playbackRate || 1) - wantRate()) > 0.01) v.playbackRate = wantRate();
    } catch (e) {
      // 忽略
    }
    if (state.cfg.autoPlay && v.paused) tryPlay(v);
  }

  // 伪装页面可见，避免平台因切后台暂停视频
  function enableVisShield() {
    if (state.visShield) return;
    try {
      if (!state.nativeHidden) {
        state.nativeHidden = Object.getOwnPropertyDescriptor(Document.prototype, 'hidden').get;
        state.nativeVisState = Object.getOwnPropertyDescriptor(Document.prototype, 'visibilityState').get;
      }
      Object.defineProperty(document, 'hidden', { get: function () { return false; }, configurable: true });
      Object.defineProperty(document, 'visibilityState', { get: function () { return 'visible'; }, configurable: true });
      state.visShield = true;
    } catch (e) {
      // 忽略
    }
  }

  function disableVisShield() {
    if (!state.visShield) return;
    try {
      delete document.hidden;
      delete document.visibilityState;
    } catch (e) {
      // 忽略
    }
    state.visShield = false;
  }

  // ---------------- 目录 ----------------

  // 真实结构：.chapter-item-box（章节，含 .chapter-text）> .points-box > .point-item-box（知识点/习题）
  // 只取 .point-item-box 这一层，否则会把整章的文字当成一项
  function dirItems() {
    var leaves = $$('.point-item-box');
    if (leaves.length) return leaves;
    // 兜底：老结构
    return $$('.chapter-item-box').filter(function (el) {
      if (!/\d{1,3}\s*%/.test(text(el))) return false;
      return $$('.chapter-item-box', el).length === 0;
    });
  }

  // 去掉时长（05:22）、百分比、空白，便于和顶部标题模糊匹配
  function normTitle(s) {
    return String(s || '')
      .replace(/[（(][^）)]*[）)]/g, '')
      .replace(/\d{1,3}\s*%/g, '')
      .replace(/\s+/g, '')
      .trim();
  }

  // 每项标题与进度：标题优先取 .point-text 的 title 属性（不带时长）
  function itemInfo(el) {
    var t = text(el);
    var nameEl = $('.point-text', el) || $('.chapter-text', el);
    var raw = '';
    if (nameEl) raw = nameEl.getAttribute('title') || text(nameEl);
    if (!raw) raw = t.replace(/\d{1,3}\s*%/g, '').trim();
    var pEl = $('.point-progress-box', el);
    var pm = (pEl ? text(pEl) : t).match(/(\d{1,3})\s*%/);
    return {
      title: raw.trim(),
      norm: normTitle(raw),
      percent: pm ? Number(pm[1]) : null,
      text: t,
      isQuiz: !!$('.point-topic-box', el) || /习题/.test(raw)
    };
  }

  function currentTitle() {
    var h = $('.preview_play-header') || $('.video-play-box');
    return text(h).slice(0, 60);
  }

  // 找下一个未完成项：只在叶子项里找当前项之后第一个没到 100% 的，没有则从头找
  function findNextItem() {
    var items = dirItems();
    if (!items.length) return null;
    var curIdx = -1;
    var cur = normTitle(currentTitle());
    var i;
    // 正在播放的项有 playing-status 标记，优先用它
    for (i = 0; i < items.length; i++) {
      if ($('.playing-status', items[i])) {
        curIdx = i;
        break;
      }
    }
    if (curIdx < 0) {
      for (i = 0; i < items.length; i++) {
        var info0 = itemInfo(items[i]);
        if (cur && info0.norm && cur.indexOf(info0.norm) >= 0) {
          curIdx = i;
          break;
        }
      }
    }
    var pick = function (el) {
      var it = itemInfo(el);
      // 选中的就是当前正打开的那一项，点了也没用
      if (cur && it.norm && cur.indexOf(it.norm) >= 0) return false;
      if ($('.playing-status', el)) return false;
      return it.percent === null || it.percent < 100;
    };
    for (var j = curIdx + 1; j < items.length; j++) {
      if (pick(items[j])) return items[j];
    }
    for (var k = 0; k < items.length; k++) {
      if (k === curIdx) continue;
      if (pick(items[k])) return items[k];
    }
    return null;
  }

  function gotoNextItem(reason) {
    var el = findNextItem();
    if (!el) {
      log('目录里已经没有未完成的小节了', true);
      return false;
    }
    var info = itemInfo(el);
    // 同一项刚点过就别重复点，避免视频反复重播
    if (info.norm === state.lastItemNorm && Date.now() - state.lastItemAt < 15000) {
      log('“' + info.title + '”刚点过还没生效，等页面加载', true);
      return false;
    }
    state.nextClickCount += 1;
    state.lastItemTitle = info.title;
    state.lastItemNorm = info.norm;
    state.lastItemAt = Date.now();
    clearFill();
    state.endedAt = 0;
    // 点击目标优先 .point-info-box（Vue 的点击事件挂在这一层），只点一次
    var target = $('.point-info-box', el) || el;
    clickEl(target);
    log('切换到下一项：' + info.title + (reason ? '（' + reason + '）' : ''), true);
    return true;
  }

  // ---------------- 习题 ----------------

  // 只认「真正显示出来」的习题容器：切到视频后旧习题 DOM 常被隐藏但仍留在页面里
  function quizRoot() {
    var cands = ['.answer-questions-box', '.questions-lists-box', '.question-info-box'];
    for (var i = 0; i < cands.length; i++) {
      var el = $(cands[i]);
      if (el && isReallyVisible(el)) return el;
    }
    return null;
  }

  function readQuestion() {
    var root = quizRoot();
    if (!root) return null;
    var titleEl = $('.question-title-text', root) || $('.question-title-box', root);
    var stem = text(titleEl);
    if (!stem) return null;
    var typeText = text($('.questions-type-title', root)) || '';
    var numText = text($('.question-num', root));
    var opts = $$('.question-option-item', root).map(function (el) {
      return text(el);
    }).filter(Boolean);
    var type = 'unknown';
    if (/单选/.test(typeText)) type = 'single';
    else if (/多选/.test(typeText)) type = 'multi';
    else if (/判断/.test(typeText)) type = 'judge';
    else if (/填空/.test(typeText)) type = 'blank';
    else if (/简答|问答/.test(typeText)) type = 'essay';
    else if (/编程/.test(typeText)) type = 'code';
    // 判断题常把选项写成 A、对 B、错，按选项内容兜底
    if (type === 'unknown' && opts.length === 2 && /对|错|正确|错误|是|否/.test(opts.join(''))) type = 'judge';
    if (type === 'unknown' && opts.length) type = 'single';
    return {
      type: type,
      typeText: typeText.replace(/[：:]\s*$/, ''),
      num: numText,
      stem: stem,
      options: opts,
      sig: hash(type + '|' + stem + '|' + opts.join('|'))
    };
  }

  // 调 OpenAI 兼容接口拿答案
  async function askAI(q) {
    var cfg = state.cfg;
    if (!cfg.apiKey) throw new Error('还没填 API Key');
    var optLines = q.options.map(function (o, i) {
      return String.fromCharCode(65 + i) + '、' + o;
    }).join('\n');
    var sys = q.type === 'code'
      ? '你是编程题解答助手。只输出严格 JSON：{"answer":"完整可运行的代码"}，不要 markdown 围栏，不要解释'
      : '你是课程习题作答助手。只输出严格 JSON，不要 markdown。' +
        '格式：{"answer":"A"}（单选/判断）或 {"answer":"AB"}（多选）或 {"answer":"答案文字"}（填空/简答）';
    var user = '题型：' + (q.typeText || q.type) + '\n题干：' + q.stem +
      (optLines ? '\n选项：\n' + optLines : '') +
      (q.type === 'code' ? '\n请给出可直接提交的完整代码。' : '\n请给出正确答案。多选按字母顺序拼接，判断题用“对/错”。');
    var body = {
      model: cfg.model,
      temperature: 0.2,
      messages: [
        { role: 'system', content: sys },
        { role: 'user', content: user }
      ]
    };
    var url = String(cfg.apiBase || '').replace(/\/+$/, '') + '/chat/completions';
    var res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + cfg.apiKey
      },
      body: JSON.stringify(body)
    });
    if (!res.ok) throw new Error('接口返回 ' + res.status);
    var data = await res.json();
    var content = '';
    try {
      content = data.choices[0].message.content || '';
    } catch (e) {
      throw new Error('返回结构异常');
    }
    var jsonText = content.trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
    var obj = null;
    try {
      obj = JSON.parse(jsonText);
    } catch (e) {
      var m = jsonText.match(/\{[\s\S]*\}/);
      if (m) {
        try {
          obj = JSON.parse(m[0]);
        } catch (e2) {
          obj = null;
        }
      }
    }
    if (!obj && jsonText) obj = { answer: jsonText };
    if (!obj || obj.answer === undefined || obj.answer === null) throw new Error('模型没有给出答案');
    return String(obj.answer);
  }

  function optionEls(root) {
    return $$('.question-option-item', root || quizRoot());
  }

  function clickOptionByIndex(idx) {
    var els = optionEls();
    if (!els[idx]) return false;
    var el = els[idx];
    // 先点原生 input，避免多选时点两次把勾选又取消掉
    var inp = el.querySelector('input[type="radio"],input[type="checkbox"]');
    if (inp) {
      try {
        if (!inp.checked) inp.click();
      } catch (e) {
        // 忽略
      }
      if (inp.checked) return true;
    }
    var target = $('.el-radio', el) || $('.el-checkbox', el) || $('label', el) || el;
    clickEl(target);
    if (isChecked(el)) return true;
    if (target !== el) clickEl(el);
    return true;
  }

  function isChecked(el) {
    try {
      var inp = el.querySelector('input[type="radio"],input[type="checkbox"]');
      if (inp) return !!inp.checked;
      var cls = el.className || '';
      return /is-checked|checked/i.test(cls);
    } catch (e) {
      return false;
    }
  }

  // 把代码写进页面上的编辑器（Ace / CodeMirror / Monaco / KindEditor / textarea 兜底）
  function stripFence(s) {
    return String(s).replace(/^```[a-zA-Z0-9]*\s*/,'').replace(/```\s*$/,'').trim();
  }

  function writeCode(code) {
    var src = stripFence(code);
    // Ace（传智编程题主用）
    var aceEl = $('.ace_editor') || $('[class*="ace_editor"]') || $('#ace-editor');
    if (aceEl) {
      try {
        var ed = null;
        if (window.ace && typeof window.ace.edit === 'function') ed = window.ace.edit(aceEl);
        else if (aceEl.env && aceEl.env.editor) ed = aceEl.env.editor;
        if (ed && typeof ed.setValue === 'function') {
          ed.setValue(src, -1);
          if (typeof ed.clearSelection === 'function') ed.clearSelection();
          if (typeof ed.navigateFileEnd === 'function') ed.navigateFileEnd();
          return 'Ace 编辑器';
        }
      } catch (e) {
        // 继续尝试其它编辑器
      }
    }
    // CodeMirror
    var cmEl = $('.CodeMirror');
    if (cmEl && cmEl.CodeMirror) {
      try {
        cmEl.CodeMirror.setValue(src);
        return 'CodeMirror';
      } catch (e) {
        // 忽略
      }
    }
    // Monaco
    try {
      if (window.monaco && window.monaco.editor && window.monaco.editor.getModels) {
        var models = window.monaco.editor.getModels();
        if (models && models.length) {
          models[0].setValue(src);
          return 'Monaco';
        }
      }
    } catch (e) {
      // 忽略
    }
    // KindEditor：内容在 iframe 里
    var ke = $('.ke-edit-iframe') || $('.ke-edit iframe');
    if (ke) {
      try {
        var kd = ke.contentDocument;
        if (kd && kd.body) {
          kd.body.textContent = src;
          return 'KindEditor';
        }
      } catch (e) {
        // 忽略
      }
    }
    // 纯文本域兜底
    var tas = $$('textarea');
    for (var i = 0; i < tas.length; i++) {
      var ta = tas[i];
      if (!isVisible(ta)) continue;
      ta.value = src;
      try {
        ta.dispatchEvent(new Event('input', { bubbles: true }));
        ta.dispatchEvent(new Event('change', { bubbles: true }));
      } catch (e) {
        // 忽略
      }
      return '文本框';
    }
    return '';
  }

  // 把模型给的答案落到页面上
  function applyAnswer(q, ans) {
    if (q.type === 'code') {
      var how = writeCode(ans);
      log(how ? ('代码已写入：' + how) : '没找到代码编辑器', true);
      return !!how;
    }
    var root = quizRoot();
    var els = optionEls(root);
    var letters = String(ans).toUpperCase().replace(/[^A-Z]/g, '');
    if ((q.type === 'single' || q.type === 'multi' || q.type === 'judge' || q.type === 'unknown') && els.length) {
      if (q.type === 'judge' && !letters) {
        // 判断题：按“对/错”去匹配选项文字，匹配不到再按位置兜底
        var yes = /对|正确|是|true|√|T/i.test(String(ans));
        for (var k = 0; k < els.length; k++) {
          var tk = text(els[k]);
          if (yes && /对|正确|√/.test(tk)) return clickOptionByIndex(k);
          if (!yes && /错|错误|×/.test(tk)) return clickOptionByIndex(k);
        }
        return clickOptionByIndex(yes ? 0 : 1);
      }
      if (!letters) {
        // 答案给的是文字：去掉选项前缀后精确/前缀匹配，避免“对象”命中“对”这种误判
        var plain = String(ans).replace(/[\s，。、,:：]/g, '');
        for (var i = 0; i < els.length; i++) {
          var t = text(els[i]).replace(/^[A-Za-z][、.．:：)）]\s*/, '').replace(/[\s，。、,:：]/g, '');
          if (t && (t === plain || t.indexOf(plain) === 0)) return clickOptionByIndex(i);
        }
        return false;
      }
      var ok = 0;
      for (var j = 0; j < letters.length; j++) {
        var idx = letters.charCodeAt(j) - 65;
        if (clickOptionByIndex(idx)) ok += 1;
      }
      return ok > 0;
    }
    // 填空 / 简答：找输入框写入
    var inputs = $$('input[type="text"],textarea', root);
    if (inputs.length) {
      inputs[0].value = String(ans);
      try {
        inputs[0].dispatchEvent(new Event('input', { bubbles: true }));
        inputs[0].dispatchEvent(new Event('change', { bubbles: true }));
      } catch (e) {
        // 忽略
      }
      return true;
    }
    return false;
  }

  function submitQuiz() {
    var root = quizRoot();
    var btns = $$('button,.el-button,a', root || document);
    // 「完成」优先，其次是提交/确认
    for (var i = 0; i < btns.length; i++) {
      var t = text(btns[i]);
      if (!t || t.length > 8 || /取消/.test(t)) continue;
      if (/^(完成|完成学习)$/.test(t) && isVisible(btns[i])) {
        clickEl(btns[i]);
        return t;
      }
    }
    for (var j = 0; j < btns.length; j++) {
      var t2 = text(btns[j]);
      if (/提交|确认|确定|下一题|下一道/.test(t2) && !/取消/.test(t2)) {
        clickEl(btns[j]);
        return t2;
      }
    }
    return '';
  }

  // 视频页 / 习题页可能要先点「完成」任务点才算过，再进下一个
  function clickDoneButton() {
    var els = $$('button,.el-button,a,div,span');
    for (var i = 0; i < els.length; i++) {
      var t = text(els[i]);
      if (!t || t.length > 6) continue;
      if (!/^(完成|完成学习|提交完成)$/.test(t)) continue;
      if (!isVisible(els[i])) continue;
      if (clickEl(els[i])) {
        log('点击「' + t + '」完成本节');
        return true;
      }
    }
    return false;
  }

  // 有些题点选项即判（页面直接弹“恭喜你答对了”），没有提交按钮，这时找“下一题”
  function clickNextQuestion() {
    var btns = $$('button,.el-button,a,span');
    for (var i = 0; i < btns.length; i++) {
      var t = text(btns[i]);
      if (t && t.length <= 8 && /^(下一题|下一道|继续下一题)$/.test(t) && isVisible(btns[i])) {
        clickEl(btns[i]);
        return t;
      }
    }
    return '';
  }

  // 页面上是否已经出现判题反馈
  function hasQuizFeedback() {
    var t = text(quizRoot() || document.body);
    return /答对了|回答正确|回答错误|答错了|恭喜你/.test(t);
  }

  // 页面刷新后第一题可能还在渲染：等题干与选项稳定约 1 秒再动手，避免点太快
  async function waitQuizReady(sig) {
    var start = Date.now();
    var stable = 0;
    while (state.running && Date.now() - start < 6000) {
      await sleep(250);
      var q = readQuestion();
      if (q && q.sig === sig) stable += 1;
      else stable = 0;
      if (stable >= 3 && Date.now() - start >= 900) return true;
    }
    return false;
  }

  // 等提交/完成按钮出现再点（最长 timeoutMs）；若已出现判题反馈则提前返回
  async function clickSubmitWhenReady(timeoutMs) {
    var start = Date.now();
    while (state.running && Date.now() - start < timeoutMs) {
      var btn = submitQuiz();
      if (btn) return btn;
      if (hasQuizFeedback() && Date.now() - start > 2500) return '';
      await sleep(400);
    }
    return '';
  }

  // 当前项的进度百分比（正在播放/打开的那一项）
  function currentItemPercent() {
    var items = dirItems();
    for (var i = 0; i < items.length; i++) {
      if ($('.playing-status', items[i])) {
        var info = itemInfo(items[i]);
        return info.percent;
      }
    }
    return null;
  }

  // 播完了但平台进度没记满（例如只有 11%）：用 1 倍速重播补进度，不直接跳节
  // 最多补 3 次，仍然补不满才进入下一项
  function ensureProgressThenAdvance(v, reason) {
    // ended 事件和主循环都会走到这里，8 秒内只处理一次
    var now = Date.now();
    if (now - state.endedAt < 8000) return;
    state.endedAt = now;
    // 视频已经被换走 / 页面已经进到习题：不补进度也不跳项，交给答题逻辑
    if (!v || !document.body.contains(v) || detectKind() === 'quiz') {
      log('视频页已经切走，不再补进度', true);
      return;
    }
    var p = currentItemPercent();
    if (p !== null && p < 100) {
      if (state.fillCount < 3) {
        state.fillCount += 1;
        startFill(v);
        log('视频已播完，本节进度 ' + p + '%，改用 1 倍速重播补齐（第 ' + state.fillCount + ' 次）', true);
        try {
          v.currentTime = 0;
        } catch (e) {
          // 忽略
        }
        setTimeout(function () {
          if (state.running) {
            try {
              v.play();
            } catch (e) {
              // 忽略
            }
          }
        }, 800);
        return;
      }
      log('已重播 ' + state.fillCount + ' 次，本节进度仍为 ' + p + '%，进入下一项', true);
      clearFill();
      gotoNextItem(reason);
      return;
    }
    advanceAfterDone(reason, true);
  }

  // 点「完成」→ 跟着平台进度走：进度还在涨就继续等，涨到 100% 才切下一项
  // fromVideo=true 时更保守：平台自己翻页（播完直接进习题最常见）就不再点，留给答题逻辑
  async function advanceAfterDone(reason, fromVideo) {
    var start = Date.now();
    var startTitle = normTitle(currentTitle());
    var startHref = location.href;
    var lastP = -1;
    var nullCount = 0;
    var sameCount = 0;
    var doneClicks = 0;
    var resumed = false;
    // 答题流：答完后如果页面已经变成视频（平台自己切过去了），就别再点目录了
    if (!fromVideo && detectKind() === 'video') {
      log('平台已经切到视频，交给播放逻辑', true);
      return;
    }
    while (state.running && Date.now() - start < 90000) {
      var elapsed = Date.now() - start;
      if (doneClicks < 2) {
        clickDoneButton();
        doneClicks += 1;
      }
      // 平台已经自己切到别的项：绝不能再点目录，否则会把新页面顶掉
      var nowTitle = normTitle(currentTitle());
      if (location.href !== startHref || (startTitle && nowTitle && nowTitle !== startTitle)) {
        log('页面已经自己切到「' + (nowTitle || '下一项') + '」，不再重复点击', true);
        return;
      }
      if (fromVideo) {
        // 已经渲染出习题就交给答题逻辑，别跳过去
        if (detectKind() === 'quiz') {
          log('已经进入习题页，留给答题逻辑，不跳项', true);
          return;
        }
        // 播完先留 5 秒，避免平台还没来得及切页（播完直接进习题）就被点走
        if (elapsed < 5000) {
          await sleep(1000);
          continue;
        }
      }
      var p = currentItemPercent();
      if (p !== null && p >= 100) {
        gotoNextItem(reason);
        return;
      }
      if (p === null) {
        if (!fromVideo) {
          gotoNextItem(reason);
          return;
        }
        // 视频流读不到进度：再等 10 秒，仍读不到才走，避免刚播完就切页
        nullCount += 1;
        if (nullCount >= 5) {
          gotoNextItem(reason);
          return;
        }
      } else if (p === lastP) sameCount += 1;
      else {
        sameCount = 0;
        lastP = p;
      }
      if (p !== null && sameCount >= 5) {
        // 进度卡住：只有视频流才需要回头补播，答题流到时间就走
        var v = state.video;
        if (!fromVideo) {
          if (elapsed > 12000) {
            gotoNextItem(reason);
            return;
          }
        } else if (!resumed && v && isFinite(v.duration) && v.currentTime < v.duration - 1) {
          resumed = true;
          startFill(v);
          try {
            v.play();
          } catch (e) {
            // 忽略
          }
          log('进度停在 ' + p + '%，改用 1 倍速继续播放剩余部分', true);
        } else if (sameCount >= 10) {
          log('进度停在 ' + p + '% 一直不动，进入下一项', true);
          gotoNextItem(reason);
          return;
        }
      }
      await sleep(2000);
    }
    log('等进度超时，进入下一项', true);
    gotoNextItem(reason);
  }

  // 答一道题：读题 → 缓存/请求 → 落答案 → 提交
  async function answerOne() {
    if (state.answering) return;
    var q = readQuestion();
    if (!q) return;
    if (q.sig === state.quizSig) return;
    state.answering = true;
    state.quizSig = q.sig;
    try {
      log('发现题目（' + (q.typeText || q.type) + '）：' + q.stem.slice(0, 30));
      var ready = await waitQuizReady(q.sig);
      if (!ready) log('题目渲染有点慢，仍然尝试作答', true);
      var ans = state.bank[q.sig];
      if (!ans) {
        ans = await askAI(q);
        state.bank[q.sig] = ans;
        saveBank();
        log('AI 答案：' + ans);
      } else {
        log('命中题库：' + ans);
      }
      // 首题留着一点渲染时间，至少 0.8 秒再点选项
      await sleep(Math.max(800, Math.round(state.cfg.quizDelay * 1000)));
      if (!state.running) return;
      var applied = applyAnswer(q, ans);
      log(applied ? '已填入答案：' + ans : '没能填入答案：' + ans, true);
      if (!applied) return;
      // 选完再等一会儿，让 Vue 把选中状态提交上去
      await sleep(Math.max(700, Math.round(state.cfg.quizDelay * 1000)));
      var btn = await clickSubmitWhenReady(8000);
      if (btn) {
        log('已点击：' + btn, true);
        state.quizTries = 0;
        await sleep(1200);
        // 「完成」= 本节任务点结束，直接进下一个视频/小节
        if (/完成/.test(btn)) {
          if (state.cfg.autoNext) {
            log('本节已完成，进入下一项', true);
            await advanceAfterDone('本节已完成');
          }
          return;
        }
        var q2 = readQuestion();
        if (q2 && q2.sig === q.sig) {
          state.quizTries += 1;
          if (state.quizTries <= 2) {
            log('题目没变化，重试一次', true);
            state.quizSig = '';
          }
        } else if (!q2) {
          log('本节习题已答完', true);
          // 记下刚做完的项，避免目录进度还没刷新时又把它点回来
          state.lastItemNorm = normTitle(currentTitle());
          state.lastItemAt = Date.now();
          if (state.cfg.autoNext) {
            setTimeout(function () {
              advanceAfterDone('习题已完成');
            }, 1500);
          }
        }
      } else {
        // 没有提交按钮：可能还没渲染完，也可能这类题点选即判
        if (hasQuizFeedback()) {
          log('点选即判，页面已给出判题结果');
          var nb = clickNextQuestion();
          if (nb) log('已点击：' + nb, true);
          else log('这题点选即判，等页面自己切题', true);
        } else {
          log('没找到提交/完成按钮，再等一轮（不急着切走）', true);
          state.quizSig = '';
        }
      }
    } catch (e) {
      log('答题失败：' + errMsg(e), true);
    } finally {
      state.answering = false;
    }
  }

  // ---------------- 主循环 ----------------

  function quizVisible() {
    var root = quizRoot();
    if (!root) return false;
    if (!isReallyVisible(root)) return false;
    // 有题干才算真在答题
    return !!text($('.question-title-text', root) || $('.question-title-box', root));
  }

  function detectKind() {
    var v = pickVideo();
    var q = quizVisible();
    if (v && !q) return 'video';
    if (q) return 'quiz';
    if (v) return 'video';
    return 'unknown';
  }

  async function tick() {
    if (!state.running || state.busy) return;
    state.busy = true;
    try {
      if (location.href !== state.lastHref) {
        state.lastHref = location.href;
        state.video = null;
        state.quizSig = '';
        state.quizTries = 0;
        state.endedAt = 0;
        // 换页面就解除补进度锁定，否则新视频会一直卡在 1 倍速
        clearFill();
      }
      state.kind = detectKind();
      renderStatus();
      if (state.kind === 'video') {
        var v = pickVideo();
        if (v) {
          // 当前项已经不是补进度那一项了（手动或平台自己切了），解除锁定恢复配置倍速
          if (state.fillRate > 0) {
            var nowItem = normTitle(currentTitle());
            if (nowItem && state.fillItem && nowItem !== state.fillItem) {
              clearFill();
              log('已切到新的一节，恢复 ' + state.cfg.rate + ' 倍速', true);
            }
          }
          // 补进度期间一旦达到 100%，立刻停补并进入下一项
          if (state.fillRate > 0) {
            var fp = currentItemPercent();
            if (fp !== null && fp >= 100) {
              log('本节进度已补齐到 100%', true);
              clearFill();
              state.endedAt = 0;
              advanceAfterDone('进度已补齐');
              return;
            }
          }
          // 已播完的视频不要再 play，否则会无限重播同一个视频
          if (v.ended) {
            if (state.cfg.autoNext && videoReallyEnded(v)) {
              ensureProgressThenAdvance(v, '视频已结束');
            }
            return;
          }
          if (state.video !== v) setupVideo(v);
          else if (state.cfg.autoPlay && v.paused) {
            tryPlay(v);
            // play() 可能被播放器吞掉，隔几秒补点一次中央播放按钮
            if (Date.now() - state.lastPlayClick > 4000) clickPlayOverlay(v);
          }
          // 平台改倍速 / 上一节补进度没收尾，都在这里纠正回来
          if (Math.abs((v.playbackRate || 1) - wantRate()) > 0.01) {
            try {
              v.playbackRate = wantRate();
            } catch (e) {
              // 忽略
            }
          }
        }
        return;
      }
      if (state.kind === 'quiz') {
        // 习题页不需要补进度，顺手解除 1 倍速锁定
        if (state.fillRate > 0) clearFill();
        if (!state.cfg.autoQuiz) {
          log('当前是习题，但“自动答题”已关闭');
          return;
        }
        var q = readQuestion();
        // 同一道题停太久：多半是点选即判、页面没有“下一题”，判本节答完继续往下走
        if (q && q.sig === state.quizSig && !state.answering) {
          if (!state.quizStuckAt) state.quizStuckAt = Date.now();
          var stuckFor = Date.now() - state.quizStuckAt;
          // 只有已经作答且页面给了判题结果，才认为这题不需要提交按钮
          if (stuckFor > 12000 && hasQuizFeedback()) {
            state.quizStuckAt = 0;
            state.quizSig = '';
            if (state.cfg.autoNext) {
              log('本节题目已答完，进入下一项', true);
              gotoNextItem('习题已完成');
            }
          } else if (stuckFor > 6000) {
            // 同一道题挂太久但页面其实已经切到视频了（旧习题 DOM 没被移除）：直接把视频播起来
            var vv = pickVideo();
            if (vv && isReallyVisible(vv) && vv.paused && !vv.ended) {
              log('页面上已经是视频，旧习题不再处理，开始播放', true);
              state.quizSig = '';
              state.quizStuckAt = 0;
              tryPlay(vv);
            }
          }
          return;
        }
        state.quizStuckAt = 0;
        await answerOne();
        return;
      }
      // 视频和习题都没有：可能是目录页 / 加载中，超过一段时间就往下推
      if (!state.lastItemAt) state.lastItemAt = Date.now();
      if (Date.now() - state.lastItemAt > 12000 && state.cfg.autoNext) {
        state.lastItemAt = Date.now();
        log('当前小节没有可播放内容，尝试下一个', true);
        gotoNextItem('本节无内容');
      }
    } catch (e) {
      log('主循环异常：' + errMsg(e), true);
    } finally {
      state.busy = false;
    }
  }

  function start() {
    if (state.running) return;
    state.running = true;
    state.cfg = loadCfg();
    clearFill();
    syncForm();
    if (state.cfg.bgKeep) enableVisShield();
    log('已开始运行', true);
    setRunningUI(true);
    if (state.timer) clearInterval(state.timer);
    state.timer = setInterval(function () {
      tick();
    }, TICK_MS);
    tick();
  }

  function stop() {
    state.running = false;
    if (state.timer) {
      clearInterval(state.timer);
      state.timer = 0;
    }
    disableVisShield();
    clearFill();
    log('已停止', true);
    setRunningUI(false);
  }

  // ---------------- UI ----------------

  function injectStyle() {
    if (document.getElementById('cxb-style')) return;
    var css = [
      '#cxb-root{position:fixed;z-index:2147483000;left:0;top:0;font:12px/1.6 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif;color:#111}',
      '#cxb-ball{width:44px;height:44px;border-radius:50%;background:linear-gradient(135deg,#2f6bff,#7a4dff);color:#fff;display:flex;align-items:center;justify-content:center;font-weight:600;cursor:pointer;box-shadow:0 6px 18px rgba(47,107,255,.35);user-select:none}',
      '#cxb-panel{display:none;width:300px;background:#fff;border:1px solid #e5e7eb;border-radius:12px;box-shadow:0 12px 32px rgba(15,23,42,.16);overflow:hidden}',
      '#cxb-panel.cxb-open{display:block}',
      '.cxb-head{display:flex;align-items:center;justify-content:space-between;padding:8px 10px;background:linear-gradient(135deg,#2f6bff,#7a4dff);color:#fff;cursor:move}',
      '.cxb-title{font-weight:600}',
      '.cxb-ver{opacity:.8;margin-left:6px;font-weight:400}',
      '.cxb-fold{cursor:pointer;padding:0 4px;font-size:14px}',
      '.cxb-body{padding:8px 10px 10px}',
      '.cxb-status{color:#475569;margin-bottom:6px}',
      '.cxb-row{display:flex;align-items:center;justify-content:space-between;margin:4px 0}',
      '.cxb-row label{color:#334155}',
      '.cxb-row input[type=checkbox]{width:14px;height:14px}',
      '.cxb-row select,.cxb-row input[type=text],.cxb-row input[type=password],.cxb-row input[type=number]{border:1px solid #d4d8e0;border-radius:6px;padding:2px 6px;font-size:12px;max-width:170px}',
      '.cxb-btns{display:flex;gap:6px;margin:8px 0 6px}',
      '.cxb-btn{flex:1;border:0;border-radius:8px;padding:6px 0;background:#2f6bff;color:#fff;cursor:pointer;font-size:12px}',
      '.cxb-btn.cxb-stop{background:#ef4444}',
      '.cxb-btn.cxb-ghost{background:#eef2ff;color:#2f6bff}',
      '.cxb-sec{border-top:1px dashed #e2e8f0;margin-top:6px;padding-top:6px}',
      '.cxb-sec-title{color:#64748b;margin-bottom:4px}',
      '#cxb-log{height:120px;overflow:auto;background:#0f172a;color:#d7e3ff;border-radius:8px;padding:6px;font:11px/1.6 Consolas,monospace;margin-top:6px}',
      '.cxb-line{white-space:pre-wrap;word-break:break-all}',
      '#cxb-toast{position:fixed;left:50%;bottom:24px;transform:translateX(-50%) translateY(10px);background:rgba(17,24,39,.92);color:#fff;padding:8px 14px;border-radius:8px;opacity:0;pointer-events:none;transition:.2s;z-index:2147483001}',
      '#cxb-toast.cxb-toast-show{opacity:1;transform:translateX(-50%) translateY(0)}'
    ].join('\n');
    var st = document.createElement('style');
    st.id = 'cxb-style';
    st.textContent = css;
    (document.head || document.documentElement).appendChild(st);
  }

  function buildUI() {
    injectStyle();
    var root = document.createElement('div');
    root.id = 'cxb-root';
    root.innerHTML = [
      '<div id="cxb-ball" title="传智预习助手 v0.1.9">传智</div>',
      '<div id="cxb-panel">',
      '  <div class="cxb-head" id="cxb-head"><span class="cxb-title">传智预习助手<span class="cxb-ver">v0.1.9</span></span><span class="cxb-fold" id="cxb-fold">收起</span></div>',
      '  <div class="cxb-body">',
      '    <div class="cxb-status" id="cxb-status">当前页面：未知 / 未运行</div>',
      '    <div class="cxb-row"><label>自动播放视频</label><input type="checkbox" id="cxb-autoPlay"></div>',
      '    <div class="cxb-row"><label>自动静音</label><input type="checkbox" id="cxb-mute"></div>',
      '    <div class="cxb-row"><label>切后台保持播放</label><input type="checkbox" id="cxb-bgKeep"></div>',
      '    <div class="cxb-row"><label>播放倍速</label><select id="cxb-rate"></select></div>',
      '    <div class="cxb-row"><label>看完自动下一节</label><input type="checkbox" id="cxb-autoNext"></div>',
      '    <div class="cxb-row"><label>自动答题</label><input type="checkbox" id="cxb-autoQuiz"></div>',
      '    <div class="cxb-row"><label>答题操作间隔(秒)</label><input type="number" id="cxb-quizDelay" min="0.3" max="30" step="0.1" style="width:70px"></div>',
      '    <div class="cxb-btns"><button class="cxb-btn" id="cxb-toggle">开始</button><button class="cxb-btn cxb-ghost" id="cxb-answer">答当前题</button></div>',
      '    <div class="cxb-sec">',
      '      <div class="cxb-sec-title">AI 接口（OpenAI 兼容）</div>',
      '      <div class="cxb-row"><label>Base URL</label><input type="text" id="cxb-apiBase" placeholder="https://api.openai.com/v1"></div>',
      '      <div class="cxb-row"><label>API Key</label><input type="password" id="cxb-apiKey" placeholder="sk-..."></div>',
      '      <div class="cxb-row"><label>模型</label><input type="text" id="cxb-model" placeholder="gpt-4o-mini"></div>',
      '      <div class="cxb-btns"><button class="cxb-btn cxb-ghost" id="cxb-saveCfg">保存配置</button><button class="cxb-btn cxb-ghost" id="cxb-clearBank">清空题库</button></div>',
      '      <div class="cxb-btns"><button class="cxb-btn cxb-ghost" id="cxb-expBank">导出题库</button><button class="cxb-btn cxb-ghost" id="cxb-impBank">导入题库</button></div>',
      '      <input type="file" id="cxb-bankFile" accept=".json,application/json" style="display:none">',
      '    </div>',
      '    <div id="cxb-log"></div>',
      '  </div>',
      '</div>'
    ].join('\n');
    document.body.appendChild(root);

    var rateSel = document.getElementById('cxb-rate');
    RATES.forEach(function (r) {
      var o = document.createElement('option');
      o.value = String(r);
      o.textContent = r + 'x';
      rateSel.appendChild(o);
    });

    document.getElementById('cxb-ball').addEventListener('click', function () {
      setOpen(!state.ui.open);
    });
    document.getElementById('cxb-fold').addEventListener('click', function () {
      setOpen(false);
    });
    document.getElementById('cxb-toggle').addEventListener('click', function () {
      if (state.running) stop(); else start();
    });
    document.getElementById('cxb-answer').addEventListener('click', function () {
      state.cfg = loadCfg();
      if (!state.running) {
        state.running = true;
      }
      state.quizSig = '';
      answerOne();
    });
    document.getElementById('cxb-saveCfg').addEventListener('click', function () {
      readForm();
      toast('配置已保存');
      log('配置已保存', true);
    });
    document.getElementById('cxb-clearBank').addEventListener('click', function () {
      state.bank = {};
      saveBank();
      toast('题库已清空');
    });
    document.getElementById('cxb-expBank').addEventListener('click', function () {
      state.bank = state.bank || loadBank();
      var blob = new Blob([JSON.stringify(state.bank, null, 2)], { type: 'application/json' });
      var a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'cxb_bank_' + new Date().toISOString().slice(0, 10) + '.json';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(function () {
        URL.revokeObjectURL(a.href);
      }, 3000);
      log('已导出题库（' + Object.keys(state.bank).length + ' 条）', true);
    });
    document.getElementById('cxb-impBank').addEventListener('click', function () {
      var f = document.getElementById('cxb-bankFile');
      if (f) f.click();
    });
    document.getElementById('cxb-bankFile').addEventListener('change', function (e) {
      var file = e.target.files && e.target.files[0];
      if (!file) return;
      var reader = new FileReader();
      reader.onload = function () {
        try {
          var o = JSON.parse(String(reader.result));
          if (!o || typeof o !== 'object') throw new Error('不是 JSON 对象');
          var n = 0;
          Object.keys(o).forEach(function (k) {
            if (typeof o[k] === 'string') {
              state.bank[k] = o[k];
              n += 1;
            }
          });
          saveBank();
          log('已导入题库 ' + n + ' 条，共 ' + Object.keys(state.bank).length + ' 条', true);
          toast('题库已导入');
        } catch (err) {
          log('题库导入失败：' + errMsg(err), true);
        }
        e.target.value = '';
      };
      reader.readAsText(file);
    });
    ['autoPlay', 'mute', 'bgKeep', 'autoNext', 'autoQuiz', 'rate', 'quizDelay'].forEach(function (f) {
      var el = document.getElementById('cxb-' + f);
      if (!el) return;
      el.addEventListener('change', function () {
        readForm();
        if (f === 'bgKeep') {
          if (state.cfg.bgKeep) enableVisShield(); else disableVisShield();
        }
      });
    });
    bindDrag(document.getElementById('cxb-head'));
    syncForm();
    renderStatus();
  }

  function bindDrag(handle) {
    if (!handle) return;
    var sx = 0;
    var sy = 0;
    var ox = 0;
    var oy = 0;
    var moving = false;
    handle.addEventListener('mousedown', function (e) {
      if (e.target && e.target.id === 'cxb-fold') return;
      moving = true;
      sx = e.clientX;
      sy = e.clientY;
      ox = state.ui.x;
      oy = state.ui.y;
      e.preventDefault();
    });
    document.addEventListener('mousemove', function (e) {
      if (!moving) return;
      state.ui.x = clampX(ox + e.clientX - sx);
      state.ui.y = clampY(oy + e.clientY - sy);
      applyUIPos();
    });
    document.addEventListener('mouseup', function () {
      if (!moving) return;
      moving = false;
      saveUI();
    });
  }

  function clampX(x) {
    var w = window.innerWidth || 1024;
    var max = Math.max(0, w - 60);
    return Math.min(max, Math.max(0, x));
  }

  function clampY(y) {
    var h = window.innerHeight || 768;
    var max = Math.max(0, h - 60);
    return Math.min(max, Math.max(0, y));
  }

  function applyUIPos() {
    var root = document.getElementById('cxb-root');
    if (!root) return;
    root.style.left = Math.round(state.ui.x) + 'px';
    root.style.top = Math.round(state.ui.y) + 'px';
  }

  function setOpen(open) {
    state.ui.open = open;
    var panel = document.getElementById('cxb-panel');
    var ball = document.getElementById('cxb-ball');
    if (panel) panel.className = open ? 'cxb-open' : '';
    if (ball) ball.style.display = open ? 'none' : 'flex';
    saveUI();
  }

  function setRunningUI(running) {
    var btn = document.getElementById('cxb-toggle');
    if (!btn) return;
    btn.textContent = running ? '停止' : '开始';
    btn.className = running ? 'cxb-btn cxb-stop' : 'cxb-btn';
  }

  function kindLabel(k) {
    if (k === 'video') return '视频';
    if (k === 'quiz') return '习题';
    return '未知';
  }

  function renderStatus() {
    var el = document.getElementById('cxb-status');
    if (!el) return;
    el.textContent = '当前页面：' + kindLabel(state.kind) + ' / ' + (state.running ? '运行中' : '未运行');
  }

  function syncForm() {
    var cfg = state.cfg || loadCfg();
    ['autoPlay', 'mute', 'bgKeep', 'autoNext', 'autoQuiz'].forEach(function (f) {
      var el = document.getElementById('cxb-' + f);
      if (el) el.checked = !!cfg[f];
    });
    var rate = document.getElementById('cxb-rate');
    if (rate) rate.value = String(cfg.rate);
    var qd = document.getElementById('cxb-quizDelay');
    if (qd) qd.value = String(cfg.quizDelay);
    var ab = document.getElementById('cxb-apiBase');
    if (ab) ab.value = cfg.apiBase || '';
    var ak = document.getElementById('cxb-apiKey');
    if (ak) ak.value = cfg.apiKey || '';
    var md = document.getElementById('cxb-model');
    if (md) md.value = cfg.model || '';
  }

  function readForm() {
    var cfg = state.cfg || loadCfg();
    ['autoPlay', 'mute', 'bgKeep', 'autoNext', 'autoQuiz'].forEach(function (f) {
      var el = document.getElementById('cxb-' + f);
      if (el) cfg[f] = !!el.checked;
    });
    var rate = document.getElementById('cxb-rate');
    if (rate) {
      var r = Number(rate.value);
      if (RATES.indexOf(r) >= 0) cfg.rate = r;
    }
    var qd = document.getElementById('cxb-quizDelay');
    if (qd) {
      var v = Number(qd.value);
      if (isFinite(v)) cfg.quizDelay = Math.min(30, Math.max(0.3, v));
    }
    var ab = document.getElementById('cxb-apiBase');
    if (ab && ab.value.trim()) cfg.apiBase = ab.value.trim();
    var ak = document.getElementById('cxb-apiKey');
    if (ak) cfg.apiKey = ak.value.trim();
    var md = document.getElementById('cxb-model');
    if (md && md.value.trim()) cfg.model = md.value.trim();
    state.cfg = cfg;
    saveCfg();
    // 用户手动改了配置，补进度的 1 倍速锁定要立刻解除，否则改了倍速不生效
    clearFill();
    if (state.video) {
      try {
        state.video.playbackRate = cfg.rate;
        state.video.muted = !!cfg.mute;
        state.video.volume = cfg.mute ? 0 : 1;
      } catch (e) {
        // 忽略
      }
    }
  }

  function ensureRoot() {
    var root = document.getElementById('cxb-root');
    if (root && document.getElementById('cxb-ball')) return;
    if (root) root.remove();
    buildUI();
    applyUIPos();
    setOpen(state.ui.open);
    setRunningUI(state.running);
  }

  function init() {
    state.cfg = loadCfg();
    state.bank = loadBank();
    var ui = loadUI();
    var w = window.innerWidth || 1024;
    var h = window.innerHeight || 768;
    state.ui = ui || { x: w - 360, y: h - 420, open: false };
    state.ui.x = clampX(state.ui.x);
    state.ui.y = clampY(state.ui.y);
    try {
      state.nativeHidden = Object.getOwnPropertyDescriptor(Document.prototype, 'hidden').get;
      state.nativeVisState = Object.getOwnPropertyDescriptor(Document.prototype, 'visibilityState').get;
    } catch (e) {
      // 忽略
    }
    buildUI();
    applyUIPos();
    setOpen(state.ui.open);
    log('脚本已加载，v0.1.9，点击「开始」运行', true);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
