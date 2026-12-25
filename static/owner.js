/* TOEZ 번호 없는 QR 웨이팅 — 사장님 카운터 화면 */
(() => {
  'use strict';

  const POLL_MS = 3000;

  const $ = (id) => document.getElementById(id);

  const state = {
    loggedIn: false,
    open: true,
    tickets: [],
    history: [],
    stats: { waiting: 0, called: 0, seated: 0, passed: 0, cancelled: 0, total: 0 },
    pinIsDefault: false,
    fetchedAt: 0,
    signature: '',
    resetStep: false,
    pollTimer: null,
    tickTimer: null,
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

  let toastTimer = null;
  function showToast(message) {
    const node = $('toast');
    node.textContent = message;
    node.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => node.classList.add('hidden'), 2400);
  }

  // ------------------------------------------------------------------ 로그인 / 화면 전환
  function showLogin(message) {
    state.loggedIn = false;
    stopPolling();
    setHidden($('dashView'), true);
    setHidden($('loginView'), false);
    const err = $('loginError');
    if (message) {
      err.textContent = message;
      setHidden(err, false);
    } else {
      setHidden(err, true);
    }
    $('pinInput').value = '';
    if (!message) $('pinInput').focus();
  }

  function showDash() {
    setHidden($('loginView'), true);
    setHidden($('dashView'), false);
    startPolling();
  }

  function showLoginError(message) {
    const err = $('loginError');
    err.textContent = message;
    setHidden(err, false);
  }

  async function submitLogin(event) {
    event.preventDefault();
    const btn = $('loginBtn');
    const pin = $('pinInput').value.trim();
    if (!pin) {
      showLoginError('PIN을 입력해 주세요.');
      $('pinInput').focus();
      return;
    }
    btn.disabled = true;
    btn.textContent = '확인 중…';
    const res = await postJSON('/api/owner/login', { pin: pin });
    btn.disabled = false;
    btn.textContent = '들어가기';
    if (res.ok && res.data.ok) {
      $('pinInput').value = '';
      setHidden($('loginError'), true);
      state.loggedIn = true;
      state.signature = '';
      showDash();
      await fetchTickets();
      return;
    }
    showLoginError(res.data.message || 'PIN을 확인하지 못했어요.');
    $('pinInput').select();
  }

  function sessionExpired() {
    showLogin('로그인이 만료됐어요. PIN을 다시 입력해 주세요.');
  }

  async function logout() {
    await postJSON('/api/owner/logout');
    state.signature = '';
    showLogin('');
  }

  // ------------------------------------------------------------------ 데이터
  function startPolling() {
    stopPolling();
    state.pollTimer = setInterval(() => {
      if (!document.hidden) fetchTickets();
    }, POLL_MS);
    state.tickTimer = setInterval(updateCountdowns, 500);
  }

  function stopPolling() {
    if (state.pollTimer) clearInterval(state.pollTimer);
    if (state.tickTimer) clearInterval(state.tickTimer);
    state.pollTimer = null;
    state.tickTimer = null;
  }

  async function fetchTickets() {
    if (!state.loggedIn) return;
    const res = await api('/api/owner/tickets');
    if (res.status === 401) {
      sessionExpired();
      return;
    }
    if (!res.ok || !res.data.ok) return;
    applyData(res.data);
  }

  function signatureOf(data) {
    return JSON.stringify({
      open: data.is_open,
      pin: data.pin_is_default,
      stats: data.stats,
      tickets: (data.tickets || []).map((t) => [t.id, t.name, t.party_size, t.seq, t.status, t.created_at, t.called_at, t.call_count]),
      history: (data.history || []).map((t) => [t.id, t.name, t.party_size, t.seq, t.status, t.closed_at]),
    });
  }

  function applyData(data) {
    state.open = !!data.is_open;
    state.tickets = data.tickets || [];
    state.history = data.history || [];
    state.stats = data.stats || state.stats;
    state.pinIsDefault = !!data.pin_is_default;
    state.fetchedAt = Date.now();

    $('oWaiting').textContent = state.stats.waiting;
    $('oCalled').textContent = state.stats.called;
    $('oSeated').textContent = state.stats.seated;
    $('nextSeqHint').textContent = '다음 번호 ' + (data.next_seq_code || '#01');
    setHidden($('defaultPinBanner'), !state.pinIsDefault);

    const toggle = $('toggleOpenBtn');
    toggle.classList.toggle('closed', !state.open);
    toggle.textContent = state.open ? '접수 중 · 누르면 마감' : '접수 마감됨 · 누르면 다시 열기';

    const sig = signatureOf(data);
    if (sig !== state.signature) {
      state.signature = sig;
      renderQueue();
      renderHistory();
    }
    renderResetConfirm();
    updateCountdowns();
  }

  // ------------------------------------------------------------------ 렌더링
  function stateText(ticket) {
    return ticket.status === 'called' ? '호출 중' : '대기 중';
  }

  function buildCard(ticket) {
    const li = document.createElement('li');
    li.className = 'queue-card' + (ticket.status === 'called' ? ' is-called' : '');
    li.dataset.id = String(ticket.id);

    const top = document.createElement('div');
    top.className = 'q-top';

    const who = document.createElement('div');
    who.className = 'q-who';
    const name = document.createElement('span');
    name.className = 'q-name';
    name.textContent = ticket.name;
    const seq = document.createElement('span');
    seq.className = 'q-seq';
    seq.textContent = ticket.seq_code;
    who.append(name, seq);

    const badge = document.createElement('span');
    badge.className = 'q-state q-count';
    badge.textContent = stateText(ticket);

    top.append(who, badge);

    const meta = document.createElement('div');
    meta.className = 'q-meta';
    const parts = [ticket.party_size + '명', fmtClock(ticket.created_at) + ' 등록'];
    if (ticket.call_count > 1) parts.push('재호출 ' + (ticket.call_count - 1) + '회');
    meta.textContent = parts.join(' · ');

    const actions = document.createElement('div');
    actions.className = 'q-actions';
    [
      ['call', ticket.status === 'called' ? '재호출' : '호출'],
      ['seat', '입장'],
      ['pass', '패스'],
    ].forEach(([action, label]) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'act-btn ' + action;
      btn.dataset.act = action;
      btn.textContent = label;
      actions.append(btn);
    });

    li.append(top, meta, actions);
    return li;
  }

  function renderQueue() {
    const list = $('queueList');
    list.textContent = '';
    state.tickets.forEach((ticket) => list.append(buildCard(ticket)));
    setHidden($('queueEmpty'), state.tickets.length > 0);
  }

  function buildHistoryItem(ticket) {
    const li = document.createElement('li');
    li.className = 'history-item';

    const who = document.createElement('span');
    who.className = 'history-who';
    who.textContent = ticket.name;
    const small = document.createElement('small');
    small.textContent = ticket.seq_code + ' · ' + ticket.party_size + '명';
    who.append(small);

    const right = document.createElement('span');
    right.className = 'history-right';
    const time = document.createElement('span');
    time.className = 'history-time';
    time.textContent = fmtClock(ticket.closed_at || ticket.created_at);
    const tag = document.createElement('span');
    tag.className = 'history-tag tag-' + ticket.status;
    tag.textContent = { seated: '입장', passed: '패스', cancelled: '취소' }[ticket.status] || ticket.status;
    right.append(time, tag);

    li.append(who, right);
    return li;
  }

  function renderHistory() {
    const list = $('historyList');
    list.textContent = '';
    state.history.forEach((ticket) => list.append(buildHistoryItem(ticket)));
    setHidden($('historyEmpty'), state.history.length > 0);
  }

  function updateCountdowns() {
    const list = $('queueList');
    if (!list) return;
    const elapsed = (Date.now() - state.fetchedAt) / 1000;
    state.tickets.forEach((ticket) => {
      const card = list.querySelector('.queue-card[data-id="' + ticket.id + '"]');
      if (!card) return;
      const badge = card.querySelector('.q-count');
      if (!badge) return;
      if (ticket.status === 'called') {
        const left = Math.max(0, Math.ceil((ticket.seconds_left || 0) - elapsed));
        badge.textContent = '호출 중 · ' + fmtMMSS(left);
        badge.classList.toggle('is-urgent', left <= 60);
      } else {
        badge.textContent = '대기 중';
        badge.classList.remove('is-urgent');
      }
    });
  }

  function renderResetConfirm() {
    setHidden($('resetConfirm'), !state.resetStep);
    if (state.resetStep) {
      const w = state.stats.waiting || 0;
      const c = state.stats.called || 0;
      const remain = w + c;
      $('resetConfirmText').textContent = remain > 0
        ? '대기 ' + w + '팀 · 호출 ' + c + '팀을 모두 정리하고 번호를 #01부터 다시 시작할까요?'
        : '번호를 #01부터 다시 시작하고 접수를 열까요?';
    }
  }

  // ------------------------------------------------------------------ 동작
  async function doAction(ticketId, action, btn) {
    const card = btn.closest('.queue-card');
    if (card) card.querySelectorAll('button').forEach((b) => { b.disabled = true; });

    const res = await postJSON('/api/owner/tickets/' + ticketId + '/action', { action: action });

    if (res.ok && res.data.ok) {
      const ticket = res.data.ticket || {};
      const verb = { call: '호출했어요', seat: '입장 처리했어요', pass: '패스 처리했어요' }[action] || '처리했어요';
      showToast((ticket.name || '') + ' 님 ' + ticket.seq_code + ' ' + verb);
      await fetchTickets();
    } else if (res.status === 401) {
      sessionExpired();
      return;
    } else {
      showToast(res.data.message || '처리하지 못했어요.');
      await fetchTickets();
    }

    if (card && card.isConnected) {
      card.querySelectorAll('button').forEach((b) => { b.disabled = false; });
    }
  }

  async function toggleOpen() {
    const btn = $('toggleOpenBtn');
    btn.disabled = true;
    const res = await postJSON('/api/owner/settings', { open: !state.open });
    btn.disabled = false;
    if (res.status === 401) {
      sessionExpired();
      return;
    }
    if (res.ok && res.data.ok) {
      showToast(res.data.is_open ? '접수를 다시 열었어요.' : '접수를 마감했어요. 이미 뽑은 대기표는 그대로예요.');
      await fetchTickets();
    } else {
      showToast(res.data.message || '바꾸지 못했어요.');
    }
  }

  async function confirmReset() {
    const btn = $('resetYes');
    btn.disabled = true;
    const res = await postJSON('/api/owner/reset');
    btn.disabled = false;
    if (res.status === 401) {
      sessionExpired();
      return;
    }
    if (res.ok && res.data.ok) {
      state.resetStep = false;
      state.signature = '';
      showToast('번호를 #01부터 새로 시작했어요.');
      await fetchTickets();
    } else {
      showToast(res.data.message || '초기화하지 못했어요.');
    }
  }

  // ------------------------------------------------------------------ 이벤트 연결
  $('loginForm').addEventListener('submit', submitLogin);
  $('pinInput').addEventListener('input', () => setHidden($('loginError'), true));
  $('toggleOpenBtn').addEventListener('click', toggleOpen);
  $('resetBtn').addEventListener('click', () => {
    state.resetStep = true;
    renderResetConfirm();
  });
  $('resetNo').addEventListener('click', () => {
    state.resetStep = false;
    renderResetConfirm();
  });
  $('resetYes').addEventListener('click', confirmReset);
  $('logoutBtn').addEventListener('click', logout);

  $('queueList').addEventListener('click', (event) => {
    const btn = event.target.closest('button[data-act]');
    if (!btn || btn.disabled) return;
    const card = btn.closest('.queue-card');
    if (!card) return;
    doAction(parseInt(card.dataset.id, 10), btn.dataset.act, btn);
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && state.loggedIn) fetchTickets();
  });

  // ------------------------------------------------------------------ 시작
  (async () => {
    const res = await api('/api/owner/tickets');
    if (res.ok && res.data.ok) {
      state.loggedIn = true;
      showDash();
      applyData(res.data);
    } else {
      showLogin('');
    }
  })();
})();
