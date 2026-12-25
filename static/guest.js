/* TOEZ 번호 없는 QR 웨이팅 — 손님 화면 (등록 폼 + 나의 대기표) */
(() => {
  'use strict';

  const body = document.body;
  const page = body.dataset.page || 'entry';
  const TOKEN = body.dataset.token || '';
  const CALL_WINDOW = parseInt(body.dataset.callWindow, 10) || 300;

  const TOKEN_KEY = 'toez_token_v1';
  const ALERT_KEY = 'toez_alert_v1';
  const POLL_MS = 3000;

  const $ = (id) => document.getElementById(id);
  const storage = {
    get(key) { try { return localStorage.getItem(key); } catch (e) { return null; } },
    set(key, value) { try { localStorage.setItem(key, value); } catch (e) {} },
    remove(key) { try { localStorage.removeItem(key); } catch (e) {} },
  };

  const state = {
    party: 2,
    isOpen: true,
    ticket: null,
    fetchedAt: 0,
    lastCallCount: 0,
    alertPref: storage.get(ALERT_KEY) === '1',
    lastAlertAt: 0,
    cancelStep: false,
    submitting: false,
    stopped: false,
  };

  const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const isStandalone = window.matchMedia('(display-mode: standalone)').matches ||
    window.navigator.standalone === true;
  const cap = {
    notify: 'Notification' in window,
    vibrate: typeof navigator.vibrate === 'function',
    audio: !!(window.AudioContext || window.webkitAudioContext),
  };

  // ------------------------------------------------------------------ utils
  function fmtClock(iso) {
    const text = (iso || '').slice(11, 16);
    return text || '--:--';
  }

  function fmtMMSS(totalSeconds) {
    const s = Math.max(0, Math.round(totalSeconds));
    return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
  }

  function setHidden(node, hidden) {
    if (node) node.classList.toggle('hidden', !!hidden);
  }

  async function api(path, options) {
    const opts = Object.assign({ credentials: 'same-origin', cache: 'no-store' }, options || {});
    opts.headers = Object.assign({ Accept: 'application/json' }, opts.headers || {});
    try {
      const res = await fetch(path, opts);
      let data = {};
      try { data = await res.json(); } catch (e) {}
      return { ok: res.ok, status: res.status, data: data || {} };
    } catch (e) {
      return { ok: false, status: 0, data: { message: '연결이 불안정해요. 잠시 뒤 다시 시도해 주세요.' } };
    }
  }

  function postJSON(path, payload) {
    return api(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload || {}),
    });
  }

  // ============================================================ ENTRY (등록)
  function initEntry() {
    // 이 기기에 아직 살아 있는 대기표가 있으면 그 화면으로 돌려보낸다.
    const saved = storage.get(TOKEN_KEY);
    if (saved && /^[A-Za-z0-9_-]{16,64}$/.test(saved)) {
      api('/api/tickets/' + encodeURIComponent(saved)).then((res) => {
        const t = res.data && res.data.ticket;
        if (res.ok && t && (t.status === 'waiting' || t.status === 'called')) {
          location.replace('/t/' + encodeURIComponent(saved));
        } else if (res.status === 404 || (t && (t.status === 'seated' || t.status === 'passed' || t.status === 'cancelled'))) {
          storage.remove(TOKEN_KEY);
        }
      });
    }

    const partyGrid = $('partyGrid');
    partyGrid.addEventListener('click', (event) => {
      const btn = event.target.closest('.party-btn');
      if (!btn) return;
      state.party = parseInt(btn.dataset.n, 10) || 2;
      partyGrid.querySelectorAll('.party-btn').forEach((node) => {
        const on = node === btn;
        node.classList.toggle('selected', on);
        node.setAttribute('aria-pressed', on ? 'true' : 'false');
      });
    });

    const nameInput = $('nameInput');
    const nameError = $('nameError');
    nameInput.addEventListener('input', () => setHidden(nameError, true));
    nameInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        register();
      }
    });

    $('registerBtn').addEventListener('click', register);
    refreshStatus();
    setInterval(refreshStatus, 5000);
  }

  function showNameError(message) {
    const node = $('nameError');
    node.textContent = message;
    setHidden(node, false);
  }

  async function refreshStatus() {
    const res = await api('/api/status');
    if (!res.ok || !res.data.ok) return;
    const data = res.data;
    state.isOpen = !!data.is_open;
    $('stWaiting').textContent = data.waiting_count;
    $('stWindow').textContent = Math.round((data.call_window_seconds || CALL_WINDOW) / 60);
    $('nextCode').textContent = data.next_seq_code || '#01';
    setHidden($('closedBanner'), state.isOpen);
    const btn = $('registerBtn');
    if (!state.submitting) {
      btn.disabled = !state.isOpen;
      btn.textContent = state.isOpen ? '웨이팅 등록하기' : '지금은 접수 마감 중';
    }
  }

  async function register() {
    if (state.submitting) return;
    const nameInput = $('nameInput');
    const name = nameInput.value.replace(/\s+/g, ' ').trim();

    if (!name) {
      showNameError('호출 이름을 적어 주세요. (별명도 좋아요)');
      nameInput.focus();
      return;
    }
    if (Array.from(name).length > 12) {
      showNameError('호출 이름은 12자까지 적을 수 있어요.');
      nameInput.focus();
      return;
    }

    const btn = $('registerBtn');
    state.submitting = true;
    btn.disabled = true;
    btn.textContent = '등록하는 중…';

    const res = await postJSON('/api/tickets', { name: name, party_size: state.party });

    if (res.ok && res.data.token) {
      storage.set(TOKEN_KEY, res.data.token);
      location.href = '/t/' + encodeURIComponent(res.data.token);
      return;
    }

    state.submitting = false;
    btn.disabled = false;
    btn.textContent = '웨이팅 등록하기';
    showNameError(res.data.message || '등록에 실패했어요. 잠시 뒤 다시 시도해 주세요.');
    if (res.status === 409 || res.status === 429) refreshStatus();
  }

  // ============================================================ TICKET (대기표)
  let audioCtx = null;
  let chimeAudio = null;
  let audioUnlocked = false;
  let wakeLock = null;
  let pollTimer = null;
  let tickTimer = null;
  let alarmTimer = null;

  function initTicket() {
    const alertBtn = $('alertBtn');
    alertBtn.addEventListener('click', enableAlerts);

    $('cancelBtn').addEventListener('click', () => {
      state.cancelStep = true;
      renderTicket();
    });
    $('cancelNo').addEventListener('click', () => {
      state.cancelStep = false;
      renderTicket();
    });
    $('cancelYes').addEventListener('click', cancelTicket);
    $('newTicketBtn').addEventListener('click', () => {
      storage.remove(TOKEN_KEY);
      location.href = '/';
    });

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        if (state.alertPref) requestWakeLock();
        fetchTicket();
      }
    });

    if (state.alertPref) {
      // 저장된 설정이 있으면 소리 잠금 해제를 시도(사용자 탭 전에는 브라우저가 잠가 둘 수 있음)
      ensureAudio().then(renderAlertState);
    }

    fetchTicket();
    pollTimer = setInterval(fetchTicket, POLL_MS);
    tickTimer = setInterval(updateCountdown, 500);
    alarmTimer = setInterval(maybeRepeatAlert, 1000);
  }

  function stopAll() {
    state.stopped = true;
    if (pollTimer) clearInterval(pollTimer);
    if (tickTimer) clearInterval(tickTimer);
    if (alarmTimer) clearInterval(alarmTimer);
    document.body.classList.remove('is-called');
  }

  async function fetchTicket() {
    if (state.stopped) return;
    const res = await api('/api/tickets/' + encodeURIComponent(TOKEN));
    if (state.stopped) return;
    if (res.status === 404) {
      handleNotFound();
      return;
    }
    if (!res.ok || !res.data.ticket) return;
    applyTicket(res.data.ticket);
  }

  function applyTicket(ticket) {
    const prev = state.ticket;
    state.ticket = ticket;
    state.fetchedAt = Date.now();

    const isCalled = ticket.status === 'called';
    if (prev) {
      const newlyCalled = isCalled && (prev.status !== 'called' || ticket.call_count > state.lastCallCount);
      if (newlyCalled) fireCallAlert('transition');
    } else if (isCalled && state.alertPref) {
      fireCallAlert('initial');
    }
    state.lastCallCount = ticket.call_count;

    if (ticket.status === 'waiting' || ticket.status === 'called') {
      state.cancelStep = false;
      renderTicket();
    } else {
      renderTicket();
      showDoneForStatus(ticket);
      stopAll();
    }
  }

  function handleNotFound() {
    stopAll();
    storage.remove(TOKEN_KEY);
    $('liveBox').classList.add('hidden');
    $('doneBox').classList.remove('hidden');
    $('newTicketBtn').classList.remove('hidden');
    $('ticketSlip').classList.remove('calling');
    $('doneIcon').textContent = '?';
    $('doneTitle').textContent = '대기표를 찾을 수 없어요';
    $('doneDesc').textContent = '이미 정리된 대기표예요. 새 대기표를 뽑아 주세요.';
    const pill = $('statePill');
    pill.className = 'state-pill state-cancelled';
    pill.textContent = '종료됨';
  }

  function showDoneForStatus(ticket) {
    const copy = {
      seated: {
        icon: '✓',
        title: '입장 완료',
        desc: ticket.name + ' 님, 자리로 안내해 드릴게요. 맛있게 즐기세요!',
        pill: '입장 완료',
      },
      passed: {
        icon: '⏱',
        title: '자동 패스됨',
        desc: '호출 후 ' + Math.round(CALL_WINDOW / 60) + '분이 지나 대기표가 닫혔어요. 아직 매장 근처에 계시면 카운터에 말씀해 주세요.',
        pill: '시간 초과',
      },
      cancelled: {
        icon: '×',
        title: '대기 취소 완료',
        desc: '대기표를 취소했어요. 다시 줄 서려면 새 대기표를 뽑아 주세요.',
        pill: '취소됨',
      },
    }[ticket.status] || { icon: '·', title: '대기 종료', desc: '', pill: '종료됨' };

    $('liveBox').classList.add('hidden');
    $('doneBox').classList.remove('hidden');
    $('newTicketBtn').classList.remove('hidden');
    $('ticketSlip').classList.remove('calling');
    $('doneIcon').textContent = copy.icon;
    $('doneTitle').textContent = copy.title;
    $('doneDesc').textContent = copy.desc;

    const pill = $('statePill');
    pill.className = 'state-pill ' + pillClass(ticket.status);
    pill.textContent = copy.pill;
  }

  function pillClass(status) {
    return {
      waiting: 'state-waiting',
      called: 'state-called',
      seated: 'state-seated',
      passed: 'state-passed',
      cancelled: 'state-cancelled',
    }[status] || 'state-waiting';
  }

  function statusLabel(status) {
    return {
      waiting: '대기 중',
      called: '호출 중!',
      seated: '입장 완료',
      passed: '자동 패스',
      cancelled: '취소됨',
    }[status] || status;
  }

  function renderTicket() {
    const t = state.ticket;
    if (!t) return;
    const status = t.status;
    const active = status === 'waiting' || status === 'called';
    const called = status === 'called';

    document.body.classList.toggle('is-called', called);
    $('ticketSlip').classList.toggle('calling', called);

    $('tName').textContent = t.name;
    $('tSeq').textContent = t.seq_code;
    $('tMeta').textContent = t.party_size + '명 · ' + fmtClock(t.created_at) + ' 등록';

    const pill = $('statePill');
    pill.className = 'state-pill ' + pillClass(status);
    pill.textContent = statusLabel(status);

    if (!active) return;

    $('liveBox').classList.remove('hidden');
    $('doneBox').classList.add('hidden');
    $('newTicketBtn').classList.add('hidden');

    $('tWaiting').textContent = t.waiting_count;
    $('tAhead').textContent = t.ahead;
    setHidden($('callout'), !called);
    if (called) {
      $('calloutText').textContent = t.name + ' 님, 카운터로 와 주세요. ' +
        Math.round(CALL_WINDOW / 60) + '분 안에 안 오시면 자동 패스돼요.';
    }

    setHidden($('ticketActions'), state.cancelStep);
    setHidden($('cancelConfirm'), !state.cancelStep);

    renderAlertState();
    updateCountdown();
  }

  function updateCountdown() {
    const t = state.ticket;
    if (!t) return;
    const label = $('tLeftLabel');
    const val = $('tLeftVal');
    if (t.status !== 'called') {
      label.textContent = '호출 후';
      val.textContent = fmtMMSS(CALL_WINDOW);
      val.classList.remove('is-urgent');
      return;
    }
    const elapsed = (Date.now() - state.fetchedAt) / 1000;
    const left = Math.max(0, (t.seconds_left || 0) - elapsed);
    label.textContent = '남은 시간';
    val.textContent = fmtMMSS(Math.ceil(left));
    val.classList.toggle('is-urgent', left <= 60);
  }

  async function cancelTicket() {
    const btn = $('cancelYes');
    btn.disabled = true;
    btn.textContent = '취소하는 중…';
    const res = await postJSON('/api/tickets/' + encodeURIComponent(TOKEN) + '/cancel');
    btn.disabled = false;
    btn.textContent = '취소하기';
    if (res.ok && res.data.ticket) {
      storage.remove(TOKEN_KEY);
      state.cancelStep = false;
      applyTicket(res.data.ticket);
    } else if (res.status === 404) {
      handleNotFound();
    } else if (res.data && res.data.ticket) {
      applyTicket(res.data.ticket);
    } else {
      state.cancelStep = false;
      renderTicket();
    }
  }

  // ------------------------------------------------------------ 알림 (소리·진동·브라우저 알림)

  function getChimeAudio() {
    if (chimeAudio) return chimeAudio;
    try {
      const a = new Audio('/static/chime.mp3');
      a.preload = 'auto';
      a.volume = 1.0;
      a.playsInline = true;
      chimeAudio = a;
      return a;
    } catch (e) {
      return null;
    }
  }

  function ensureAudio() {
    const a = getChimeAudio();
    if (a) {
      try {
        a.currentTime = 0;
        const p = a.play();
        if (p && typeof p.then === 'function') {
          return p.then(() => { audioUnlocked = true; return true; }).catch(() => ensureWebAudio());
        }
        audioUnlocked = true;
        return Promise.resolve(true);
      } catch (e) {}
    }
    return ensureWebAudio();
  }

  function ensureWebAudio() {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return Promise.resolve(false);
    if (!audioCtx) {
      try { audioCtx = new AC(); } catch (e) { return Promise.resolve(false); }
    }
    if (audioCtx.state === 'running') {
      audioUnlocked = true;
      return Promise.resolve(true);
    }
    try {
      return audioCtx.resume().then(() => {
        audioUnlocked = audioCtx.state === 'running';
        return audioUnlocked;
      }).catch(() => false);
    } catch (e) {
      return Promise.resolve(false);
    }
  }

  function playChime() {
    const a = getChimeAudio();
    if (a) {
      try {
        a.pause();
        a.currentTime = 0;
        a.volume = 1.0;
        const p = a.play();
        if (p && typeof p.then === 'function') {
          p.then(() => { audioUnlocked = true; }).catch(() => playWebAudioChime());
        }
        return;
      } catch (e) {}
    }
    playWebAudioChime();
  }

  function playWebAudioChime() {
    if (!audioCtx || audioCtx.state !== 'running') return;
    const ctx = audioCtx;
    const t0 = ctx.currentTime + 0.05;
    const notes = [659.25, 830.61, 987.77, 1318.51]; // E5-G#5-B5-E6 또렷한 카페 종소리
    [0, 1.2].forEach((offset) => {
      notes.forEach((freq, i) => {
        const start = t0 + offset + i * 0.14;
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'triangle';
        osc.frequency.setValueAtTime(freq, start);
        gain.gain.setValueAtTime(0.0001, start);
        gain.gain.exponentialRampToValueAtTime(0.55, start + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.9);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(start);
        osc.stop(start + 0.95);
      });
    });
  }

  function vibrateCall() {
    if (!cap.vibrate) return;
    try { navigator.vibrate([260, 120, 260, 120, 480]); } catch (e) {}
  }

  function sendNotification(ticket) {
    if (!cap.notify || Notification.permission !== 'granted') return;
    try {
      const title = '토오즈 차례예요! ' + ticket.name + ' 님';
      const text = ticket.seq_code + ' · ' + ticket.party_size + '명 — 카운터로 와 주세요. ' +
        Math.round(CALL_WINDOW / 60) + '분 안에 안 오시면 자동 패스돼요.';
      const notification = new Notification(title, {
        body: text,
        icon: '/static/icon-192.png',
        badge: '/static/icon-192.png',
        tag: 'toez-call-' + TOKEN.slice(0, 8),
        renotify: true,
      });
      notification.onclick = () => {
        window.focus();
        notification.close();
      };
    } catch (e) {}
  }

  function fireCallAlert() {
    state.lastAlertAt = Date.now();
    playChime();
    vibrateCall();
    if (state.ticket) sendNotification(state.ticket);
  }

  function maybeRepeatAlert() {
    const t = state.ticket;
    if (!t || t.status !== 'called') return;
    if (!state.alertPref) return;
    if (Date.now() - state.lastAlertAt < 25000) return;
    const elapsed = (Date.now() - state.fetchedAt) / 1000;
    if ((t.seconds_left || 0) - elapsed <= 3) return;
    fireCallAlert();
  }

  async function enableAlerts() {
    state.alertPref = true;
    storage.set(ALERT_KEY, '1');
    requestWakeLock();

    // 오디오 잠금 해제는 사용자 탭과 같은 순간에 MP3를 바로 재생해야 iOS에서도 확실히 들린다.
    const audioPromise = ensureAudio();
    if (cap.notify && Notification.permission === 'default') {
      try { await Notification.requestPermission(); } catch (e) {}
    }
    await audioPromise;
    if (cap.vibrate) {
      try { navigator.vibrate(90); } catch (e) {}
    }
    renderAlertState();
  }

  function renderAlertState() {
    const btn = $('alertBtn');
    const statusNode = $('alertStatus');
    const helpNode = $('alertHelp');
    if (!btn || !statusNode) return;

    const audioReady = audioUnlocked || !!(audioCtx && audioCtx.state === 'running');
    const notifyText = !cap.notify
      ? (isIOS && !isStandalone ? '브라우저 알림은 홈 화면에 추가하면 켜져요' : '이 브라우저는 알림 미지원')
      : Notification.permission === 'granted'
        ? '브라우저 알림 켜짐'
        : Notification.permission === 'denied'
          ? '브라우저 알림이 차단되어 있어요'
          : '브라우저 알림을 허용해 주세요';
    const vibrateText = cap.vibrate ? '진동 켜짐' : (isIOS ? '아이폰은 진동 미지원' : '진동 미지원');
    const audioText = audioReady ? '차임 소리 켜짐' : (cap.audio ? '차임 소리는 버튼을 누르면 켜져요' : '소리 미지원');

    if (state.alertPref) {
      btn.textContent = '차임 소리 다시 듣기';
      btn.classList.add('is-on');
      statusNode.textContent = audioText + ' · ' + vibrateText + ' · ' + notifyText;
      btn.setAttribute('aria-pressed', 'true');
    } else {
      btn.textContent = '알림 · 진동 켜기';
      btn.classList.remove('is-on');
      statusNode.textContent = '버튼을 누르면 진동 · 차임 소리 · 브라우저 알림을 켜요';
      btn.setAttribute('aria-pressed', 'false');
    }

    if (isIOS && !isStandalone) {
      helpNode.textContent = '아이폰은 화면을 끄거나 다른 앱을 열면 알림이 멈춰요. 대기 중에는 이 화면을 켜 두고, 공유 → ‘홈 화면에 추가’로 열어 두는 게 가장 안정적이에요.';
    } else if (isIOS && isStandalone) {
      helpNode.textContent = '홈 화면 앱으로 열려 있어요. 화면을 켜 둔 동안에는 차임 소리와 브라우저 알림으로 알려드려요.';
    } else {
      helpNode.textContent = '호출되면 화면이 레몬색으로 반짝하고, 차임 소리·진동·브라우저 알림으로 알려드려요. 대기 중에는 이 화면을 켜 두세요.';
    }
  }

  async function requestWakeLock() {
    if (!('wakeLock' in navigator)) return;
    try {
      if (wakeLock && !wakeLock.released) return;
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; });
    } catch (e) {}
  }

  // ------------------------------------------------------------------ start
  if (page === 'ticket' && TOKEN) {
    initTicket();
  } else {
    initEntry();
  }
})();
