/* Online Quiz — front end */
(() => {
  'use strict';
  const CFG = window.QUIZ_CONFIG || {};
  const $ = (id) => document.getElementById(id);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // ---------- State ----------
  let INFO = null;
  let stream = null, audioCtx = null, analyser = null, audioBuf = null;
  let curLevel = 0, peakLevel = 0, micHeard = false;
  let P = null;                 // attempt data from the server
  let answers = {};
  let idx = 0;
  let running = false, submitting = false, finished = false;
  let offset = 0, deadline = 0;
  let violations = 0, maxV = 3, lastViolationAt = 0;
  let leaveActive = false, leaveStartedAt = 0;
  let camOk = false;
  let hbTimer = null, tickTimer = null, levelTimer = null, screenTimer = null;
  let pid = '', pname = '', pcode = '';
  const pending = [];           // events kept while the network is down
  const lastMinor = {};         // throttle for minor events
  let loudMs = 0, quietMs = 0, silentMs = 0, lastVoiceEvt = 0, lastSilentEvt = 0, lastDarkEvt = 0;
  let lastBrightness = 128;

  // Grace periods, so a moment at the screen edge (browser bar) is not a violation
  const LEAVE_GRACE_MS = 3000;   // away from the page shorter than this is not counted
  const CONFIRM_MS = 5000;       // page still visible but unfocused: time to click "Continue"
  const FS_GRACE_MS = 5000;      // time to return to full screen before it counts
  const VOICE_LEVEL = 0.05;
  const HEARD_LEVEL = 0.01;

  // ---------- API ----------
  async function api(action, data, tries = 3) {
    let lastErr = null;
    for (let i = 0; i < tries; i++) {
      try {
        const r = await fetch(CFG.API_URL, { method: 'POST', body: JSON.stringify(Object.assign({ action }, data || {})) });
        return await r.json();
      } catch (e) {
        lastErr = e;
        if (i < tries - 1) await sleep(800 * (i + 1));
      }
    }
    throw lastErr || new Error('network');
  }

  function show(id) {
    ['sLogin', 'sCheck', 'sQuiz', 'sDone'].forEach((s) => $(s).classList.toggle('hidden', s !== id));
  }

  // ---------- Overlay ----------
  let overlayKind = null;
  function overlay(kind, title, msg, buttons, alert) {
    overlayKind = kind;
    $('ovTitle').textContent = title;
    $('ovMsg').textContent = msg;
    const box = $('ovActions');
    box.innerHTML = '';
    (buttons || []).forEach((b) => {
      const el = document.createElement('button');
      el.textContent = b.label;
      if (b.cls) el.className = b.cls;
      el.onclick = b.onClick;
      box.append(el);
    });
    $('overlay').classList.toggle('alert', !!alert);
    $('overlay').classList.remove('hidden');
    $('quiz').classList.add('blurred');
  }
  function hideOverlay() {
    overlayKind = null;
    $('overlay').classList.add('hidden');
    $('quiz').classList.remove('blurred');
  }

  // ---------- Full screen ----------
  const isFs = () => !!(document.fullscreenElement || document.webkitFullscreenElement);
  const fsSupported = () => !!(document.fullscreenEnabled || document.webkitFullscreenEnabled);
  function enterFs() {
    const el = document.documentElement;
    try {
      const p = el.requestFullscreen ? el.requestFullscreen({ navigationUI: 'hide' }) : (el.webkitRequestFullscreen && el.webkitRequestFullscreen());
      if (p && p.catch) p.catch(() => {});
    } catch (_) {}
  }
  function exitFs() {
    try {
      if (document.exitFullscreen && document.fullscreenElement) document.exitFullscreen().catch(() => {});
      else if (document.webkitExitFullscreen && document.webkitFullscreenElement) document.webkitExitFullscreen();
    } catch (_) {}
  }

  // Check camera and full screen; hide the questions if either is off
  function ensureState() {
    if (!running) return;
    if (!camOk) {
      overlay('cam', '📷 Camera or microphone is off', 'Your camera and microphone must be on to continue.\n\nThe timer is still running.', [
        { label: 'Turn camera and microphone back on', cls: 'primary', onClick: async () => { await openMedia(); ensureState(); } }
      ], true);
      return;
    }
    if (!isFs()) {
      overlay('fs', '⛶ Return to full screen', 'You must stay in full screen during the quiz.\n\nThe timer is still running.', [
        { label: 'Return to full screen', cls: 'primary', onClick: () => { enterFs(); setTimeout(ensureState, 400); } }
      ], true);
      return;
    }
    if (overlayKind === 'cam' || overlayKind === 'fs') hideOverlay();
  }

  // ---------- Camera / microphone ----------
  function stopMedia() {
    if (stream) stream.getTracks().forEach((t) => { t.onended = null; t.onmute = null; t.onunmute = null; t.stop(); });
    stream = null;
    camOk = false;
  }

  async function openMedia() {
    stopMedia();
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        video: { width: { ideal: 640 }, height: { ideal: 480 }, facingMode: 'user' },
        audio: { echoCancellation: true, noiseSuppression: false, autoGainControl: true }
      });
    } catch (e) {
      stream = null;
      camOk = false;
      const msg = (e && e.name === 'NotAllowedError')
        ? 'The browser blocked the camera/microphone. Click the 🔒 icon left of the address bar, allow camera and microphone, then click "Retry camera".'
        : (e && e.name === 'NotFoundError') ? 'No camera or microphone found. Connect one and try again.'
        : 'Could not open the camera/microphone: ' + (e && e.message || e);
      $('checkErr').textContent = msg;
      setCk('ckCam', false); setCk('ckMic', false);
      return false;
    }
    $('checkErr').textContent = '';
    $('checkVideo').srcObject = stream;
    $('camVideo').srcObject = stream;
    setupAudio();
    stream.getTracks().forEach((t) => {
      t.onended = () => mediaLost(t.kind);
      t.onmute = () => { if (t.kind === 'video') setTimeout(() => { if (t.muted) mediaLost('video-muted'); }, 3000); };
      t.onunmute = () => { if (!camOk && liveTracks()) { camOk = true; ensureState(); } };
    });
    camOk = liveTracks();
    setCk('ckCam', camOk);
    return camOk;
  }

  function liveTracks() {
    if (!stream) return false;
    const v = stream.getVideoTracks()[0], a = stream.getAudioTracks()[0];
    return !!(v && a && v.readyState === 'live' && a.readyState === 'live' && !v.muted);
  }

  function mediaLost(kind) {
    if (!camOk) return;
    camOk = false;
    if (running) {
      if (kind === 'video-muted') minor('CAM_BLOCKED', 'Camera feed interrupted (used by another app or turned off)', true);
      else violation(kind === 'audio' ? 'MIC_OFF' : 'CAM_OFF', kind === 'audio' ? 'Microphone turned off or unplugged' : 'Camera turned off or unplugged');
      ensureState();
    } else {
      setCk('ckCam', false);
      updateStartBtn();
    }
  }

  function setupAudio() {
    try {
      if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      if (audioCtx.state === 'suspended') audioCtx.resume();
      const src = audioCtx.createMediaStreamSource(stream);
      analyser = audioCtx.createAnalyser();
      analyser.fftSize = 1024;
      audioBuf = new Float32Array(analyser.fftSize);
      src.connect(analyser);
    } catch (_) { analyser = null; }
    if (!levelTimer) levelTimer = setInterval(levelLoop, 100);
  }

  function levelLoop() {
    if (!analyser) return;
    analyser.getFloatTimeDomainData(audioBuf);
    let s = 0;
    for (let i = 0; i < audioBuf.length; i++) s += audioBuf[i] * audioBuf[i];
    curLevel = Math.sqrt(s / audioBuf.length);
    peakLevel = Math.max(peakLevel, curLevel);
    const pct = Math.min(100, Math.round(curLevel * 700)) + '%';
    $('checkMeter').style.width = pct;
    $('camLvl').style.width = pct;
    if (!micHeard && curLevel > HEARD_LEVEL) { micHeard = true; setCk('ckMic', true); updateStartBtn(); }

    if (running) {
      // continuous talking / sound
      if (curLevel > VOICE_LEVEL) { loudMs += 100; quietMs = 0; } else { quietMs += 100; if (quietMs > 1000) loudMs = 0; }
      if (loudMs >= 2500 && Date.now() - lastVoiceEvt > 60000) {
        lastVoiceEvt = Date.now(); loudMs = 0;
        sendEvent('VOICE', 'Continuous talking or sound detected (level ' + curLevel.toFixed(3) + ')', false, true);
      }
      // microphone completely silent for a long time (possibly muted)
      if (curLevel < 0.0004) silentMs += 100; else silentMs = 0;
      if (silentMs >= 90000 && Date.now() - lastSilentEvt > 300000) {
        lastSilentEvt = Date.now();
        sendEvent('MIC_SILENT', 'Microphone completely silent for 90 seconds (possibly muted)', false, false);
      }
      if (camOk && !liveTracks()) mediaLost('video');
    }
  }

  // Snapshot (320x240 JPEG)
  const snapCanvas = document.createElement('canvas');
  snapCanvas.width = 320; snapCanvas.height = 240;
  const snapCtx = snapCanvas.getContext('2d', { willReadFrequently: true });
  function snap() {
    const v = $('camVideo');
    if (!camOk || !v.videoWidth) return null;
    try {
      snapCtx.drawImage(v, 0, 0, 320, 240);
      const d = snapCtx.getImageData(0, 0, 320, 240).data;
      let sum = 0, n = 0;
      for (let i = 0; i < d.length; i += 64) { sum += d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114; n++; }
      lastBrightness = sum / n;
      return snapCanvas.toDataURL('image/jpeg', 0.6);
    } catch (_) { return null; }
  }

  // ---------- Violations & events ----------
  function updateBadge() {
    const b = $('warnBadge');
    b.textContent = 'Violations ' + violations + '/' + maxV;
    b.classList.toggle('has', violations > 0);
  }

  async function sendEvent(type, detail, counted, withPhoto) {
    const body = { pid, type, detail, violation: counted, photo: withPhoto ? snap() : null, answers };
    try {
      const r = await api('event', body, 2);
      handleServerStatus(r);
      return r;
    } catch (_) {
      body.photo = null;
      pending.push(body);
      return null;
    }
  }

  function minor(type, detail, withPhoto) {
    if (!running) return;
    const now = Date.now();
    if (lastMinor[type] && now - lastMinor[type] < 10000) return;
    lastMinor[type] = now;
    sendEvent(type, detail, false, !!withPhoto);
  }

  async function violation(type, detail) {
    if (!running) return;
    const now = Date.now();
    const dup = now - lastViolationAt < 4000;
    if (dup) { sendEvent(type, detail + ' (same moment as the previous violation, not counted again)', false, false); return; }
    lastViolationAt = now;
    violations++;
    updateBadge();
    const reached = violations >= maxV;
    const r = await sendEvent(type, detail, true, true);
    if (finished || submitting) return;
    if (r && r.ok && typeof r.violations === 'number' && r.violations > violations) { violations = r.violations; updateBadge(); }
    if (reached || violations >= maxV) { submit('AUTO'); return; }
    if (!camOk || !isFs()) { ensureState(); return; }
    overlay('warn', '⚠ Violation warning', detail + '\n\nThis is violation ' + violations + ' of ' + maxV + '. At ' + maxV + ' your quiz is submitted automatically.', [
      { label: 'I understand, back to the quiz', cls: 'primary', onClick: () => { hideOverlay(); if (!isFs()) enterFs(); setTimeout(ensureState, 400); } }
    ], true);
  }

  // One "away" episode at a time. It only counts as a violation if it lasts past the grace period.
  let away = null;   // { type, detail, start, timer, counted }
  function leave(type, detail) {
    if (!running) return;
    if (away) {
      // a tab switch is more serious than a lost focus: keep the stronger reason
      if (type === 'TAB_HIDDEN' && away.type === 'WINDOW_BLUR' && !away.counted) { away.type = type; away.detail = detail; }
      return;
    }
    away = { type, detail, start: Date.now(), timer: null, counted: false };
    leaveActive = true;
    leaveStartedAt = away.start;
    away.timer = setTimeout(graceEnded, LEAVE_GRACE_MS);
  }
  function graceEnded() {
    if (!away || !running) return;
    if (away.type === 'WINDOW_BLUR' && !document.hidden && isFs()) {
      // The quiz is still on screen (often the browser's own bar took focus): ask for a click first
      overlay('still', 'Are you still there?', 'Click Continue to keep going.\nIf you do not click within ' + Math.round(CONFIRM_MS / 1000) + ' seconds, this counts as a violation.', [
        { label: 'Continue', cls: 'primary', onClick: () => { back(); } }
      ], true);
      away.timer = setTimeout(countAway, CONFIRM_MS);
    } else {
      countAway();
    }
  }
  function countAway() {
    if (!away || away.counted || !running) return;
    away.counted = true;
    if (overlayKind === 'still') hideOverlay();
    violation(away.type, away.detail + ' (more than ' + Math.round(LEAVE_GRACE_MS / 1000) + ' seconds)');
  }
  function back() {
    if (!away) return;
    clearTimeout(away.timer);
    const a = away;
    away = null;
    leaveActive = false;
    const secs = ((Date.now() - a.start) / 1000).toFixed(1);
    if (overlayKind === 'still') hideOverlay();
    if (!running) return;
    if (a.counted) sendEvent('RETURN', 'Returned to the quiz page after about ' + secs + ' seconds away', false, true);
    else minor('BRIEF_LEAVE', a.detail + ' for ' + secs + ' seconds (short, not counted)', false);
    ensureState();
  }

  // Leaving full screen: the questions are hidden at once, but it only counts if not fixed in time
  let fsTimer = null, fsLeftAt = 0;
  function fullscreenLeft() {
    if (fsTimer) return;
    fsLeftAt = Date.now();
    fsTimer = setTimeout(() => {
      fsTimer = null;
      if (running && !isFs()) { violation('FULLSCREEN_EXIT', 'Left full screen (more than ' + Math.round(FS_GRACE_MS / 1000) + ' seconds)'); ensureState(); }
    }, FS_GRACE_MS);
  }
  function fullscreenBack() {
    if (!fsTimer) return;
    clearTimeout(fsTimer);
    fsTimer = null;
    minor('BRIEF_FS_EXIT', 'Left full screen for ' + ((Date.now() - fsLeftAt) / 1000).toFixed(1) + ' seconds (short, not counted)', false);
  }

  function handleServerStatus(r) {
    if (r && r.ok && r.status && r.status !== 'IN_PROGRESS' && !finished) finish(r.status, r);
  }

  // ---------- Monitoring ----------
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) leave('TAB_HIDDEN', 'Switched tab or minimised the browser');
    else back();
  });
  window.addEventListener('blur', () => {
    setTimeout(() => {
      if (running && !document.hidden && !document.hasFocus()) leave('WINDOW_BLUR', 'Switched to another app or window');
    }, 300);
  });
  window.addEventListener('focus', back);
  ['fullscreenchange', 'webkitfullscreenchange'].forEach((ev) => document.addEventListener(ev, () => {
    if (!running) return;
    if (!isFs()) fullscreenLeft();
    else fullscreenBack();
    ensureState();
  }));

  ['copy', 'cut', 'paste', 'contextmenu', 'dragstart', 'selectstart'].forEach((ev) => document.addEventListener(ev, (e) => {
    if (!running) return;
    e.preventDefault();
    if (ev === 'copy' || ev === 'cut' || ev === 'paste') minor('COPY_PASTE', 'Tried to ' + ev, false);
  }));

  document.addEventListener('keydown', (e) => {
    if (!running) return;
    const k = (e.key || '').toLowerCase();
    const mod = e.ctrlKey || e.metaKey;
    const blocked = (mod && ['c', 'v', 'x', 'a', 'p', 's', 'u', 'f', 'g', 'r', 'j'].includes(k)) ||
      k === 'f12' || k === 'f5' || k === 'f11' || (mod && e.shiftKey && ['i', 'j', 'c', 's'].includes(k));
    if (blocked) {
      e.preventDefault();
      minor('SHORTCUT', 'Used shortcut ' + (e.ctrlKey ? 'Ctrl+' : '') + (e.metaKey ? 'Cmd+' : '') + (e.shiftKey ? 'Shift+' : '') + e.key, false);
    }
  });
  document.addEventListener('keyup', (e) => {
    if (running && e.key === 'PrintScreen') minor('PRINTSCREEN', 'Pressed PrintScreen', true);
  });

  window.addEventListener('beforeunload', (e) => {
    if (running && !finished) { e.preventDefault(); e.returnValue = ''; }
  });

  // ---------- Login page ----------
  function isMobile() {
    const ua = navigator.userAgent;
    return /Android|iPhone|iPad|iPod|Mobile/i.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
  }

  function loginValid() {
    return $('inName').value.trim() && $('inPid').value.trim() &&
      (!INFO || !INFO.needCode || $('inCode').value.trim()) && $('inConsent').checked && INFO;
  }
  ['inName', 'inPid', 'inCode'].forEach((id) => $(id).addEventListener('input', () => { $('btnToCheck').disabled = !loginValid(); }));
  $('inConsent').addEventListener('change', () => { $('btnToCheck').disabled = !loginValid(); });

  async function init() {
    if (!CFG.API_URL || /PASTE_YOUR/.test(CFG.API_URL)) {
      $('subtitle').textContent = '⚠ This website is not set up yet: paste the Apps Script URL into config.js.';
      return;
    }
    try { $('inName').value = localStorage.getItem('quiz_name') || ''; $('inPid').value = localStorage.getItem('quiz_pid') || ''; } catch (_) {}
    try {
      const r = await fetch(CFG.API_URL).then((x) => x.json());
      if (!r.ok) throw new Error(r.error);
      INFO = r;
    } catch (e) {
      $('subtitle').textContent = '⚠ Cannot reach the quiz server. Check your internet connection and refresh the page.';
      return;
    }
    document.title = INFO.title;
    $('title').textContent = INFO.title;
    $('subtitle').textContent = INFO.questionCount + ' questions · ' + INFO.durationMinutes + ' minutes' +
      (INFO.open ? '' : '  |  ⏳ The quiz is not open yet. Wait for the organisers.');
    $('ruleMax').textContent = INFO.maxViolations + ' violations = your quiz is submitted automatically.';
    $('codeWrap').classList.toggle('hidden', !INFO.needCode);
    $('btnToCheck').disabled = !loginValid();
    if (isMobile() && !INFO.allowMobile) {
      $('loginErr').textContent = 'Please use a computer (Chrome or Edge). Phones and tablets are not allowed.';
      $('btnToCheck').disabled = true;
      $('btnToCheck').dataset.blocked = '1';
    }
  }

  $('btnToCheck').addEventListener('click', async () => {
    if (!loginValid() || $('btnToCheck').dataset.blocked) return;
    pname = $('inName').value.trim();
    pid = $('inPid').value.trim().toUpperCase();
    pcode = $('inCode').value.trim();
    try { localStorage.setItem('quiz_name', pname); localStorage.setItem('quiz_pid', pid); } catch (_) {}
    show('sCheck');
    setCk('ckFs', fsSupported());
    checkScreens();
    screenTimer = setInterval(checkScreens, 2000);
    await openMedia();
    updateStartBtn();
  });

  // ---------- Device check ----------
  function setCk(id, ok) {
    const el = $(id);
    el.textContent = ok ? '✓' : '✗';
    el.className = 'st ' + (ok ? 'ok' : 'bad');
  }
  let multiScreen = false;
  function checkScreens() {
    multiScreen = window.screen && window.screen.isExtended === true;
    setCk('ckScreen', !multiScreen);
    updateStartBtn();
  }
  function updateStartBtn() {
    const ok = camOk && micHeard && fsSupported() && !multiScreen;
    $('btnStart').disabled = !ok;
    if (multiScreen) $('checkErr').textContent = 'A second screen is connected. Please disconnect any external monitor.';
    else if (camOk && !micHeard) $('checkErr').textContent = 'Please say something so we can check your microphone.';
    else if (camOk && micHeard) $('checkErr').textContent = '';
  }
  $('btnRetryCam').addEventListener('click', async () => { await openMedia(); updateStartBtn(); });

  $('btnStart').addEventListener('click', async () => {
    if ($('btnStart').disabled) return;
    $('btnStart').disabled = true;
    enterFs(); // must enter full screen right inside the click
    overlay('loading', 'Preparing your quiz…', 'This can take a few seconds. Please wait and do not refresh the page.', [], false);
    const flags = [];
    if (navigator.webdriver) flags.push('Browser is controlled by an automation tool (webdriver)');
    const device = navigator.userAgent.slice(0, 200) + ' | ' + screen.width + 'x' + screen.height;
    let r;
    try {
      r = await api('start', { pid, name: pname, code: pcode, device, flags: flags.join(';') });
    } catch (_) {
      r = { ok: false, error: 'Network error. Please try again.' };
    }
    if (!r.ok) {
      hideOverlay();
      exitFs();
      $('checkErr').textContent = r.error || 'Could not start';
      $('btnStart').disabled = false;
      return;
    }
    if (r.status && r.status !== 'IN_PROGRESS') { finish(r.status, r); return; }
    clearInterval(screenTimer);
    beginQuiz(r);
  });

  // ---------- Quiz ----------
  function ansKey() { return 'quiz_ans_' + pid + '_' + P.startedAt; }

  function beginQuiz(r) {
    if (overlayKind === 'loading') hideOverlay();
    P = r;
    offset = r.serverNow - Date.now();
    deadline = r.startedAt + r.durationMs;
    maxV = r.maxViolations;
    violations = r.violations || 0;
    let local = {};
    try { local = JSON.parse(localStorage.getItem(ansKey()) || '{}'); } catch (_) {}
    answers = Object.assign({}, r.answers || {}, local);
    idx = 0;
    $('qTitle').textContent = r.title + ' — ' + r.name;
    $('btnPrev').classList.toggle('hidden', !r.allowBack);
    updateBadge();
    show('sQuiz');
    running = true;
    renderQ();
    window.scrollTo(0, 0);
    tick();
    tickTimer = setInterval(tick, 250);
    hbTimer = setInterval(heartbeat, r.snapshotMs);
    setTimeout(heartbeat, 3000);
    if (r.resumed) {
      overlay('warn', 'You re-entered the quiz', 'You had already started, so re-entering counts as 1 violation (now ' + violations + '/' + maxV + ').\nYour questions and answers are kept; the timer did not pause.', [
        { label: 'Continue', cls: 'primary', onClick: () => { hideOverlay(); if (!isFs()) enterFs(); setTimeout(ensureState, 400); } }
      ], true);
    } else {
      setTimeout(ensureState, 800);
    }
  }

  function renderQ() {
    const qs = P.questions;
    const q = qs[idx];
    $('qNo').textContent = 'Question ' + (idx + 1) + ' of ' + qs.length;
    $('qText').textContent = q.text;
    const img = $('qImg');
    if (q.image) { img.src = q.image; img.classList.remove('hidden'); } else { img.removeAttribute('src'); img.classList.add('hidden'); }
    const box = $('qOpts');
    box.innerHTML = '';
    q.options.forEach((o, i) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'opt' + (answers[q.id] === o.key ? ' sel' : '');
      const k = document.createElement('span'); k.className = 'k'; k.textContent = 'ABCDE'[i];
      const x = document.createElement('span'); x.className = 'x'; x.textContent = o.text;
      b.append(k, x);
      b.onclick = () => choose(q.id, o.key);
      box.append(b);
    });
    $('btnPrev').disabled = idx === 0;
    $('btnNext').textContent = idx === qs.length - 1 ? 'Last question' : 'Next →';
    $('btnNext').disabled = idx === qs.length - 1;
    renderPalette();
  }

  function renderPalette() {
    const pal = $('palette');
    pal.innerHTML = '';
    P.questions.forEach((q, i) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = i + 1;
      b.className = (answers[q.id] ? 'done' : '') + (i === idx ? ' cur' : '');
      if (!P.allowBack && i < idx) b.disabled = true;
      b.onclick = () => { if (!P.allowBack && i < idx) return; idx = i; renderQ(); };
      pal.append(b);
    });
    const n = Object.keys(answers).filter((k) => P.questions.some((q) => q.id === k)).length;
    $('progress').textContent = 'Answered ' + n + ' / ' + P.questions.length;
  }

  function choose(qid, key) {
    if (!running) return;
    answers[qid] = key;
    try { localStorage.setItem(ansKey(), JSON.stringify(answers)); } catch (_) {}
    renderQ();
  }

  $('btnPrev').addEventListener('click', () => { if (idx > 0 && P.allowBack) { idx--; renderQ(); window.scrollTo(0, 0); } });
  $('btnNext').addEventListener('click', () => { if (idx < P.questions.length - 1) { idx++; renderQ(); window.scrollTo(0, 0); } });

  function tick() {
    const left = deadline - (Date.now() + offset);
    const s = Math.max(0, Math.ceil(left / 1000));
    $('timer').textContent = String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0');
    $('timer').classList.toggle('low', s <= 300);
    if (left <= 0 && running) submit('TIME_UP');
  }

  async function heartbeat() {
    if (!running) return;
    // send events that failed earlier first
    while (pending.length) {
      const ev = pending[0];
      try { const r = await api('event', ev, 1); pending.shift(); handleServerStatus(r); } catch (_) { break; }
    }
    if (!running) return;
    const photo = snap();
    if (photo && lastBrightness < 18 && Date.now() - lastDarkEvt > 120000) {
      lastDarkEvt = Date.now();
      sendEvent('CAM_DARK', 'Camera image almost black (possibly covered)', false, true);
    }
    try {
      const r = await api('heartbeat', { pid, answers, photo, level: Math.round(peakLevel * 1000) / 1000 }, 1);
      peakLevel = 0;
      if (r && r.ok && r.serverNow) offset = r.serverNow - Date.now();
      handleServerStatus(r);
    } catch (_) {}
  }

  $('btnSubmit').addEventListener('click', () => {
    if (!running) return;
    const n = P.questions.filter((q) => answers[q.id]).length;
    const left = P.questions.length - n;
    overlay('confirm', 'Submit your quiz?', 'You have answered ' + n + ' of ' + P.questions.length + ' questions' + (left ? '; ' + left + ' unanswered.' : '.') + '\nYou cannot change your answers after submitting.', [
      { label: 'Back to the quiz', onClick: () => { hideOverlay(); ensureState(); } },
      { label: 'Submit', cls: 'danger', onClick: () => submit('SUBMIT') }
    ], false);
  });

  async function submit(reason) {
    if (submitting || finished) return;
    submitting = true;
    running = false;
    clearInterval(hbTimer);
    overlay('submitting', 'Submitting…', 'Please do not close this page.', [], false);
    for (let i = 0; i < 8; i++) {
      try {
        const r = await api('submit', { pid, answers, reason }, 1);
        if (r && r.ok) { finish(r.status, r); return; }
      } catch (_) {}
      await sleep(Math.min(8000, 1000 * (i + 1)));
    }
    submitting = false;
    overlay('retry', 'Submission failed', 'Network problem. Your answers are saved on this computer. Check your connection and press Retry.', [
      { label: 'Retry', cls: 'primary', onClick: () => submit(reason) }
    ], true);
  }

  function finish(status, r) {
    finished = true;
    running = false;
    clearInterval(hbTimer); clearInterval(tickTimer); clearInterval(levelTimer); clearInterval(screenTimer);
    stopMedia();
    hideOverlay();
    exitFs();
    try { if (P) localStorage.removeItem(ansKey()); } catch (_) {}
    const map = {
      SUBMITTED: ['✅', 'Submitted', 'Thank you for taking part. You may close this page.'],
      AUTO_SUBMITTED: ['⚠️', 'Automatically submitted', 'You reached the violation limit, so your quiz was submitted automatically. Contact the organisers if you have questions.'],
      TIME_UP: ['⏰', 'Time is up', 'Your time ran out and your quiz was submitted automatically.']
    };
    const m = map[status] || map.SUBMITTED;
    $('doneIco').textContent = m[0];
    $('doneTitle').textContent = m[1];
    $('doneMsg').textContent = m[2];
    if (r && r.score !== undefined && r.score !== '') {
      $('doneScore').textContent = r.score + ' / ' + r.total;
      $('doneScore').classList.remove('hidden');
    }
    show('sDone');
  }

  init();
})();
