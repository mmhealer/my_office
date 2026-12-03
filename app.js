/* 사무실 — 비공개 대시보드
   데이터는 data.json (AES-256-GCM) 에서 불러와 PIN으로만 열립니다. */

(function (global) {
  'use strict';

  var ENVELOPE_URL = './data.json';
  var SESSION_KEY = 'mmh.session.v1';
  var TODO_KEY = 'mmh.todos.v1';
  var WEEK = ['일', '월', '화', '수', '목', '금', '토'];

  var state = {
    envelope: null,
    key: null,
    data: null,
    todos: [],
    store: { done: {}, custom: [], lastResetAt: '' },
    busy: false,
    failCount: 0,
    cooldownUntil: 0,
    lastFetch: 0,
    sheetOpen: false,
    sheetFloor: null,
    activeTab: 'office'
  };

  var hiddenAt = 0;

  /* ───────────── 날짜 유틸 ───────────── */

  function pad2(n) {
    return (n < 10 ? '0' : '') + n;
  }

  function parseDateOnly(value) {
    var m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(value || ''));
    if (!m) return null;
    return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  }

  function startOfDay(date) {
    var d = date || new Date();
    return new Date(d.getFullYear(), d.getMonth(), d.getDate());
  }

  function dayDiff(a, b) {
    return Math.round((startOfDay(a).getTime() - startOfDay(b).getTime()) / 86400000);
  }

  function formatShort(date) {
    return (date.getMonth() + 1) + '/' + date.getDate();
  }

  function formatKoreanDate(date) {
    return date.getFullYear() + '년 ' + (date.getMonth() + 1) + '월 ' + date.getDate() + '일 ' + WEEK[date.getDay()] + '요일';
  }

  function formatStamp(iso) {
    var d = parseDateOnly(iso);
    if (!d) return '';
    var m = /T(\d{2}):(\d{2})/.exec(String(iso));
    var out = (d.getMonth() + 1) + '월 ' + d.getDate() + '일';
    if (m) out += ' ' + m[1] + ':' + m[2];
    return out;
  }

  function formatMailDate(iso) {
    var m = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}))?/.exec(String(iso || ''));
    if (!m) return '';
    var out = Number(m[2]) + '/' + Number(m[3]);
    if (m[4]) out += ' ' + m[4] + ':' + m[5];
    return out;
  }

  /* ───────────── 일정 계산 ───────────── */

  function scheduleState(item, today) {
    var base = startOfDay(today);
    var start = parseDateOnly(item.start) || base;
    var end = parseDateOnly(item.end) || start;
    var toStart = dayDiff(start, base);
    var toEnd = dayDiff(end, base);
    var phase = 'upcoming';
    if (toEnd < 0) phase = 'past';
    else if (toStart <= 0) phase = 'active';
    return { start: start, end: end, toStart: toStart, toEnd: toEnd, phase: phase };
  }

  function rankOf(phase) {
    if (phase === 'active') return 0;
    if (phase === 'upcoming') return 1;
    return 2;
  }

  function sortSchedule(items, today) {
    return (items || []).slice().sort(function (a, b) {
      var sa = scheduleState(a, today);
      var sb = scheduleState(b, today);
      var ra = rankOf(sa.phase);
      var rb = rankOf(sb.phase);
      if (ra !== rb) return ra - rb;
      return sa.start.getTime() - sb.start.getTime();
    });
  }

  function rangeText(item, st) {
    var start = st.start;
    var end = st.end;
    var out = formatShort(start) + ' (' + WEEK[start.getDay()] + ')';
    if (start.getTime() !== end.getTime()) {
      out = formatShort(start) + '~' + formatShort(end) + ' (' + WEEK[end.getDay()] + ')';
    }
    if (item.time) out += ' · ' + item.time;
    if (item.kind === 'deadline') out += ' 마감';
    else if (item.kind === 'due') out += ' 까지';
    return out;
  }

  function chipText(item, st) {
    if (st.phase === 'past') return '지남';
    if (st.phase === 'active') {
      if (item.kind === 'deadline') return '오늘 마감';
      if (item.kind === 'due') return '오늘';
      return '진행 중';
    }
    if (st.toStart === 1) return '내일';
    return 'D-' + st.toStart;
  }

  function chipClass(item, st) {
    if (st.phase === 'past') return '';
    if (st.phase === 'active') {
      return item.kind === 'deadline' || item.kind === 'due' ? 'sched__chip--today' : 'sched__chip--soon';
    }
    if (st.toStart <= 3) return 'sched__chip--soon';
    return 'sched__chip--open';
  }

  function computeCounts(data, todos, now) {
    var today = startOfDay(now || new Date());
    var todayCount = 0;
    var deadlineCount = 0;
    var items = (data && data.schedule) || [];
    items.forEach(function (item) {
      var st = scheduleState(item, today);
      if (st.phase === 'active') todayCount += 1;
      if (st.phase !== 'past' && item.kind === 'deadline') deadlineCount += 1;
    });
    var remaining = 0;
    (todos || []).forEach(function (t) {
      if (!t.done) remaining += 1;
    });
    return {
      today: todayCount,
      deadline: deadlineCount,
      todo: remaining,
      todoTotal: (todos || []).length
    };
  }

  function isTodayItem(item, today) {
    return scheduleState(item, today).phase === 'active';
  }

  function isDeadlineItem(item, today) {
    var st = scheduleState(item, today);
    return item.kind === 'deadline' && st.phase !== 'past';
  }

  /* ───────────── 할 일 저장 ───────────── */

  function emptyStore() {
    return { done: {}, custom: [], lastResetAt: '' };
  }

  function loadStore() {
    try {
      var raw = global.localStorage.getItem(TODO_KEY);
      if (!raw) return emptyStore();
      var parsed = JSON.parse(raw);
      var store = emptyStore();
      if (parsed && typeof parsed === 'object') {
        if (parsed.done && typeof parsed.done === 'object') store.done = parsed.done;
        if (Array.isArray(parsed.custom)) {
          store.custom = parsed.custom.filter(function (t) {
            return t && typeof t.id === 'string' && typeof t.text === 'string';
          });
        }
        if (typeof parsed.lastResetAt === 'string') store.lastResetAt = parsed.lastResetAt;
      }
      return store;
    } catch (err) {
      return emptyStore();
    }
  }

  function saveStore(store) {
    try {
      global.localStorage.setItem(TODO_KEY, JSON.stringify(store || state.store));
    } catch (err) {
      /* 저장 공간이 없으면 조용히 넘어갑니다. */
    }
  }

  /* 아침 6시에 할 일이 새로 올라오면(data.meta.todoResetAt 변경) 전날 체크해 둔
     '한 일 체크'를 비웁니다. 체크한 직접 추가 할 일만 지우고, 체크하지 않은
     직접 추가 할 일은 그대로 남깁니다. 이미 적용한 값이면 아무것도 하지 않습니다. */
  function syncTodoReset(data, store) {
    if (!data || !data.meta || !store) return false;
    var stamp = data.meta.todoResetAt;
    if (typeof stamp !== 'string' || !stamp) return false;
    if (store.lastResetAt === stamp) return false;
    store.custom = (store.custom || []).filter(function (t) {
      return !(t && store.done[t.id]);
    });
    store.done = {};
    store.lastResetAt = stamp;
    saveStore(store);
    return true;
  }

  function mergeTodos(dataTodos, store) {
    var list = [];
    (dataTodos || []).forEach(function (t) {
      if (!t || !t.id) return;
      list.push({ id: t.id, text: String(t.text || ''), done: !!store.done[t.id], custom: false });
    });
    (store.custom || []).forEach(function (t) {
      list.push({ id: t.id, text: t.text, done: !!store.done[t.id], custom: true });
    });
    return list;
  }

  /* ───────────── 암호 ───────────── */

  function b64ToBytes(b64) {
    var bin = global.atob(b64);
    var out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
    return out;
  }

  function bytesToB64(bytes) {
    var arr = new Uint8Array(bytes);
    var bin = '';
    var chunk = 0x8000;
    for (var i = 0; i < arr.length; i += chunk) {
      bin += String.fromCharCode.apply(null, arr.subarray(i, i + chunk));
    }
    return global.btoa(bin);
  }

  function subtle() {
    if (!global.crypto || !global.crypto.subtle) return null;
    return global.crypto.subtle;
  }

  async function deriveKey(pin, envelope) {
    var s = subtle();
    if (!s) throw new Error('subtle-unavailable');
    var enc = new TextEncoder();
    var material = await s.importKey('raw', enc.encode(pin), { name: 'PBKDF2' }, false, ['deriveKey']);
    return s.deriveKey(
      {
        name: 'PBKDF2',
        salt: b64ToBytes(envelope.kdf.salt),
        iterations: Number(envelope.kdf.iterations) || 210000,
        hash: 'SHA-256'
      },
      material,
      { name: 'AES-GCM', length: 256 },
      true,
      ['decrypt']
    );
  }

  async function decryptWith(key, envelope) {
    var s = subtle();
    if (!s) throw new Error('subtle-unavailable');
    var plain = await s.decrypt(
      {
        name: 'AES-GCM',
        iv: b64ToBytes(envelope.cipher.iv),
        additionalData: b64ToBytes(envelope.aad || ''),
        tagLength: 128
      },
      key,
      b64ToBytes(envelope.payload)
    );
    return JSON.parse(new TextDecoder('utf-8').decode(plain));
  }

  async function importRawKey(b64) {
    var s = subtle();
    if (!s) throw new Error('subtle-unavailable');
    return s.importKey('raw', b64ToBytes(b64), { name: 'AES-GCM' }, true, ['decrypt']);
  }

  /* ───────────── 세션 ───────────── */

  function saveSession(key) {
    try {
      return sExport(key).then(function (raw) {
        global.sessionStorage.setItem(SESSION_KEY, JSON.stringify({ key: bytesToB64(raw), at: Date.now() }));
      }).catch(function () {
        /* 저장하지 못해도 이번 세션은 그대로 쓸 수 있습니다. */
      });
    } catch (err) {
      return Promise.resolve();
    }
  }

  function sExport(key) {
    var s = subtle();
    if (!s) return Promise.reject(new Error('subtle-unavailable'));
    return s.exportKey('raw', key);
  }

  function readSession() {
    try {
      var raw = global.sessionStorage.getItem(SESSION_KEY);
      if (!raw) return null;
      var parsed = JSON.parse(raw);
      if (!parsed || typeof parsed.key !== 'string') return null;
      return parsed;
    } catch (err) {
      return null;
    }
  }

  function clearSession() {
    try {
      global.sessionStorage.removeItem(SESSION_KEY);
    } catch (err) { /* noop */ }
  }

  /* ───────────── 데이터 ───────────── */

  async function fetchEnvelope() {
    var res = await fetch(ENVELOPE_URL, { cache: 'no-store' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    var env = await res.json();
    if (!env || !env.kdf || !env.cipher || !env.payload) throw new Error('bad-envelope');
    return env;
  }

  function normalizeData(data) {
    if (!data || typeof data !== 'object') throw new Error('bad-data');
    return {
      meta: data.meta || {},
      schedule: Array.isArray(data.schedule) ? data.schedule : [],
      todos: Array.isArray(data.todos) ? data.todos : [],
      mails: Array.isArray(data.mails) ? data.mails : [],
      contacts: Array.isArray(data.contacts) ? data.contacts : []
    };
  }

  /* ───────────── 화면 ───────────── */

  function el(tag, cls, text) {
    var node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function toast(message) {
    var node = document.getElementById('toast');
    if (!node) return;
    node.textContent = message;
    node.classList.add('is-on');
    global.clearTimeout(toast._timer);
    toast._timer = global.setTimeout(function () {
      node.classList.remove('is-on');
    }, 2200);
  }

  function counts() {
    return computeCounts(state.data, state.todos, new Date());
  }

  function setText(id, value) {
    var node = document.getElementById(id);
    if (node) node.textContent = String(value);
  }

  function shorten(text, max) {
    var s = String(text || '');
    if (s.length <= max) return s;
    return s.slice(0, max - 1) + '…';
  }

  function renderCounts() {
    var c = counts();
    setText('sumToday', c.today);
    setText('sumTodo', c.todo);
    setText('sumDeadline', c.deadline);
    setText('floor4Count', c.today);
    setText('floor3Count', state.data.mails.length);
    setText('floor2Count', c.todo);
    setText('floor1Count', c.deadline);
    setText('todayMeta', c.today ? c.today + '건' : '');
    setText('deadlineMeta', c.deadline ? c.deadline + '건' : '');
    setText('mailMeta', state.data.mails.length ? state.data.mails.length + '건' : '');
    setText('todoProgress', c.todoTotal ? (c.todoTotal - c.todo) + ' / ' + c.todoTotal + ' 완료' : '');
    var pct = c.todoTotal ? Math.round(((c.todoTotal - c.todo) / c.todoTotal) * 100) : 0;
    var bar = document.getElementById('todoBar');
    if (bar) bar.style.width = pct + '%';
    var wrap = document.getElementById('todoBarWrap');
    if (wrap) wrap.setAttribute('aria-valuenow', String(pct));
    renderFloorSubs();
    return c;
  }

  function renderFloorSubs() {
    var today = startOfDay(new Date());
    var c = counts();

    setText('floor4Sub', '오늘 일정 ' + c.today + '건 · 다가오는 마감 ' + c.deadline + '건');

    var mails = state.data.mails;
    setText('floor3Sub', mails.length
      ? '중요 메일 ' + mails.length + '건 · ' + shorten(mails[0].subject || mails[0].from || '', 22)
      : '확인할 메일이 없습니다');

    var doneCount = c.todoTotal - c.todo;
    setText('floor2Sub', '남은 할 일 ' + c.todo + '개 · 완료 ' + doneCount + '개');

    var next = null;
    sortSchedule(state.data.schedule, today).forEach(function (item) {
      if (!next && isDeadlineItem(item, today)) next = item;
    });
    if (next) {
      var st = scheduleState(next, today);
      var when = st.phase === 'active' ? '오늘 마감' : 'D-' + st.toStart + ' 마감';
      setText('floor1Sub', shorten(next.title || '', 20) + ' · ' + when);
    } else {
      setText('floor1Sub', '다가오는 마감이 없습니다');
    }
  }

  function scheduleRow(item, today, compact) {
    var st = scheduleState(item, today);
    var li = el('li', 'sched__item');
    if (compact) li.classList.add('sched__item--compact');
    if (st.phase === 'active') li.classList.add('is-today');
    if (st.phase === 'past') li.classList.add('is-past');

    var date = el('div', 'sched__date');
    date.appendChild(el('b', null, formatShort(st.start)));
    date.appendChild(el('span', null, WEEK[st.start.getDay()] + '요일'));
    li.appendChild(date);

    var body = el('div', 'sched__body');
    body.appendChild(el('p', 'sched__title', item.title || ''));
    body.appendChild(el('p', 'sched__meta', rangeText(item, st)));
    if (!compact && item.note) body.appendChild(el('p', 'sched__note', item.note));
    li.appendChild(body);

    var chip = el('span', 'sched__chip', chipText(item, st));
    var extra = chipClass(item, st);
    if (extra) chip.classList.add(extra);
    li.appendChild(chip);

    return li;
  }

  function renderSchedules() {
    var today = startOfDay(new Date());
    var todayList = document.getElementById('todayList');
    var deadlineList = document.getElementById('deadlineList');
    var upcomingList = document.getElementById('upcomingList');
    var upcomingCard = document.getElementById('upcomingCard');

    if (todayList) {
      todayList.textContent = '';
      var todays = state.data.schedule.filter(function (item) {
        return isTodayItem(item, today);
      });
      if (!todays.length) {
        todayList.appendChild(el('li', 'empty', '오늘 예정된 일정이 없습니다.'));
      } else {
        sortSchedule(todays, today).forEach(function (item) {
          todayList.appendChild(scheduleRow(item, today));
        });
      }
    }

    if (deadlineList) {
      deadlineList.textContent = '';
      var deadlines = state.data.schedule.filter(function (item) {
        return isDeadlineItem(item, today);
      });
      if (!deadlines.length) {
        deadlineList.appendChild(el('li', 'empty', '다가오는 마감이 없습니다.'));
      } else {
        sortSchedule(deadlines, today).forEach(function (item) {
          deadlineList.appendChild(scheduleRow(item, today, true));
        });
      }
    }

    if (upcomingList && upcomingCard) {
      upcomingList.textContent = '';
      var upcoming = state.data.schedule.filter(function (item) {
        var st = scheduleState(item, today);
        return st.phase === 'upcoming' && item.kind !== 'deadline';
      });
      upcomingCard.hidden = !upcoming.length;
      setText('upcomingMeta', upcoming.length ? upcoming.length + '건' : '');
      sortSchedule(upcoming, today).forEach(function (item) {
        upcomingList.appendChild(scheduleRow(item, today, true));
      });
    }
  }

  function renderTodos() {
    var ul = document.getElementById('todoList');
    if (!ul) return;
    ul.textContent = '';
    if (!state.todos.length) {
      ul.appendChild(el('li', 'empty', '할 일을 적어 두면 여기에 쌓입니다.'));
      return;
    }
    state.todos.forEach(function (t) {
      var li = el('li', 'todo');
      if (t.done) li.classList.add('is-done');

      var label = el('label', 'todo__label');
      var input = el('input', 'todo__input');
      input.type = 'checkbox';
      input.checked = !!t.done;
      input.setAttribute('data-id', t.id);
      input.setAttribute('aria-label', t.text);
      label.appendChild(input);

      var box = el('span', 'todo__box');
      box.innerHTML = '<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true">' +
        '<path d="M5 12.4l4.3 4.3L19 7" fill="none" stroke="currentColor" stroke-width="2.6" ' +
        'stroke-linecap="round" stroke-linejoin="round"/></svg>';
      label.appendChild(box);
      label.appendChild(el('span', 'todo__text', t.text));
      li.appendChild(label);

      if (t.custom) {
        var del = el('button', 'todo__del', '×');
        del.type = 'button';
        del.setAttribute('data-del', t.id);
        del.setAttribute('aria-label', t.text + ' 삭제');
        li.appendChild(del);
      }

      ul.appendChild(li);
    });
  }

  function renderMails() {
    var ul = document.getElementById('mailList');
    if (!ul) return;
    ul.textContent = '';
    if (!state.data.mails.length) {
      ul.appendChild(el('li', 'empty', '표시할 메일이 없습니다.'));
      return;
    }
    state.data.mails.forEach(function (m) {
      var li = el('li', 'mail');
      var top = el('div', 'mail__top');
      top.appendChild(el('span', 'mail__from', m.from || ''));
      if (m.tag) {
        var tag = el('span', 'mail__tag', m.tag);
        tag.setAttribute('data-tag', m.tag);
        top.appendChild(tag);
      }
      li.appendChild(top);
      li.appendChild(el('p', 'mail__org', [m.org, formatMailDate(m.at)].filter(Boolean).join(' · ')));
      li.appendChild(el('p', 'mail__subject', m.subject || ''));
      if (m.summary) li.appendChild(el('p', 'mail__summary', m.summary));
      ul.appendChild(li);
    });
  }

  function renderContacts() {
    var ul = document.getElementById('contactList');
    if (!ul) return;
    ul.textContent = '';
    if (!state.data.contacts.length) {
      ul.appendChild(el('li', 'empty', '저장된 연락처가 없습니다.'));
    }
    state.data.contacts.forEach(function (c) {
      var li = el('li', 'contact');
      var name = String(c.name || '');
      li.appendChild(el('span', 'contact__avatar', name.slice(0, 1) || '·'));

      var body = el('div', 'contact__body');
      body.appendChild(el('p', 'contact__name', name));
      if (c.org) body.appendChild(el('p', 'contact__org', c.org));
      if (c.phone) body.appendChild(el('p', 'contact__line', c.phone));
      if (c.email) body.appendChild(el('p', 'contact__line', c.email));
      li.appendChild(body);

      var actions = el('div', 'contact__actions');
      if (c.phone) {
        var tel = el('a', null, '전화');
        tel.href = 'tel:' + String(c.phone).replace(/[^0-9+]/g, '');
        actions.appendChild(tel);
      }
      if (c.email) {
        var mail = el('a', null, '메일');
        mail.href = 'mailto:' + c.email;
        actions.appendChild(mail);
      }
      if (actions.childNodes.length) li.appendChild(actions);

      ul.appendChild(li);
    });
    var note = document.getElementById('contactNote');
    if (note) note.textContent = state.data.meta.contactsNote || '';
  }

  function renderStamps() {
    var parts = [];
    var updated = formatStamp(state.data.meta.updatedAt);
    if (updated) parts.push('불러온 내용 ' + updated);
    if (state.data.meta.source) parts.push(state.data.meta.source + '에서 갱신');
    var text = parts.join(' · ');
    ['stamp', 'stampSchedule', 'stampContents', 'stampCheck'].forEach(function (id) {
      setText(id, text);
    });
  }

  function renderAll() {
    if (!state.data) return;
    state.todos = mergeTodos(state.data.todos, state.store);
    renderSchedules();
    renderTodos();
    renderMails();
    renderContacts();
    renderStamps();
    renderCounts();
  }

  /* ───────────── 층 상세 시트 ───────────── */

  var FLOORS = {
    '4': { no: '4F', name: '서류·일정', tab: 'schedule', jump: '일정 탭 열기' },
    '3': { no: '3F', name: '콘텐츠', tab: 'contents', jump: '콘텐츠 탭 열기' },
    '2': { no: '2F', name: '생활·체크', tab: 'check', jump: '체크 탭 열기' },
    '1': { no: '1F', name: '공고·지원', tab: 'schedule', jump: '마감 일정 보기' }
  };

  function sheetItem(dotClass, title, note, doneText) {
    var li = el('li');
    li.appendChild(el('span', 'dot' + (dotClass ? ' ' + dotClass : '')));
    var wrap = el('span');
    if (doneText) wrap.appendChild(el('span', 'done-text', title));
    else wrap.appendChild(document.createTextNode(title));
    if (note) wrap.appendChild(el('span', 'note', note));
    li.appendChild(wrap);
    return li;
  }

  function openSheet(floor) {
    var conf = FLOORS[String(floor)];
    var list = document.getElementById('sheetList');
    var title = document.getElementById('sheetTitle');
    var sub = document.getElementById('sheetSub');
    var jump = document.getElementById('sheetJump');
    if (!conf || !list || !title || !sub) return;

    state.sheetFloor = String(floor);
    list.textContent = '';
    var today = startOfDay(new Date());
    var c = counts();
    title.textContent = conf.no + ' · ' + conf.name;

    if (floor === '4' || floor === 4) {
      sub.textContent = '오늘 일정 ' + c.today + '건 · 다가오는 마감 ' + c.deadline + '건';
      var todays = state.data.schedule.filter(function (item) { return isTodayItem(item, today); });
      list.appendChild(el('li', 'sheet__label', '오늘 일정'));
      if (!todays.length) list.appendChild(sheetItem('', '오늘 예정된 일정이 없습니다', ''));
      sortSchedule(todays, today).forEach(function (item) {
        list.appendChild(sheetItem('dot--terra', item.title || '', rangeText(item, scheduleState(item, today))));
      });
      var soon = state.data.schedule.filter(function (item) { return isDeadlineItem(item, today); });
      if (soon.length) {
        list.appendChild(el('li', 'sheet__label', '다가오는 마감'));
        sortSchedule(soon, today).forEach(function (item) {
          list.appendChild(sheetItem('', item.title, rangeText(item, scheduleState(item, today))));
        });
      }
    } else if (floor === '3' || floor === 3) {
      sub.textContent = '중요 메일 ' + state.data.mails.length + '건 · 연락처 ' + state.data.contacts.length + '곳';
      if (!state.data.mails.length) list.appendChild(sheetItem('', '확인할 메일이 없습니다', ''));
      state.data.mails.forEach(function (m) {
        list.appendChild(sheetItem('', m.from + ' — ' + (m.subject || ''), [m.org, formatMailDate(m.at)].filter(Boolean).join(' · ')));
      });
    } else if (floor === '2' || floor === 2) {
      var left = c.todo;
      sub.textContent = left ? '남은 할 일 ' + left + '개 · 완료 ' + (c.todoTotal - left) + '개' : '할 일을 모두 마쳤습니다';
      if (!state.todos.length) list.appendChild(sheetItem('', '할 일이 없습니다', ''));
      state.todos.forEach(function (t) {
        list.appendChild(sheetItem(t.done ? 'dot--done' : '', t.text, t.done ? '완료' : '', t.done));
      });
    } else {
      sub.textContent = '다가오는 마감 ' + c.deadline + '건 · 연락처 ' + state.data.contacts.length + '곳';
      var deadlines = state.data.schedule.filter(function (item) { return isDeadlineItem(item, today); });
      list.appendChild(el('li', 'sheet__label', '공고·지원 마감'));
      if (!deadlines.length) list.appendChild(sheetItem('', '다가오는 마감이 없습니다', ''));
      sortSchedule(deadlines, today).forEach(function (item) {
        list.appendChild(sheetItem('dot--terra', item.title, rangeText(item, scheduleState(item, today))));
      });
      if (state.data.contacts.length) {
        list.appendChild(el('li', 'sheet__label', '연락처'));
        state.data.contacts.forEach(function (ct) {
          list.appendChild(sheetItem('', ct.name, [ct.org, ct.phone, ct.email].filter(Boolean).join(' · ')));
        });
      }
    }

    if (jump) jump.textContent = conf.jump;

    var sheet = document.getElementById('sheet');
    sheet.hidden = false;
    global.requestAnimationFrame(function () {
      sheet.classList.add('is-open');
    });
    state.sheetOpen = true;
  }

  function closeSheet() {
    var sheet = document.getElementById('sheet');
    if (!sheet || sheet.hidden) return;
    sheet.classList.remove('is-open');
    state.sheetOpen = false;
    var floor = state.sheetFloor;
    state.sheetFloor = null;
    global.setTimeout(function () {
      if (!state.sheetOpen) sheet.hidden = true;
    }, 280);
    return floor;
  }

  /* ───────────── 잠금 화면 ───────────── */

  var pinBuf = '';

  function pinLength() {
    var n = state.envelope ? Number(state.envelope.pinLength) : 4;
    return n >= 4 && n <= 8 ? n : 4;
  }

  function buildDots() {
    var wrap = document.getElementById('pinDots');
    if (!wrap) return;
    var n = pinLength();
    if (wrap.childNodes.length === n) return;
    wrap.textContent = '';
    for (var i = 0; i < n; i += 1) wrap.appendChild(document.createElement('span'));
    if (pinBuf) paintDots();
  }

  function paintDots() {
    var dots = document.querySelectorAll('#pinDots span');
    for (var i = 0; i < dots.length; i += 1) {
      if (i < pinBuf.length) dots[i].classList.add('on');
      else dots[i].classList.remove('on');
    }
  }

  function lockMsg(message) {
    var node = document.getElementById('pinMsg');
    if (node) node.textContent = message || '';
  }

  function shakeDots() {
    var dots = document.getElementById('pinDots');
    if (!dots) return;
    dots.classList.remove('shake');
    void dots.offsetWidth;
    dots.classList.add('shake');
  }

  function setPadDisabled(disabled) {
    var pad = document.getElementById('keypad');
    if (pad) pad.setAttribute('aria-disabled', disabled ? 'true' : 'false');
  }

  function pressKey(key) {
    if (state.busy) return;
    if (key === 'del') {
      pinBuf = pinBuf.slice(0, -1);
      lockMsg('');
      paintDots();
      return;
    }
    if (!/^\d$/.test(key) || pinBuf.length >= pinLength()) return;
    pinBuf += key;
    paintDots();
    lockMsg('');
    if (pinBuf.length === pinLength()) submitPin();
  }

  async function submitPin() {
    if (Date.now() < state.cooldownUntil) {
      var wait = Math.ceil((state.cooldownUntil - Date.now()) / 1000);
      lockMsg('잠시 후 다시 시도해 주세요. (' + wait + '초)');
      pinBuf = '';
      paintDots();
      return;
    }
    state.busy = true;
    setPadDisabled(true);
    var entered = pinBuf;
    try {
      var env = null;
      try {
        env = await fetchEnvelope();
      } catch (fetchErr) {
        env = state.envelope; /* 연결이 없으면 마지막으로 받아 둔 파일로 엽니다. */
      }
      if (!env) throw new Error('bad-envelope');
      state.envelope = env;
      var key = await deriveKey(entered, env);
      var data = normalizeData(await decryptWith(key, env));
      state.key = key;
      state.data = data;
      state.store = loadStore();
      syncTodoReset(data, state.store);
      state.failCount = 0;
      state.lastFetch = Date.now();
      saveSession(key);
      pinBuf = '';
      paintDots();
      lockMsg('');
      enterApp();
    } catch (err) {
      pinBuf = '';
      paintDots();
      shakeDots();
      if (err && (err.name === 'NotSupportedError' || err.message === 'subtle-unavailable')) {
        lockMsg('이 주소에서는 잠금을 열 수 없습니다. https 주소로 열어 주세요.');
      } else if (err && err.name === 'OperationError') {
        state.failCount += 1;
        if (state.failCount >= 5) {
          state.cooldownUntil = Date.now() + 30000;
          state.failCount = 0;
          lockMsg('PIN이 맞지 않습니다. 30초 뒤에 다시 시도해 주세요.');
        } else {
          lockMsg('PIN이 맞지 않습니다. (' + state.failCount + '/5)');
        }
      } else if (err && err.message === 'bad-envelope') {
        lockMsg('데이터 파일을 읽지 못했습니다.');
      } else {
        lockMsg('잠금을 열지 못했습니다. 연결을 확인해 주세요.');
      }
    } finally {
      state.busy = false;
      setPadDisabled(false);
    }
  }

  function showLock() {
    var app = document.getElementById('app');
    var lock = document.getElementById('lockScreen');
    if (app) app.hidden = true;
    if (lock) {
      lock.hidden = false;
      lock.classList.remove('lock--out');
    }
    buildDots();
    pinBuf = '';
    paintDots();
    lockMsg('');
  }

  function enterApp() {
    var lock = document.getElementById('lockScreen');
    var app = document.getElementById('app');
    renderAll();
    updateTodayLabel();
    switchTab(state.activeTab || 'office');
    if (app) app.hidden = false;
    if (lock) {
      lock.classList.add('lock--out');
      global.setTimeout(function () {
        if (!lock.classList.contains('lock--out')) return;
        lock.hidden = true;
      }, 280);
    }
    global.window.scrollTo(0, 0);
  }

  function lockNow(auto) {
    clearSession();
    state.key = null;
    state.data = null;
    state.todos = [];
    showLock();
    toast(auto ? '자리를 비운 사이 자동으로 잠겼습니다.' : '잠갔습니다.');
  }

  /* ───────────── 새로고침 ───────────── */

  async function refresh(announce) {
    if (!state.key) return;
    var btn = document.getElementById('btnRefresh');
    if (btn) btn.classList.add('is-busy');
    try {
      var env = await fetchEnvelope();
      var data = normalizeData(await decryptWith(state.key, env));
      state.envelope = env;
      state.data = data;
      syncTodoReset(data, state.store);
      state.lastFetch = Date.now();
      renderAll();
      if (announce) toast('새로고침했습니다.');
    } catch (err) {
      if (announce) toast('새로고침하지 못했습니다.');
    } finally {
      if (btn) {
        global.setTimeout(function () {
          btn.classList.remove('is-busy');
        }, 350);
      }
    }
  }

  /* ───────────── 탭 ───────────── */

  var VIEWS = {
    office: 'view-office',
    schedule: 'view-schedule',
    contents: 'view-contents',
    check: 'view-check'
  };

  function switchTab(tab) {
    if (!VIEWS[tab]) tab = 'office';
    state.activeTab = tab;
    Object.keys(VIEWS).forEach(function (key) {
      var node = document.getElementById(VIEWS[key]);
      if (node) node.hidden = key !== tab;
    });
    var buttons = document.querySelectorAll('.tab');
    for (var i = 0; i < buttons.length; i += 1) {
      var isActive = buttons[i].getAttribute('data-tab') === tab;
      buttons[i].classList.toggle('is-active', isActive);
      if (isActive) buttons[i].setAttribute('aria-current', 'page');
      else buttons[i].removeAttribute('aria-current');
    }
    global.window.scrollTo(0, 0);
  }

  function updateTodayLabel() {
    var node = document.getElementById('todayLabel');
    if (node) node.textContent = formatKoreanDate(new Date());
  }

  /* ───────────── 이벤트 ───────────── */

  function bindLock() {
    var pad = document.getElementById('keypad');
    if (pad) {
      pad.addEventListener('click', function (event) {
        var target = event.target.closest('[data-key]');
        if (!target) return;
        pressKey(target.getAttribute('data-key'));
      });
    }
    document.addEventListener('keydown', function (event) {
      if (state.key) return;
      var lock = document.getElementById('lockScreen');
      if (!lock || lock.hidden) return;
      if (/^\d$/.test(event.key)) pressKey(event.key);
      else if (event.key === 'Backspace') pressKey('del');
    });
  }

  function bindApp() {
    var lockBtn = document.getElementById('btnLock');
    if (lockBtn) lockBtn.addEventListener('click', function () {
      lockNow(false);
    });

    var refreshBtn = document.getElementById('btnRefresh');
    if (refreshBtn) {
      refreshBtn.addEventListener('click', function () {
        refresh(true);
      });
    }

    var todoList = document.getElementById('todoList');
    if (todoList) {
      todoList.addEventListener('change', function (event) {
        var input = event.target;
        if (!input || !input.getAttribute || !input.getAttribute('data-id')) return;
        var id = input.getAttribute('data-id');
        state.store.done[id] = !!input.checked;
        saveStore();
        state.todos = mergeTodos(state.data.todos, state.store);
        var row = input.closest('.todo');
        if (row) row.classList.toggle('is-done', !!input.checked);
        renderCounts();
      });
      todoList.addEventListener('click', function (event) {
        var target = event.target.closest('[data-del]');
        if (!target) return;
        var id = target.getAttribute('data-del');
        state.store.custom = state.store.custom.filter(function (t) {
          return t.id !== id;
        });
        delete state.store.done[id];
        saveStore();
        state.todos = mergeTodos(state.data.todos, state.store);
        renderTodos();
        renderCounts();
        toast('할 일을 지웠습니다.');
      });
    }

    var form = document.getElementById('todoForm');
    if (form) {
      form.addEventListener('submit', function (event) {
        event.preventDefault();
        var input = document.getElementById('todoInput');
        if (!input) return;
        var text = input.value.replace(/\s+/g, ' ').trim();
        if (!text) return;
        state.store.custom.push({ id: 'u' + Date.now(), text: text.slice(0, 60) });
        saveStore();
        input.value = '';
        state.todos = mergeTodos(state.data.todos, state.store);
        renderTodos();
        renderCounts();
        toast('할 일을 추가했습니다.');
      });
    }

    var tabs = document.querySelectorAll('.tab');
    for (var i = 0; i < tabs.length; i += 1) {
      tabs[i].addEventListener('click', function (event) {
        switchTab(event.currentTarget.getAttribute('data-tab'));
      });
    }

    var badges = document.querySelectorAll('.floor-badge');
    for (var j = 0; j < badges.length; j += 1) {
      badges[j].addEventListener('click', function (event) {
        openSheet(event.currentTarget.getAttribute('data-floor'));
      });
    }

    var cards = document.querySelectorAll('[data-jump]');
    for (var k = 0; k < cards.length; k += 1) {
      cards[k].addEventListener('click', function (event) {
        switchTab(event.currentTarget.getAttribute('data-jump'));
      });
    }

    var jumpBtn = document.getElementById('sheetJump');
    if (jumpBtn) {
      jumpBtn.addEventListener('click', function () {
        var conf = state.sheetFloor ? FLOORS[state.sheetFloor] : null;
        closeSheet();
        if (conf) switchTab(conf.tab);
      });
    }

    var closeBtn = document.getElementById('sheetClose');
    if (closeBtn) closeBtn.addEventListener('click', closeSheet);
    var scrim = document.getElementById('sheetScrim');
    if (scrim) scrim.addEventListener('click', closeSheet);
    document.addEventListener('keydown', function (event) {
      if (event.key === 'Escape' && state.sheetOpen) closeSheet();
    });

    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState !== 'visible') {
        hiddenAt = Date.now();
        return;
      }
      if (!state.key) return;
      if (hiddenAt && Date.now() - hiddenAt > 15 * 60 * 1000) {
        lockNow(true);
        return;
      }
      updateTodayLabel();
      if (Date.now() - state.lastFetch > 60000) refresh(false);
    });
  }

  function registerServiceWorker() {
    if (!('serviceWorker' in global.navigator)) return;
    var secure = global.location.protocol === 'https:' ||
      global.location.hostname === 'localhost' ||
      global.location.hostname === '127.0.0.1';
    if (!secure) return;
    global.navigator.serviceWorker.register('./sw.js').catch(function () {
      /* 설치되지 않아도 화면은 그대로 동작합니다. */
    });
  }

  /* ───────────── 시작 ───────────── */

  async function boot() {
    updateTodayLabel();
    bindLock();
    bindApp();
    registerServiceWorker();
    switchTab(state.activeTab);

    var env = null;
    try {
      env = await fetchEnvelope();
      state.envelope = env;
      buildDots();
    } catch (err) {
      lockMsg('데이터를 불러오지 못했습니다. 연결을 확인한 뒤 다시 입력해 주세요.');
    }

    var saved = readSession();
    if (saved && env) {
      try {
        var key = await importRawKey(saved.key);
        var data = normalizeData(await decryptWith(key, env));
        state.key = key;
        state.data = data;
        state.store = loadStore();
        syncTodoReset(data, state.store);
        state.lastFetch = Date.now();
        enterApp();
        return;
      } catch (err) {
        clearSession();
      }
    }
    showLock();
  }

  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', function () {
        boot();
      });
    } else {
      boot();
    }
  }

  global.MMH = {
    computeCounts: computeCounts,
    mergeTodos: mergeTodos,
    scheduleState: scheduleState,
    sortSchedule: sortSchedule,
    chipText: chipText,
    rangeText: rangeText,
    formatMailDate: formatMailDate,
    formatKoreanDate: formatKoreanDate,
    loadStore: loadStore,
    syncTodoReset: syncTodoReset,
    b64ToBytes: b64ToBytes,
    bytesToB64: bytesToB64,
    state: state
  };
})(typeof window !== 'undefined' ? window : this);
