'use strict';
/* =========================================================
   운동 기록 앱 — 크로스핏 WOD / 헬스 기록, 사진, 월별 통계,
   구글 캘린더 연동 (Google Identity Services + Calendar API)
   데이터는 이 기기 브라우저의 IndexedDB에 저장된다.
   ========================================================= */

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const pad = n => String(n).padStart(2, '0');
const ymd = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const parseYmd = s => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const DOW = ['일', '월', '화', '수', '목', '금', '토'];

function store(key, val) {
  try { if (val === undefined) return localStorage.getItem(key); localStorage.setItem(key, val); } catch { return null; }
}

function toast(msg, ms = 2600) {
  const t = $('#toast'); t.textContent = msg; t.hidden = false;
  clearTimeout(toast._t); toast._t = setTimeout(() => (t.hidden = true), ms);
}

/* ---------------- IndexedDB ---------------- */
let db;
let records = [];

function openDB() {
  return new Promise((res, rej) => {
    const r = indexedDB.open('workout-log', 1);
    r.onupgradeneeded = () => {
      const d = r.result;
      if (!d.objectStoreNames.contains('records')) d.createObjectStore('records', { keyPath: 'id' }).createIndex('date', 'date');
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
const p = r => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
const os = mode => db.transaction('records', mode).objectStore('records');
/* 예전 형식(크로스핏/헬스 구분) 기록도 하나의 "운동" 형식으로 맞춘다 */
function normalize(r) {
  if (r.wod) {
    r.title ??= r.wod.name || '';
    r.description ??= r.wod.description || '';
    r.result ??= [r.wod.result, r.wod.scale].filter(Boolean).join(' ');
  }
  r.title ??= ''; r.description ??= ''; r.result ??= ''; r.exercises ??= [];
  r.exercises.forEach(normalizeEx);
  delete r.wod; delete r.type;
  return r;
}
/* 예전 종목: 무게칸의 "20lb", 이름의 "(한다리씩)" 같은 표기를 단위/한쪽씩 칸으로 옮긴다 */
function normalizeEx(x) {
  if (!x.unit) {
    const m = String(x.weight ?? '').trim().match(/^([\d.,]+)\s*(kg|lbs?|파운드)$/i);
    if (m) { x.weight = m[1]; x.unit = /kg/i.test(m[2]) ? 'kg' : 'lb'; }
    else x.unit = 'kg';
  }
  if (x.side === undefined) {
    const m = String(x.name ?? '').match(/^(.*?)\s*\((한다리씩|한쪽씩|한팔씩|한 다리씩|한 쪽씩|한 팔씩)\)\s*$/);
    if (m) x.name = m[1];
    x.side = !!m;
  }
  /* 예전: 세트 수 + 횟수 + 무게 하나 → 세트마다 {횟수, 무게} 목록 */
  if (!Array.isArray(x.sets)) {
    const n = Math.min(20, Math.max(1, parseInt(x.sets, 10) || 1));
    const reps = String(x.reps ?? '').trim(), weight = String(x.weight ?? '').trim();
    x.sets = reps || weight || parseInt(x.sets, 10) ? Array.from({ length: n }, () => ({ reps, weight })) : [];
  }
  delete x.reps; delete x.weight;
  return x;
}
/* "35kg × 20회 × 3세트" 또는 "20회 35kg, 15회 40kg, …" */
function setsText(x) {
  const u = x.unit || 'kg';
  const s = (x.sets || []).filter(t => t.reps || t.weight);
  if (!s.length) return '';
  const one = t => [t.weight ? t.weight + u : '', t.reps ? t.reps + '회' : ''].filter(Boolean).join(' × ');
  /* 연달아 같은 세트는 묶는다: 20lb × 12회 × 2세트, 30lb × 6회 */
  const groups = [];
  for (const t of s) {
    const g = groups[groups.length - 1];
    if (g && g.t.reps === t.reps && g.t.weight === t.weight) g.n++; else groups.push({ t, n: 1 });
  }
  return groups.map(g => one(g.t) + (g.n > 1 ? ` × ${g.n}세트` : '')).join(', ');
}

/* ---- 무게 계산 (lb는 kg로 바꿔서 비교·합산) ---- */
const LB = 0.45359237;
const toKg = (w, unit) => { const n = parseFloat(String(w ?? '').replace(',', '.')); return isFinite(n) ? (unit === 'lb' ? n * LB : n) : 0; };
const fromKg = (kg, unit) => unit === 'lb' ? kg / LB : kg;
const fmtW = n => (Math.round(n * 10) / 10).toLocaleString('ko-KR');
const exVolume = x => (x.sets || []).reduce((a, t) => a + toKg(t.weight, x.unit) * (parseInt(t.reps, 10) || 0), 0);
const recVolume = r => (r.exercises || []).reduce((a, x) => a + exVolume(x), 0);
const exMaxKg = x => Math.max(0, ...(x.sets || []).map(t => toKg(t.weight, x.unit)));
const sameEx = (a, b) => String(a).toLowerCase().replace(/\s+/g, '') === String(b).toLowerCase().replace(/\s+/g, '');
const recOrder = (a, b) => a.date.localeCompare(b.date) || (a.createdAt || 0) - (b.createdAt || 0);
/* 이 기록보다 앞선 기록에서 같은 종목의 최고 무게(kg). 처음 하는 종목이면 null */
function prevBestKg(name, r) {
  let best = null;
  for (const o of records) {
    if (o.id === r.id || recOrder(o, r) >= 0) continue;
    for (const x of o.exercises || []) if (sameEx(x.name, name)) best = Math.max(best ?? 0, exMaxKg(x));
  }
  return best;
}
const isPR = (x, r) => { const m = exMaxKg(x); const pb = prevBestKg(x.name, r); return m > 0 && pb !== null && m > pb + 1e-9; };
/* 같은 종목을 마지막으로 한 기록 (기준 날짜 이전, 수정 중인 기록 제외) */
function lastExercise(name, beforeDate, excludeId) {
  let best = null;
  for (const o of records) {
    if (o.id === excludeId || (beforeDate && o.date > beforeDate)) continue;
    const x = (o.exercises || []).find(e => sameEx(e.name, name));
    if (x && (!best || recOrder(o, best.r) > 0)) best = { r: o, x, date: o.date };
  }
  return best;
}
async function loadAll() { records = (await p(os('readonly').getAll())).map(normalize); }
async function saveRecord(r) { await p(os('readwrite').put(r)); await loadAll(); }
async function deleteRecord(id) { await p(os('readwrite').delete(id)); await loadAll(); }
const recordsOn = date => records.filter(r => r.date === date).sort((a, b) => a.createdAt - b.createdAt);

/* 사진 미리보기 URL 관리 (메모리 누수 방지) */
let objectUrls = [];
function blobUrl(blob) { const u = URL.createObjectURL(blob); objectUrls.push(u); return u; }
function releaseUrls() { objectUrls.forEach(URL.revokeObjectURL); objectUrls = []; }

/* 사진 압축: 긴 변 1600px, JPEG */
function compressImage(file, max = 1600, q = 0.82) {
  return new Promise(resolve => {
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      const s = Math.min(1, max / Math.max(img.width, img.height));
      const c = document.createElement('canvas');
      c.width = Math.round(img.width * s); c.height = Math.round(img.height * s);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(url);
      c.toBlob(b => resolve(b || file), 'image/jpeg', q);
    };
    img.onerror = () => { URL.revokeObjectURL(url); resolve(file); };
    img.src = url;
  });
}

/* ---------------- 화면 모드 (시스템/라이트/다크) ---------------- */
const darkQuery = window.matchMedia('(prefers-color-scheme: dark)');
const themePref = () => store('theme') || 'system';
const isDark = () => themePref() === 'dark' || (themePref() === 'system' && darkQuery.matches);
function applyTheme() {
  const t = themePref();
  if (t === 'system') delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = t;
  const dark = isDark();
  $('#themeToggle').textContent = dark ? '☀️' : '🌙';
  $('#themeToggle').setAttribute('aria-label', dark ? '라이트 모드로 전환' : '다크 모드로 전환');
  $$('#themeSeg .seg-btn').forEach(b => b.classList.toggle('active', b.dataset.themeOpt === t));
  document.querySelector('meta[name=theme-color]').setAttribute('content', dark ? '#161b26' : '#ffffff');
}
function setTheme(t) { store('theme', t); applyTheme(); }
$('#themeToggle').onclick = () => setTheme(isDark() ? 'light' : 'dark');
$$('#themeSeg .seg-btn').forEach(b => (b.onclick = () => setTheme(b.dataset.themeOpt)));
darkQuery.addEventListener('change', applyTheme);
applyTheme();

/* ---------------- 탭 전환 ---------------- */
function showView(name) {
  $$('.view').forEach(v => v.classList.toggle('active', v.id === 'view-' + name));
  $$('.tabbar button').forEach(b => b.classList.toggle('active', b.dataset.view === name));
  if (name === 'calendar') renderCalendar();
  if (name === 'stats') renderStats();
  window.scrollTo(0, 0);
}
$$('.tabbar button').forEach(b => b.addEventListener('click', () => {
  if (b.dataset.view === 'record' && !editingId) resetForm(selectedDate || ymd(new Date()));
  showView(b.dataset.view);
}));

/* ---------------- 캘린더 ---------------- */
const now = new Date();
let viewY = now.getFullYear(), viewM = now.getMonth();
let selectedDate = ymd(now);
let gEvents = {};            // 'YYYY-MM-DD' -> [event]
let gLoadedKey = '';

function renderCalendar() {
  $('#calTitle').textContent = `${viewY}년 ${viewM + 1}월`;
  const startDow = new Date(viewY, viewM, 1).getDay();
  const days = new Date(viewY, viewM + 1, 0).getDate();
  const today = ymd(new Date());
  const linked = new Set(records.map(r => r.gcalEventId).filter(Boolean));
  let html = '';
  for (let i = 0; i < startDow; i++) html += '<button class="day empty" tabindex="-1"></button>';
  for (let d = 1; d <= days; d++) {
    const ds = `${viewY}-${pad(viewM + 1)}-${pad(d)}`;
    const recs = recordsOn(ds);
    const evs = (gEvents[ds] || []).filter(e => !linked.has(e.id));
    const dow = (startDow + d - 1) % 7;
    const cls = ['day', ds === today && 'today', ds === selectedDate && 'sel', recs.length && 'done'].filter(Boolean).join(' ');
    const dots = [
      recs.length && '<i class="dot cf"></i>',
      ...[...new Set(evs.map(e => e._cal?.color || ''))].slice(0, 3)
        .map(c => `<i class="dot g"${c ? ` style="background:${esc(c)}"` : ''}></i>`),
    ].filter(Boolean).join('');
    html += `<button class="${cls}" data-date="${ds}"><span class="num ${dow === 0 ? 'sun' : dow === 6 ? 'sat' : ''}">${d}</span><span class="dots">${dots}</span></button>`;
  }
  $('#calGrid').innerHTML = html;
  renderBackupNote();
  renderGoal();
  renderDay();
  loadGoogleMonth();
}

$('#calGrid').addEventListener('click', e => {
  const b = e.target.closest('.day[data-date]'); if (!b) return;
  selectedDate = b.dataset.date; renderCalendar();
});
$('#calPrev').onclick = () => { if (--viewM < 0) { viewM = 11; viewY--; } renderCalendar(); };
$('#calNext').onclick = () => { if (++viewM > 11) { viewM = 0; viewY++; } renderCalendar(); };
$('#addForDay').onclick = () => { resetForm(selectedDate); showView('record'); };

function recordHtml(r) {
  const tag = `<strong>${esc(r.title || '운동')}</strong>`;
  let body = '';
  if (r.description) body += `<pre>${esc(r.description)}</pre>`;
  if (r.result) body += `<div>기록: <strong>${esc(r.result)}</strong></div>`;
  if (r.exercises?.length) {
    body += '<div class="ex-sum">' + r.exercises.map(x =>
      `<div><b>${esc(x.name)}</b>${x.side ? ' <span class="side-tag">한쪽씩</span>' : ''}${isPR(x, r) ? ' <span class="pr-tag">🏆 PR</span>' : ''}<span class="muted">${esc(setsText(x))}</span></div>`).join('') + '</div>';
    const vol = recVolume(r);
    if (vol) body += `<div class="vol">총 볼륨 <b>${fmtW(vol)}kg</b></div>`;
  }
  if (r.memo) body += `<pre class="muted">${esc(r.memo)}</pre>`;
  const photos = (r.photos || []).map(b => `<div class="thumb"><img src="${blobUrl(b)}" alt="운동 사진"></div>`).join('');
  return `<div class="rec">
    <div class="rec-head"><div>${tag}${r.imported ? ' <span class="muted">· 📥 다른 기기 기록</span>' : r.gcalEventId ? ' <span class="muted">· 구글 캘린더 등록됨</span>' : ''}</div>
      <div class="rec-actions"><button class="btn sm" data-copy="${r.id}" title="이 운동을 복사해서 오늘 기록 시작">복사</button><button class="btn sm" data-edit="${r.id}">수정</button><button class="btn sm danger" data-del="${r.id}">삭제</button></div></div>
    ${body}${photos ? `<div class="photos">${photos}</div>` : ''}</div>`;
}

function renderDay() {
  releaseUrls();
  const d = parseYmd(selectedDate);
  $('#dayTitle').textContent = `${d.getMonth() + 1}월 ${d.getDate()}일 (${DOW[d.getDay()]})`;
  const recs = recordsOn(selectedDate);
  $('#dayRecords').innerHTML = recs.length ? recs.map(recordHtml).join('') : '<div class="empty-msg">운동 기록이 없어요.</div>';
  const linked = new Set(records.map(r => r.gcalEventId).filter(Boolean));
  const evs = (gEvents[selectedDate] || []).filter(e => !linked.has(e.id));
  $('#dayEvents').innerHTML = evs.length
    ? '<h3 style="margin-top:14px">구글 일정</h3>' + evs.map(e => `<div class="gev"><i class="dot g"${e._cal?.color ? ` style="background:${esc(e._cal.color)}"` : ''}></i><span class="time">${e.start.dateTime ? new Date(e.start.dateTime).toTimeString().slice(0, 5) : '종일'}</span><span>${esc(e.summary || '(제목 없음)')}${e._cal?.name ? ` <span class="muted">· ${esc(e._cal.name)}</span>` : ''}</span></div>`).join('')
    : '';
}

$('#dayRecords').addEventListener('click', async e => {
  const img = e.target.closest('.thumb img');
  if (img) return openLightbox(img.src);
  const ed = e.target.dataset.edit, del = e.target.dataset.del, cp = e.target.dataset.copy;
  if (cp) { copyRecord(records.find(r => r.id === cp)); return; }
  if (ed) { fillForm(records.find(r => r.id === ed)); showView('record'); }
  if (del) {
    const r = records.find(x => x.id === del);
    if (r.imported) {
      /* 다른 기기에서 가져온 기록: 이 기기에서만 지우고, 구글 일정·다른 기기 기록은 그대로 둔다 */
      if (!confirm('다른 기기에서 가져온 기록이에요. 이 기기에서만 지울까요?\n(구글 캘린더 일정과 다른 기기의 기록은 그대로 남아요)')) return;
      ignoreId(r.id);
      await deleteRecord(del); renderCalendar(); toast('이 기기에서 지웠어요.');
      return;
    }
    if (!confirm('이 기록을 삭제할까요?')) return;
    if (r.gcalEventId && hasToken()) {
      try { await gcal(`/calendars/${encodeURIComponent(calId())}/events/${r.gcalEventId}`, { method: 'DELETE' }); }
      catch { toast('구글 캘린더 일정은 지우지 못했어요.'); }
    }
    await deleteRecord(del); renderCalendar(); toast('삭제했어요.');
  }
});

function openLightbox(src) { const lb = $('#lightbox'); $('img', lb).src = src; lb.hidden = false; }
$('#lightbox').onclick = () => ($('#lightbox').hidden = true);

/* ---------------- 기록 폼 ---------------- */
let editingId = null;
let formPhotos = [];   // Blob[]

const DEFAULT_EQUIP = ['벤치프레스', '인클라인 벤치프레스', '스쿼트', '데드리프트', '레그프레스', '레그 익스텐션', '레그 컬',
  '랫풀다운', '시티드 로우', '바벨 로우', '체스트 프레스', '숄더 프레스', '펙덱 플라이', '케이블 크로스오버',
  '스미스머신', '덤벨 컬', '트라이셉스 푸시다운', '힙 어브덕션', '트레드밀', '사이클', '로잉머신', '천국의 계단',
  '힙 어덕션', '불가리안 스플릿 스쿼트', '레그 익스텐션(한다리씩)'];
/* 나중에 기본 목록에 추가한 기구: 이미 목록을 저장해 둔 기기에도 한 번만 넣어 준다 */
const EQUIP_ADDED = { 2: ['힙 어덕션', '불가리안 스플릿 스쿼트', '레그 익스텐션(한다리씩)'] };
function migrateEquip() {
  const ver = +store('equipVer') || 1;
  if (store('equip')) {
    const eq = JSON.parse(store('equip'));
    for (const [v, names] of Object.entries(EQUIP_ADDED)) if (+v > ver) names.forEach(n => { if (!eq.includes(n)) eq.push(n); });
    store('equip', JSON.stringify(eq));
  }
  store('equipVer', String(Math.max(...Object.keys(EQUIP_ADDED).map(Number))));
}
const equipList = () => (store('equip') ? JSON.parse(store('equip')) : DEFAULT_EQUIP);
function renderEquipDatalist() { $('#equipList').innerHTML = equipList().map(e => `<option value="${esc(e)}">`).join(''); }

const setRowHtml = (t = {}, unit) => `<div class="set-row">
  <span class="set-no"></span>
  <input class="s-weight" inputmode="decimal" placeholder="무게" value="${esc(t.weight || '')}"><span class="u">${unit}</span>
  <input class="s-reps" inputmode="numeric" placeholder="횟수" value="${esc(t.reps || '')}"><span class="u">회</span>
  <button type="button" class="set-rm" aria-label="세트 삭제">−</button></div>`;
function renumberSets(row) {
  $$('.set-row', row).forEach((s, i) => { $('.set-no', s).textContent = `${i + 1}세트`; });
}
function addExRow(x = {}) {
  const unit = x.unit || store('lastUnit') || 'kg';
  const sets = x.sets?.length ? x.sets : [{}];
  $('#exList').insertAdjacentHTML('beforeend', `<div class="ex-row">
    <div class="ex-top">
      <span class="handle" title="끌어서 순서 바꾸기" aria-label="끌어서 순서 바꾸기">⠿</span>
      <div class="ac"><input class="ex-name" placeholder="기구/종목 검색: 벤치, ㅂㅊ" autocomplete="off" value="${esc(x.name || '')}"><ul class="ac-list" hidden></ul></div>
      <button type="button" class="rm" aria-label="종목 삭제">✕</button>
    </div>
    <div class="ex-hint" hidden></div>
    <div class="set-list">${sets.map(t => setRowHtml(t, unit)).join('')}</div>
    <div class="ex-foot">
      <button type="button" class="btn sm add-set">+ 세트</button>
      <button type="button" class="unit" data-unit="${unit}" title="kg/lb 바꾸기">${unit}</button>
      <button type="button" class="side-chip${x.side ? ' on' : ''}" aria-pressed="${!!x.side}">한쪽씩</button>
    </div></div>`);
  const row = $('#exList').lastElementChild;
  renumberSets(row);
  if (x.name) showLastHint(row, false);
}

/* 종목을 고르면 "지난번" 기록을 보여주고, 세트가 비어 있으면 그대로 채운다 */
function showLastHint(row, fill) {
  const name = $('.ex-name', row).value.trim();
  const hint = $('.ex-hint', row);
  const last = name ? lastExercise(name, $('#fDate').value, editingId) : null;
  if (!last) { hint.hidden = true; hint.textContent = ''; return; }
  hint.hidden = false;
  hint.textContent = `지난번 ${md(parseYmd(last.date))}: ${setsText(last.x) || '세트 기록 없음'}`;
  const empty = $$('.set-row', row).every(s => !$('.s-weight', s).value && !$('.s-reps', s).value);
  if (fill && empty && last.x.sets?.length) {
    const unit = last.x.unit || 'kg';
    $('.set-list', row).innerHTML = last.x.sets.map(t => setRowHtml(t, unit)).join('');
    const u = $('.unit', row); u.dataset.unit = unit; u.textContent = unit;
    const sc = $('.side-chip', row); sc.classList.toggle('on', !!last.x.side); sc.setAttribute('aria-pressed', !!last.x.side);
    renumberSets(row);
    hint.textContent += ' · 그대로 채웠어요';
    saveDraftSoon();
  }
}
$('#exList').addEventListener('change', e => {
  if (e.target.classList.contains('ex-name')) showLastHint(e.target.closest('.ex-row'), true);
});
$('#addEx').onclick = () => { addExRow(); $$('#exList .ex-name').pop().focus(); };

/* 세트 추가(바로 앞 세트 값 복사)·삭제, kg ↔ lb, 한쪽씩 */
$('#exList').addEventListener('click', e => {
  const row = e.target.closest('.ex-row'); if (!row) return;
  if (e.target.closest('.add-set')) {
    const last = $$('.set-row', row).pop();
    const unit = $('.unit', row).dataset.unit;
    $('.set-list', row).insertAdjacentHTML('beforeend', setRowHtml(last ? { weight: $('.s-weight', last).value, reps: $('.s-reps', last).value } : {}, unit));
    renumberSets(row);
    const w = $$('.s-weight', row).pop(); w.focus(); w.select();
    return;
  }
  if (e.target.closest('.set-rm')) {
    if ($$('.set-row', row).length > 1) e.target.closest('.set-row').remove();
    else $$('input', e.target.closest('.set-row')).forEach(i => i.value = '');
    renumberSets(row);
    return;
  }
  const u = e.target.closest('.unit');
  if (u) {
    const v = u.dataset.unit === 'kg' ? 'lb' : 'kg'; u.dataset.unit = v; u.textContent = v; store('lastUnit', v);
    $$('.s-weight + .u', row).forEach(s => s.textContent = v);
    return;
  }
  const s = e.target.closest('.side-chip');
  if (s) { s.classList.toggle('on'); s.setAttribute('aria-pressed', s.classList.contains('on')); }
});

/* ⠿ 손잡이를 끌어서 종목 순서 바꾸기 (마우스·터치 공통) */
let dragRow = null;
$('#exList').addEventListener('pointerdown', e => {
  const h = e.target.closest('.handle'); if (!h) return;
  e.preventDefault();
  dragRow = h.closest('.ex-row');
  dragRow.classList.add('dragging');
  h.setPointerCapture(e.pointerId);
});
$('#exList').addEventListener('pointermove', e => {
  if (!dragRow) return;
  const rows = $$('#exList .ex-row').filter(r => r !== dragRow);
  const after = rows.find(r => { const b = r.getBoundingClientRect(); return e.clientY < b.top + b.height / 2; });
  if (after) { if (dragRow.nextElementSibling !== after) $('#exList').insertBefore(dragRow, after); }
  else if (dragRow !== $('#exList').lastElementChild) $('#exList').appendChild(dragRow);
});
const endDrag = () => { dragRow?.classList.remove('dragging'); dragRow = null; };
$('#exList').addEventListener('pointerup', endDrag);
$('#exList').addEventListener('pointercancel', endDrag);

/* ---- 기구/종목 검색 자동완성 (부분 일치 + 초성 검색: "ㅂㅊ" → 벤치프레스) ---- */
const CHO = 'ㄱㄲㄴㄷㄸㄹㅁㅂㅃㅅㅆㅇㅈㅉㅊㅋㅌㅍㅎ';
const choseong = s => [...s].map(c => {
  const k = c.charCodeAt(0) - 0xAC00;
  return k >= 0 && k < 11172 ? CHO[Math.floor(k / 588)] : c;
}).join('');
const normKey = s => s.toLowerCase().replace(/\s+/g, '');
function searchEquip(q) {
  const all = equipList();
  const k = normKey(q);
  if (!k) return all;
  const onlyCho = /^[ㄱ-ㅎ]+$/.test(k);
  const scored = [];
  for (const name of all) {
    const n = normKey(name);
    let i = n.indexOf(k);
    if (i < 0 && onlyCho) i = choseong(n).indexOf(k);
    if (i >= 0) scored.push([i, name]);
  }
  return scored.sort((a, b) => a[0] - b[0]).map(x => x[1]);
}
let acActive = -1;
function showSuggest(input) {
  const ul = input.nextElementSibling;
  const q = input.value.trim();
  const hits = searchEquip(q).slice(0, 30);
  const exact = hits.some(h => normKey(h) === normKey(q));
  let html = hits.map(h => `<li data-v="${esc(h)}">${esc(h)}</li>`).join('');
  if (q && !exact) html += `<li data-v="${esc(q)}" class="ac-new">+ "${esc(q)}" 새로 추가</li>`;
  if (!html) { ul.hidden = true; return; }
  ul.innerHTML = html; ul.hidden = false; acActive = -1;
}
function hideSuggest(ul) { if (ul) { ul.hidden = true; ul.innerHTML = ''; } acActive = -1; }
function pickSuggest(li) {
  const input = li.closest('.ac').querySelector('input');
  const row = input.closest('.ex-row');
  /* "레그 익스텐션(한다리씩)"처럼 고르면 이름은 레그 익스텐션, 한쪽씩 켜기 */
  const parsed = normalizeEx({ name: li.dataset.v, unit: 'kg', sets: [] });
  input.value = parsed.name;
  if (parsed.side) { const sc = $('.side-chip', row); sc.classList.add('on'); sc.setAttribute('aria-pressed', 'true'); }
  hideSuggest(li.parentElement);
  showLastHint(row, true);
  row.querySelector('.s-weight').focus();
}
$('#exList').addEventListener('focusin', e => { if (e.target.classList.contains('ex-name')) showSuggest(e.target); });
$('#exList').addEventListener('input', e => { if (e.target.classList.contains('ex-name')) showSuggest(e.target); });
$('#exList').addEventListener('focusout', e => {
  if (e.target.classList.contains('ex-name')) setTimeout(() => hideSuggest(e.target.nextElementSibling), 150);
});
/* 목록을 누르는 순간 입력칸 포커스가 빠지지 않게 */
$('#exList').addEventListener('pointerdown', e => { if (e.target.closest('.ac-list')) e.preventDefault(); });
$('#exList').addEventListener('click', e => { const li = e.target.closest('.ac-list li'); if (li) pickSuggest(li); });
$('#exList').addEventListener('keydown', e => {
  if (!e.target.classList.contains('ex-name')) return;
  const ul = e.target.nextElementSibling;
  if (ul.hidden || e.isComposing) return;   // 한글 조합 중에는 무시
  const items = [...ul.children];
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    acActive = (acActive + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
    items.forEach((li, i) => li.classList.toggle('on', i === acActive));
    items[acActive].scrollIntoView({ block: 'nearest' });
  } else if (e.key === 'Enter') {
    e.preventDefault();   // 엔터로 폼이 저장되지 않게
    const li = items[acActive >= 0 ? acActive : 0];
    if (li && e.target.value.trim()) pickSuggest(li); else hideSuggest(ul);
  } else if (e.key === 'Escape') hideSuggest(ul);
});
$('#exList').addEventListener('click', e => {
  if (e.target.classList.contains('rm')) e.target.closest('.ex-row').remove();
});

function renderFormPhotos() {
  $('#photoPreview').innerHTML = formPhotos.map((b, i) =>
    `<div class="thumb"><img src="${blobUrl(b)}" alt=""><button type="button" data-rmphoto="${i}">✕</button></div>`).join('');
}
$('#photoPreview').addEventListener('click', e => {
  if (e.target.dataset.rmphoto !== undefined) { formPhotos.splice(+e.target.dataset.rmphoto, 1); renderFormPhotos(); }
  else if (e.target.tagName === 'IMG') openLightbox(e.target.src);
});
$$('.photo-input').forEach(inp => inp.onchange = async e => {
  const files = [...e.target.files]; e.target.value = '';
  toast('사진 처리 중…');
  for (const f of files) formPhotos.push(await compressImage(f));
  renderFormPhotos(); toast(`사진 ${files.length}장 추가`);
});

function resetForm(date) {
  editingId = null;
  $('#recForm').reset();
  $('#formTitle').textContent = '운동 기록';
  $('#fDate').value = date || ymd(new Date());
  $('#exList').innerHTML = '';
  formPhotos = []; renderFormPhotos();
  $('#fSync').checked = hasToken() && store('autoSync') !== '0';
  clearDraft();
  fillCopyFrom();
}

function fillForm(r) {
  resetForm(r.date);
  editingId = r.id;
  $('#formTitle').textContent = '기록 수정';
  $('#fTitle').value = r.title || '';
  $('#fDesc').value = r.description || '';
  $('#fResult').value = r.result || '';
  $('#exList').innerHTML = '';
  (r.exercises || []).forEach(addExRow);
  $('#fMemo').value = r.memo || '';
  formPhotos = [...(r.photos || [])]; renderFormPhotos();
  $('#fSync').checked = !!r.gcalEventId || (hasToken() && store('autoSync') !== '0');
}

/* 이전 운동 복사: 제목·내용·종목(세트 포함)만 가져오고 날짜는 오늘 */
function copyRecord(src, date = ymd(new Date())) {
  if (!src) return;
  resetForm(date);
  $('#formTitle').textContent = '운동 기록 (복사)';
  $('#fTitle').value = src.title || '';
  $('#fDesc').value = src.description || '';
  (src.exercises || []).forEach(x => addExRow(JSON.parse(JSON.stringify(x))));
  showView('record');
  toast(`${md(parseYmd(src.date))} 운동을 복사했어요. 기록·무게만 고쳐서 저장하세요.`);
  saveDraftSoon();
}
function fillCopyFrom() {
  const recent = records.slice().sort((a, b) => recOrder(b, a)).slice(0, 30);
  $('#copyFrom').innerHTML = '<option value="">지난 운동 불러오기…</option>' + recent.map(r => {
    const d = parseYmd(r.date);
    const what = r.title || (r.exercises || []).map(x => x.name).slice(0, 3).join(', ') || '운동';
    return `<option value="${r.id}">${d.getMonth() + 1}/${d.getDate()}(${DOW[d.getDay()]}) ${esc(what)}</option>`;
  }).join('');
  $('#copyFrom').hidden = !recent.length;
}
$('#copyFrom').onchange = e => {
  const src = records.find(r => r.id === e.target.value);
  e.target.value = '';
  if (src) copyRecord(src, $('#fDate').value || ymd(new Date()));
};

/* ---- 작성 중 자동 임시저장 (사진 제외) ---- */
function collectExercises() {
  return $$('#exList .ex-row').map(row => normalizeEx({
    name: $('.ex-name', row).value.trim(),
    unit: $('.unit', row).dataset.unit, side: $('.side-chip', row).classList.contains('on'),
    sets: $$('.set-row', row).map(s => ({ weight: $('.s-weight', s).value.trim(), reps: $('.s-reps', s).value.trim() }))
      .filter(t => t.weight || t.reps),
  }));
}
function saveDraft() {
  const d = {
    editingId, date: $('#fDate').value, title: $('#fTitle').value, description: $('#fDesc').value,
    result: $('#fResult').value, memo: $('#fMemo').value, exercises: collectExercises(), formTitle: $('#formTitle').textContent,
  };
  const has = d.title.trim() || d.description.trim() || d.result.trim() || d.memo.trim() || d.exercises.some(x => x.name || x.sets.length);
  if (has) store('draft', JSON.stringify(d)); else clearDraft();
}
let draftTimer;
function saveDraftSoon() { clearTimeout(draftTimer); draftTimer = setTimeout(saveDraft, 400); }
function clearDraft() { clearTimeout(draftTimer); try { localStorage.removeItem('draft'); } catch { } $('#draftNote').hidden = true; }
function loadDraft() { try { return JSON.parse(store('draft') || 'null'); } catch { return null; } }
function restoreDraft(d) {
  const base = d.editingId && records.find(r => r.id === d.editingId);
  if (base) fillForm(base); else resetForm(d.date);
  $('#formTitle').textContent = d.formTitle || $('#formTitle').textContent;
  $('#fDate').value = d.date || $('#fDate').value;
  $('#fTitle').value = d.title || ''; $('#fDesc').value = d.description || '';
  $('#fResult').value = d.result || ''; $('#fMemo').value = d.memo || '';
  $('#exList').innerHTML = '';
  (d.exercises || []).forEach(addExRow);
  store('draft', JSON.stringify(d));
  $('#draftNote').hidden = false;
}
['input', 'change'].forEach(t => $('#recForm').addEventListener(t, saveDraftSoon));
$('#recForm').addEventListener('click', e => { if (e.target.closest('button')) saveDraftSoon(); });
$('#exList').addEventListener('pointerup', saveDraftSoon);
$('#discardDraft').onclick = () => { resetForm(ymd(new Date())); toast('새로 쓰기'); };

$('#cancelEdit').onclick = () => { resetForm(selectedDate); showView('calendar'); };

$('#recForm').onsubmit = async e => {
  e.preventDefault();
  const old = editingId ? records.find(r => r.id === editingId) : null;
  const r = {
    id: editingId || uid(),
    date: $('#fDate').value,
    title: $('#fTitle').value.trim(),
    description: $('#fDesc').value.trim(),
    result: $('#fResult').value.trim(),
    exercises: collectExercises().filter(x => x.name),
    memo: $('#fMemo').value.trim(),
    photos: formPhotos,
    gcalEventId: old?.gcalEventId || null,
    createdAt: old?.createdAt || Date.now(),
  };

  // 새로 입력한 기구는 자동완성 목록에 추가
  const eq = equipList(); let changed = false;
  r.exercises.forEach(x => { if (!eq.includes(x.name)) { eq.push(x.name); changed = true; } });
  if (changed) { store('equip', JSON.stringify(eq)); renderEquipDatalist(); }

  const wantSync = $('#fSync').checked;
  store('autoSync', wantSync ? '1' : '0');
  await saveRecord(r);
  clearDraft();
  const prs = r.exercises.filter(x => isPR(x, r));
  const prMsg = prs.length ? `🏆 신기록! ${prs.map(x => x.name).join(', ')} · ` : '';
  let msg = prMsg + '저장했어요.';
  if (wantSync || r.gcalEventId) {
    try {
      if (wantSync) { r.gcalEventId = await pushToGoogle(r); msg = prMsg + '저장하고 구글 캘린더에 등록했어요.'; }
      else { await gcal(`/calendars/${encodeURIComponent(calId())}/events/${r.gcalEventId}`, { method: 'DELETE' }); r.gcalEventId = null; }
      await saveRecord(r);
    } catch (err) {
      console.error(err);
      msg = '저장은 했지만 구글 캘린더 반영은 실패했어요. 설정에서 다시 연결해 주세요.';
    }
  }
  editingId = null;
  selectedDate = r.date;
  const d = parseYmd(r.date); viewY = d.getFullYear(); viewM = d.getMonth();
  gLoadedKey = '';
  resetForm(selectedDate);
  showView('calendar');
  toast(msg, 3500);
};

/* ---------------- 주간 목표 (한 주 = 일요일 ~ 토요일) ---------------- */
const addDays = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };
const weekStart = d => addDays(parseYmd(ymd(d)), -d.getDay());
const daysBetween = (a, b) => Math.round((b - a) / 864e5);
const md = d => `${d.getMonth() + 1}/${d.getDate()}`;
function getGoal() {
  let g = {}; try { g = JSON.parse(store('goal') || '{}'); } catch { }
  return { perWeek: +g.perWeek || 3, start: g.start || '', end: g.end || '' };
}
/* 같은 날 여러 번 기록해도 1회 */
function workoutDays(from, to) {
  const a = ymd(from), b = ymd(to);
  return new Set(records.filter(r => r.date >= a && r.date < b).map(r => r.date)).size;
}
function goalSummary() {
  const g = getGoal();
  const today = parseYmd(ymd(new Date()));
  const thisWeek = weekStart(today);
  const done = workoutDays(thisWeek, addDays(thisWeek, 7));
  const firstRec = records.map(r => r.date).sort()[0];
  const startD = g.start ? parseYmd(g.start) : firstRec ? parseYmd(firstRec) : today;
  const endD = g.end ? parseYmd(g.end) : null;
  const lastWeek = endD && endD < today ? weekStart(endD) : thisWeek;
  const weeks = [];
  for (let w = weekStart(startD), i = 0; w <= lastWeek && i < 600; w = addDays(w, 7), i++) {
    const n = workoutDays(w, addDays(w, 7));
    weeks.push({ start: w, n, ok: n >= g.perWeek, current: +w === +thisWeek });
  }
  /* 진행 중인 이번 주는 이미 달성했을 때만 달성률에 넣는다 */
  const judged = weeks.filter(w => !w.current || w.ok);
  const achieved = judged.filter(w => w.ok).length;
  /* 연속 달성 주: 가장 최근 주부터 거꾸로 (진행 중인 이번 주가 미달이면 건너뜀) */
  let streak = 0;
  for (let i = weeks.length - 1; i >= 0; i--) {
    if (weeks[i].ok) streak++;
    else if (weeks[i].current) continue;
    else break;
  }
  const s = { g, done, thisWeek, weeks, achieved, judged: judged.length, streak,
    rate: judged.length ? Math.round(achieved / judged.length * 100) : null };
  if (endD) {
    s.daysLeft = daysBetween(today, endD);
    s.weeksLeft = endD < today ? 0 : daysBetween(thisWeek, weekStart(endD)) / 7 + 1;
    s.totalWeeks = Math.max(1, daysBetween(weekStart(startD), weekStart(endD)) / 7 + 1);
  }
  return s;
}
const pipsHtml = (n, goal) => `<span class="pips">${[...Array(Math.max(goal, n))].map((_, i) =>
  `<i class="pip${i < n ? ' on' : ''}"></i>`).join('')}</span>`;

function renderGoal() {
  const s = goalSummary(), g = s.g;
  const left = Math.max(0, g.perWeek - s.done);
  let html = `<div class="row-between"><h3>이번 주 목표</h3><span class="muted">${md(s.thisWeek)}(일) ~ ${md(addDays(s.thisWeek, 6))}(토)</span></div>
    <div class="goal-now">${pipsHtml(s.done, g.perWeek)}<b>${s.done} / ${g.perWeek}회</b>
      <span class="${left ? 'muted' : 'goal-ok'}">${left ? `${left}회 남음` : '🎉 달성!'}</span>
      ${s.streak ? `<span class="streak">🔥 ${s.streak}주 연속</span>` : ''}</div>`;
  const rate = s.rate === null ? '' :
    `<div class="goal-rate"><span>목표 달성률</span><b>${s.rate}%</b><span class="muted">${s.achieved}/${s.judged}주 달성</span></div>
     <div class="bar"><i class="cf" style="width:${s.rate}%"></i></div>`;
  let period;
  if (!g.end) period = `<a href="#" class="goal-link" data-goto="settings">목표 종료일 정하기 ›</a>`;
  else if (s.daysLeft < 0) period = `<span class="muted">목표 기간이 끝났어요 (${g.end})</span>`;
  else period = `<span>${md(parseYmd(g.end))}까지 <b class="dday">${s.daysLeft ? 'D-' + s.daysLeft : 'D-DAY'}</b></span>
      <span class="muted">${s.weeksLeft}주 남음 (전체 ${s.totalWeeks}주)</span>`;
  html += rate + `<div class="row-between goal-period">${period}</div>`;
  $('#goalCard').innerHTML = html;
}
$('#goalCard').addEventListener('click', e => {
  if (e.target.dataset.goto) { e.preventDefault(); showView(e.target.dataset.goto); }
});

function fillGoalForm() {
  const g = getGoal();
  $('#sGoalN').value = g.perWeek; $('#sGoalStart').value = g.start; $('#sGoalEnd').value = g.end;
}
$('#saveGoal').onclick = () => {
  const perWeek = Math.min(7, Math.max(1, parseInt($('#sGoalN').value, 10) || 3));
  const start = $('#sGoalStart').value, end = $('#sGoalEnd').value;
  if (start && end && end < start) return toast('종료일이 시작일보다 빨라요.');
  store('goal', JSON.stringify({ perWeek, start, end }));
  fillGoalForm(); toast('목표를 저장했어요.');
};

function renderGoalWeeks() {
  const s = goalSummary();
  const rows = s.weeks.slice().reverse().map(w => {
    const st = w.ok ? '<span class="goal-ok">달성</span>' : w.current ? '<span class="muted">진행 중</span>' : '<span class="goal-miss">미달</span>';
    return `<div class="week-row"><span class="d">${md(w.start)}~${md(addDays(w.start, 6))}</span>${pipsHtml(w.n, s.g.perWeek)}<span class="n">${w.n}회</span>${st}</div>`;
  }).join('');
  $('#goalWeeks').innerHTML =
    `<div class="stat-tiles"><div class="tile"><b>${s.rate ?? '-'}${s.rate === null ? '' : '<small>%</small>'}</b><span>달성률</span></div>` +
    `<div class="tile"><b>${s.achieved}<small>/${s.judged}</small></b><span>달성한 주</span></div>` +
    `<div class="tile"><b>${s.g.end ? (s.daysLeft >= 0 ? (s.daysLeft ? 'D-' + s.daysLeft : 'D-DAY') : '종료') : '-'}</b><span>${s.g.end ? md(parseYmd(s.g.end)) + '까지' : '종료일 없음'}</span></div></div>` +
    `<p class="muted">주 ${s.g.perWeek}회 목표 · 일요일 시작${s.streak ? ` · <span class="streak">🔥 ${s.streak}주 연속 달성 중</span>` : ''}</p>` +
    `<div class="week-list">${rows || '<div class="empty-msg">아직 기록이 없어요.</div>'}</div>`;
}

/* ---------------- 통계 ---------------- */
let statY = now.getFullYear();
function monthStats(y, m) {
  const prefix = `${y}-${pad(m + 1)}`;
  const recs = records.filter(r => r.date.startsWith(prefix));
  const days = new Set(recs.map(r => r.date));
  const photos = recs.reduce((a, r) => a + (r.photos?.length || 0), 0);
  return { recs, days: days.size, count: recs.length, photos, total: new Date(y, m + 1, 0).getDate() };
}

function renderStats() {
  renderGoalWeeks();
  renderGrowth();
  $('#yTitle').textContent = `${statY}년`;
  const months = [...Array(12)].map((_, m) => monthStats(statY, m));
  const sum = k => months.reduce((a, s) => a + s[k], 0);
  $('#yearTiles').innerHTML =
    `<div class="tile"><b>${sum('days')}</b><span>총 운동일</span></div>` +
    `<div class="tile"><b>${sum('count')}</b><span>총 기록</span></div>` +
    `<div class="tile"><b>${sum('photos')}</b><span>사진</span></div>`;
  $('#monthBars').innerHTML = months.map((s, m) => {
    return `<div class="bar-row" data-m="${m}"><span>${m + 1}월</span>
      <div class="bar"><i class="cf" style="width:${s.days / s.total * 100}%"></i></div>
      <span class="n">${s.days}일 · ${Math.round(s.days / s.total * 100)}%</span></div>`;
  }).join('');
  const sel = $('#statMonth');
  const cur = sel.value !== '' ? +sel.value : (statY === now.getFullYear() ? now.getMonth() : 0);
  sel.innerHTML = months.map((_, m) => `<option value="${m}">${m + 1}월</option>`).join('');
  sel.value = cur;
  renderMonthDetail();
}

function renderMonthDetail() {
  const m = +$('#statMonth').value;
  const s = monthStats(statY, m);
  const list = s.recs.sort((a, b) => a.date.localeCompare(b.date) || a.createdAt - b.createdAt).map(r => {
    const d = parseYmd(r.date);
    const what = esc(r.title || (r.exercises || []).map(x => x.name).join(', ') || '운동') + (r.result ? ' · ' + esc(r.result) : '');
    return `<div><span class="d">${d.getDate()}일(${DOW[d.getDay()]})</span><span>${what}${r.photos?.length ? ' 📷' : ''}</span></div>`;
  }).join('');
  $('#monthDetail').innerHTML =
    `<div class="stat-tiles"><div class="tile"><b>${s.days}<small>/${s.total}</small></b><span>참여일</span></div>` +
    `<div class="tile"><b>${s.count}</b><span>기록</span></div><div class="tile"><b>${fmtW(s.recs.reduce((a, r) => a + recVolume(r), 0))}<small>kg</small></b><span>총 볼륨</span></div></div>` +
    `<div class="mini-list">${list || '<div class="empty-msg">기록이 없어요.</div>'}</div>`;
}
$('#statMonth').onchange = renderMonthDetail;
$('#monthBars').addEventListener('click', e => { const r = e.target.closest('.bar-row'); if (r) { $('#statMonth').value = r.dataset.m; renderMonthDetail(); } });
$('#yPrev').onclick = () => { statY--; renderStats(); };
$('#yNext').onclick = () => { statY++; renderStats(); };

/* ---------------- 구글 캘린더 ---------------- */
/* 일정 읽기/쓰기 + 내 캘린더 목록 읽기(체크된 캘린더를 모두 불러오려고) */
const SCOPES = ['https://www.googleapis.com/auth/calendar.events', 'https://www.googleapis.com/auth/calendar.calendarlist.readonly'];
const SCOPE = SCOPES.join(' ');
let tokenClient = null;
let accessToken = null, tokenExp = 0;
let tokenWaiter = null;

/* 안드로이드 앱(Capacitor) 안에서 실행 중인지 */
const IS_NATIVE = !!window.Capacitor?.isNativePlatform?.();
const NativeGoogle = () => window.Capacitor?.Plugins?.GoogleAuth;
let nativeInited = false;
async function nativeInit() {
  if (nativeInited) return;
  const cid = store('gcid');
  if (!cid) throw new Error('클라이언트 ID가 없어요.');
  await NativeGoogle().initialize({ clientId: cid, scopes: SCOPES, grantOfflineAccess: false });
  nativeInited = true;
}
function setToken(token, sec = 3500) {
  accessToken = token; tokenExp = Date.now() + sec * 1000;
  try { sessionStorage.setItem('gtoken', JSON.stringify({ token: accessToken, exp: tokenExp })); } catch { }
  setBadge();
}
/* 앱에서는 한 번 로그인하면 창 없이 토큰을 다시 받을 수 있다 */
async function nativeRefresh() {
  await nativeInit();
  const a = await NativeGoogle().refresh();
  setToken(a.accessToken);
}

const calId = () => store('gcalId') || 'primary';
const hasToken = () => !!accessToken && Date.now() < tokenExp - 60_000;

try {
  const saved = JSON.parse(sessionStorage.getItem('gtoken') || 'null');
  if (saved && Date.now() < saved.exp) { accessToken = saved.token; tokenExp = saved.exp; }
} catch { /* 무시 */ }

function setBadge() {
  const b = $('#gStatusBadge');
  b.textContent = hasToken() ? '구글 연결됨' : '구글 미연결';
  b.classList.toggle('off', !hasToken());
}

function initTokenClient() {
  const cid = store('gcid');
  if (!cid || !window.google?.accounts?.oauth2) return false;
  tokenClient = google.accounts.oauth2.initTokenClient({
    client_id: cid,
    scope: SCOPE,
    callback: resp => {
      if (resp.error) { tokenWaiter?.reject(new Error(resp.error)); tokenWaiter = null; return; }
      accessToken = resp.access_token;
      tokenExp = Date.now() + (resp.expires_in || 3600) * 1000;
      try { sessionStorage.setItem('gtoken', JSON.stringify({ token: accessToken, exp: tokenExp })); } catch { }
      setBadge();
      tokenWaiter?.resolve(); tokenWaiter = null;
    },
    error_callback: err => { tokenWaiter?.reject(new Error(err.type || 'popup')); tokenWaiter = null; },
  });
  return true;
}
window.onGisLoad = () => { initTokenClient(); setBadge(); };

/* 안드로이드 구글 로그인 오류 코드를 알아볼 수 있게 */
function nativeSignInError(e) {
  const code = String(e?.code ?? e?.data?.code ?? '').replace(/\D/g, '') || (String(e?.message).match(/\b(\d{1,5})\b/) || [])[1] || '';
  const why = {
    10: 'Google Cloud에 Android 클라이언트가 없거나 패키지 이름·SHA-1이 맞지 않아요. 웹 클라이언트와 같은 프로젝트에 Android 유형 클라이언트(패키지 com.workoutlog.app, SHA-1 7D:90:BB:…:58:71)를 만들어 주세요.',
    12500: 'OAuth 동의 화면 설정이 덜 됐어요. 앱 이름·지원 이메일을 넣고, 테스트 사용자에 로그인할 Gmail을 추가해 주세요.',
    12501: '로그인을 취소했어요.',
    7: '인터넷 연결을 확인해 주세요.',
    8: '구글 서비스 내부 오류예요. 잠시 뒤 다시 시도해 주세요.',
  }[code];
  return `${why || e?.message || '알 수 없는 오류'}${code ? ` (오류 코드 ${code})` : ''}`;
}

/* 반드시 사용자 클릭 안에서 호출해야 팝업이 막히지 않는다 */
async function requestToken(prompt = '') {
  if (IS_NATIVE) {
    if (!prompt && store('gNative') === '1') { try { return await nativeRefresh(); } catch { /* 로그인 창으로 */ } }
    await nativeInit();
    let u;
    try { u = await NativeGoogle().signIn(); }
    catch (e) { throw new Error(nativeSignInError(e)); }
    setToken(u.authentication.accessToken, u.authentication.expires_in || 3500);
    store('gNative', '1');
    return;
  }
  if (!tokenClient && !initTokenClient()) return Promise.reject(new Error('클라이언트 ID가 없거나 Google 스크립트를 불러오지 못했어요.'));
  return new Promise((resolve, reject) => {
    tokenWaiter = { resolve, reject };
    tokenClient.requestAccessToken({ prompt });
  });
}

async function gcal(path, opts = {}) {
  if (!hasToken()) await requestToken();
  const res = await fetch('https://www.googleapis.com/calendar/v3' + path, {
    ...opts,
    headers: { Authorization: 'Bearer ' + accessToken, 'Content-Type': 'application/json', ...(opts.headers || {}) },
  });
  if (res.status === 401) { accessToken = null; setBadge(); throw new Error('인증 만료'); }
  if (!res.ok && res.status !== 410) throw new Error(`Calendar API ${res.status}: ${await res.text()}`);
  return res.status === 204 || res.status === 410 ? null : res.json();
}

function eventBody(r) {
  const next = parseYmd(r.date); next.setDate(next.getDate() + 1);
  const summary = `💪 운동${r.title ? ': ' + r.title : ''}`;
  const lines = [];
  if (r.description) lines.push(r.description);
  if (r.result) lines.push('', `기록: ${r.result}`);
  if (r.exercises?.length) lines.push('', ...r.exercises.map(x => `${x.name}${x.side ? ' (한쪽씩)' : ''}${setsText(x) ? '  ' + setsText(x) : ''}`));
  if (r.memo) lines.push('', '메모: ' + r.memo);
  if (r.photos?.length) lines.push('', `📷 사진 ${r.photos.length}장 (앱에 저장됨)`);
  return {
    summary,
    description: lines.join('\n'),
    start: { date: r.date },
    end: { date: ymd(next) },
    colorId: '6',
    extendedProperties: { private: { workoutLogId: r.id, ...packRecord(r) } },
  };
}

/* ---- 다른 기기(아이폰 웹 ↔ 안드로이드 앱)에서 구글 캘린더로 올린 운동 기록 주고받기 ----
   일정의 숨은 속성(extendedProperties.private)에 기록 전체(사진 제외)를 나눠 담는다.
   값 하나는 1024자 제한이 있어서 300자씩 자른다(한글 3바이트여도 안전). */
const CHUNK = 300;
function packRecord(r) {
  const lite = { id: r.id, date: r.date, title: r.title, description: r.description, result: r.result,
    exercises: r.exercises, memo: r.memo, createdAt: r.createdAt, photoCount: (r.photos || []).length };
  const json = JSON.stringify(lite);
  const out = { wl_v: '1', wl_n: String(Math.ceil(json.length / CHUNK)) };
  for (let i = 0; i * CHUNK < json.length; i++) out['wl_' + i] = json.slice(i * CHUNK, (i + 1) * CHUNK);
  return out;
}
function unpackRecord(ev) {
  const p = ev.extendedProperties?.private || {};
  if (p.wl_v === '1') {
    try {
      let json = '';
      for (let i = 0; i < +p.wl_n; i++) json += p['wl_' + i] ?? '';
      const r = JSON.parse(json);
      if (r && r.id && r.date) return r;
    } catch (e) { console.warn('기록 데이터 읽기 실패', e); }
  }
  /* 예전 방식으로 올린 일정: 제목·설명 글에서 최대한 되살린다 */
  const r = { id: p.workoutLogId, date: ev.start?.date || ymd(new Date(ev.start?.dateTime)), title: '', description: '', result: '', memo: '', exercises: [] };
  r.title = String(ev.summary || '').replace(/^💪\s*운동\s*:?\s*/, '');
  const rest = [];
  for (const line of String(ev.description || '').split('\n')) {
    if (/^기록:\s*/.test(line)) r.result = line.replace(/^기록:\s*/, '');
    else if (/^메모:\s*/.test(line)) r.memo = line.replace(/^메모:\s*/, '');
    else if (/^📷 사진/.test(line)) continue;
    else rest.push(line);
  }
  r.description = rest.join('\n').trim();
  return r;
}
const ignoredIds = () => { try { return new Set(JSON.parse(store('ignoredIds') || '[]')); } catch { return new Set(); } };
function ignoreId(id) { const s = ignoredIds(); s.add(id); store('ignoredIds', JSON.stringify([...s].slice(-500))); }

/* 구글 일정 중 운동 기록을 이 기기 기록으로 가져온다. 가져온(바뀐) 개수를 돌려준다 */
async function importFromEvents(events) {
  const ignored = ignoredIds();
  let n = 0;
  for (const ev of events) {
    const id = ev.extendedProperties?.private?.workoutLogId;
    if (!id || ev.status === 'cancelled' || ignored.has(id)) continue;
    const local = records.find(r => r.id === id);
    /* 이 기기에서 만든 기록이면 건너뜀. 가져온 기록은 일정이 바뀌었을 때만 갱신 */
    if (local && (!local.imported || local.gUpdated >= ev.updated)) continue;
    const r = normalize(unpackRecord(ev));
    r.id = id;
    r.photos = local?.photos || [];
    r.createdAt ||= Date.parse(ev.created) || Date.now();
    r.gcalEventId = ev.id;
    r.imported = true;
    r.gUpdated = ev.updated;
    delete r.photoCount;
    await p(os('readwrite').put(r));
    n++;
  }
  if (n) await loadAll();
  return n;
}

/* 설정의 "기록 동기화": 이 기기 기록을 구글 일정에 다시 올리고(전체 데이터 포함), 다른 기기 기록을 가져온다 */
async function syncAllWithGoogle() {
  const msg = $('#gMsg');
  if (!hasToken()) await requestToken();
  let up = 0, fail = 0;
  const mine = records.filter(r => r.gcalEventId && !r.imported);
  for (const r of mine) {
    msg.textContent = `구글 캘린더에 올리는 중… (${++up}/${mine.length})`;
    try { r.gcalEventId = await pushToGoogle(r); await p(os('readwrite').put(r)); } catch (e) { console.error(e); fail++; }
  }
  msg.textContent = '다른 기기의 운동 기록을 찾는 중…';
  const timeMin = new Date(new Date().getFullYear() - 2, 0, 1).toISOString();
  const timeMax = addDays(new Date(), 60).toISOString();
  const cals = await visibleCalendars();
  let events = [];
  for (const c of cals) {
    let pageToken = '';
    do {
      const d = await gcal(`/calendars/${encodeURIComponent(c.id)}/events?singleEvents=true&maxResults=2500&timeMin=${encodeURIComponent(timeMin)}&timeMax=${encodeURIComponent(timeMax)}&privateExtendedProperty=wl_v%3D1${pageToken ? '&pageToken=' + encodeURIComponent(pageToken) : ''}`).catch(() => null);
      events = events.concat(d?.items || []);
      pageToken = d?.nextPageToken || '';
    } while (pageToken);
    /* 예전 방식으로 올린 일정(wl_v 없음)은 제목으로 찾는다 */
    const old = await gcal(`/calendars/${encodeURIComponent(c.id)}/events?singleEvents=true&maxResults=2500&q=${encodeURIComponent('💪 운동')}&timeMin=${encodeURIComponent(timeMin)}&timeMax=${encodeURIComponent(timeMax)}`).catch(() => null);
    events = events.concat((old?.items || []).filter(ev => ev.extendedProperties?.private?.workoutLogId));
  }
  const got = await importFromEvents(events);
  await loadAll();
  gLoadedKey = '';
  renderCalendar();
  msg.textContent = `동기화 완료: 이 기기 기록 ${mine.length - fail}개를 올리고, 다른 기기 기록 ${got}개를 가져왔어요.${fail ? ` (${fail}개 실패)` : ''}`;
}

async function pushToGoogle(r) {
  const base = `/calendars/${encodeURIComponent(calId())}/events`;
  if (r.gcalEventId) {
    try { const ev = await gcal(`${base}/${r.gcalEventId}`, { method: 'PATCH', body: JSON.stringify(eventBody(r)) }); if (ev) return ev.id; }
    catch (e) { if (!/404/.test(e.message)) throw e; }
  }
  const ev = await gcal(base, { method: 'POST', body: JSON.stringify(eventBody(r)) });
  return ev.id;
}

/* 구글 캘린더에서 체크(표시)해 둔 캘린더 목록. 권한이 없으면 기록용 캘린더 하나만 */
let calListCache = null;
async function visibleCalendars() {
  if (calListCache?.token === accessToken) return calListCache.list;
  let list;
  try {
    const data = await gcal('/users/me/calendarList?maxResults=250');
    list = (data.items || []).filter(c => c.selected || c.id === calId() || (c.primary && calId() === 'primary'))
      .map(c => ({ id: c.id, name: c.summaryOverride || c.summary, color: c.backgroundColor }));
  } catch (e) {
    console.warn('캘린더 목록을 못 읽음 → 기록용 캘린더만 표시', e);
    list = [{ id: calId(), name: '', color: '' }];
  }
  calListCache = { token: accessToken, list };
  return list;
}

async function loadGoogleMonth(force = false) {
  if (!hasToken()) return;
  const key = `${viewY}-${viewM}-${calId()}`;
  if (!force && key === gLoadedKey) return;
  gLoadedKey = key;
  const timeMin = new Date(viewY, viewM, 1).toISOString();
  const timeMax = new Date(viewY, viewM + 1, 1).toISOString();
  try {
    const cals = await visibleCalendars();
    const q = `/events?singleEvents=true&orderBy=startTime&maxResults=250&timeMin=${encodeURIComponent(timeMin)}&timeMax=${encodeURIComponent(timeMax)}`;
    const results = await Promise.all(cals.map(c =>
      gcal(`/calendars/${encodeURIComponent(c.id)}${q}`)
        .then(d => (d?.items || []).map(ev => ({ ...ev, _cal: c })))
        .catch(e => { console.warn('캘린더 불러오기 실패:', c.name, e); return []; })));
    const items = results.flat().sort((a, b) =>
      (a.start.dateTime || a.start.date).localeCompare(b.start.dateTime || b.start.date));
    const got = await importFromEvents(items);
    if (got) toast(`다른 기기에서 올린 운동 기록 ${got}개를 가져왔어요.`);
    gEvents = {};
    for (const ev of items) {
      if (ev.status === 'cancelled') continue;
      if (ev.start.date) {           // 종일 일정: 여러 날이면 각 날짜에 표시
        for (let d = parseYmd(ev.start.date), end = parseYmd(ev.end.date); d < end; d.setDate(d.getDate() + 1))
          (gEvents[ymd(d)] ||= []).push(ev);
      } else {
        (gEvents[ymd(new Date(ev.start.dateTime))] ||= []).push(ev);
      }
    }
    if (`${viewY}-${viewM}-${calId()}` === key) renderCalendarCellsOnly();
  } catch (e) {
    console.error(e); gLoadedKey = '';
    toast('구글 일정을 불러오지 못했어요.');
  }
}
/* 이벤트 로드 후 다시 그리기 (재요청 없이) */
function renderCalendarCellsOnly() { const k = gLoadedKey; renderCalendar(); gLoadedKey = k; }

$('#gConnect').onclick = async () => {
  const cid = $('#sClientId').value.trim();
  if (!cid) return ($('#gMsg').textContent = '클라이언트 ID를 입력하세요.');
  if (cid !== store('gcid')) { store('gcid', cid); tokenClient = null; nativeInited = false; }
  store('gcalId', $('#sCalId').value.trim() || 'primary');
  if (!IS_NATIVE && location.protocol === 'file:') {
    $('#gMsg').textContent = '파일을 직접 열면 구글 로그인이 안 됩니다. http://localhost 나 https 주소로 열어 주세요.';
    return;
  }
  $('#gMsg').textContent = '구글 로그인 창을 확인하세요…';
  try {
    await requestToken('consent');
    $('#gMsg').textContent = '연결됐어요! 캘린더 탭에서 구글 일정이 함께 보입니다.';
    gLoadedKey = ''; store('autoSync', '1');
  } catch (e) {
    $('#gMsg').textContent = '연결 실패: ' + e.message;
  }
};
$('#gSyncAll').onclick = async () => {
  const b = $('#gSyncAll'); b.disabled = true;
  try { await syncAllWithGoogle(); }
  catch (e) { $('#gMsg').textContent = '동기화 실패: ' + e.message; }
  finally { b.disabled = false; }
};
$('#gDisconnect').onclick = () => {
  if (IS_NATIVE) { NativeGoogle()?.signOut().catch(() => { }); store('gNative', '0'); }
  else if (accessToken && window.google?.accounts?.oauth2) google.accounts.oauth2.revoke(accessToken, () => { });
  accessToken = null; tokenExp = 0; gEvents = {}; gLoadedKey = '';
  try { sessionStorage.removeItem('gtoken'); } catch { }
  setBadge(); $('#gMsg').textContent = '연결을 해제했어요.';
};
$('#gStatusBadge').onclick = async () => {
  if (hasToken()) return;
  if (!store('gcid')) return showView('settings');
  try { await requestToken(); gLoadedKey = ''; renderCalendar(); } catch { toast('구글 연결에 실패했어요.'); }
};

/* ---------------- 설정: 기구 목록 / 백업 ---------------- */
$('#saveEquip').onclick = () => {
  const list = $('#sEquip').value.split('\n').map(s => s.trim()).filter(Boolean);
  store('equip', JSON.stringify(list)); renderEquipDatalist(); toast('기구 목록을 저장했어요.');
};

const blobToDataUrl = b => new Promise(res => { const fr = new FileReader(); fr.onload = () => res(fr.result); fr.readAsDataURL(b); });
$('#exportBtn').onclick = async () => {
  toast('백업 파일 만드는 중…');
  const out = [];
  for (const r of records) out.push({ ...r, photos: await Promise.all((r.photos || []).map(blobToDataUrl)) });
  const json = JSON.stringify({ version: 1, exportedAt: new Date().toISOString(), equip: equipList(), goal: getGoal(), records: out });
  const fileName = `운동기록_백업_${ymd(new Date())}.json`;
  if (IS_NATIVE) {
    // 앱에서는 다운로드 대신 공유 창(드라이브·카톡 등)으로 내보낸다
    try {
      const { Filesystem, Share } = window.Capacitor.Plugins;
      const res = await Filesystem.writeFile({ path: fileName, data: json, directory: 'CACHE', encoding: 'utf8' });
      await Share.share({ title: fileName, url: res.uri, dialogTitle: '백업 파일 저장' });
      markBackedUp();
    } catch (err) { if (!/cancel/i.test(err.message)) toast('백업 실패: ' + err.message); }
    return;
  }
  const blob = new Blob([json], { type: 'application/json' });
  const file = new File([blob], fileName, { type: 'application/json' });
  /* 아이폰: 공유 시트로 "파일에 저장"·iCloud Drive 등에 바로 저장 */
  if (navigator.canShare?.({ files: [file] }) && /iPhone|iPad|Android/i.test(navigator.userAgent)) {
    try { await navigator.share({ files: [file], title: fileName }); markBackedUp(); return; }
    catch (err) { if (err.name === 'AbortError') return; }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = fileName; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  markBackedUp();
};
function markBackedUp() { store('lastBackup', String(Date.now())); renderBackupNote(); toast('백업 파일을 저장했어요.'); }
$('#importFile').onchange = async e => {
  const f = e.target.files[0]; e.target.value = ''; if (!f) return;
  try {
    const data = JSON.parse(await f.text());
    if (!Array.isArray(data.records)) throw new Error('형식이 맞지 않아요');
    if (!confirm(`기록 ${data.records.length}개를 불러올까요? 같은 기록은 덮어씁니다.`)) return;
    for (const r of data.records) {
      r.photos = await Promise.all((r.photos || []).map(u => fetch(u).then(x => x.blob())));
      await p(os('readwrite').put(r));
    }
    if (Array.isArray(data.equip)) store('equip', JSON.stringify(data.equip));
    if (data.goal && typeof data.goal === 'object') store('goal', JSON.stringify(data.goal));
    await loadAll(); renderEquipDatalist(); toast('불러오기 완료!'); showView('calendar');
  } catch (err) { toast('불러오기 실패: ' + err.message); }
};

/* ---------------- 종목별 성장 그래프 ---------------- */
function exerciseNames() {
  const count = new Map();
  for (const r of records) for (const x of r.exercises || []) {
    if (!(x.sets || []).some(t => toKg(t.weight, x.unit) > 0)) continue;
    const k = [...count.keys()].find(n => sameEx(n, x.name)) || x.name;
    count.set(k, (count.get(k) || 0) + 1);
  }
  return [...count.entries()].sort((a, b) => b[1] - a[1]).map(e => e[0]);
}
function renderGrowth() {
  const names = exerciseNames();
  const sel = $('#growthEx');
  const prev = sel.value;
  sel.innerHTML = names.map(n => `<option>${esc(n)}</option>`).join('');
  if (!names.length) { sel.hidden = true; $('#growthBody').innerHTML = '<div class="empty-msg">무게를 적은 종목 기록이 쌓이면 그래프가 보여요.</div>'; return; }
  sel.hidden = false;
  sel.value = names.includes(prev) ? prev : names[0];
  const name = sel.value;
  const pts = [];
  for (const r of records.slice().sort(recOrder)) for (const x of r.exercises || []) {
    if (!sameEx(x.name, name)) continue;
    const kg = exMaxKg(x); if (!kg) continue;
    pts.push({ r, x, kg, vol: exVolume(x) });
  }
  const unit = pts[pts.length - 1]?.x.unit || 'kg';
  const W = 320, H = 150, P = { l: 34, r: 10, t: 12, b: 22 };
  const vals = pts.map(p => fromKg(p.kg, unit));
  let lo = Math.min(...vals), hi = Math.max(...vals);
  if (hi === lo) { lo = Math.max(0, lo - 5); hi += 5; }
  const pad = (hi - lo) * 0.1; lo = Math.max(0, lo - pad); hi += pad;
  const X = i => P.l + (pts.length === 1 ? (W - P.l - P.r) / 2 : i * (W - P.l - P.r) / (pts.length - 1));
  const Y = v => P.t + (1 - (v - lo) / (hi - lo)) * (H - P.t - P.b);
  let best = 0;
  const dots = pts.map((p, i) => {
    const v = vals[i]; const pr = i > 0 && p.kg > best + 1e-9; best = Math.max(best, p.kg);
    return `<circle cx="${X(i).toFixed(1)}" cy="${Y(v).toFixed(1)}" r="${pr ? 5 : 3.5}" class="${pr ? 'g-pr' : 'g-dot'}"><title>${md(parseYmd(p.r.date))} ${fmtW(v)}${unit}${pr ? ' PR' : ''}</title></circle>`;
  }).join('');
  const line = pts.map((p, i) => `${i ? 'L' : 'M'}${X(i).toFixed(1)},${Y(vals[i]).toFixed(1)}`).join('');
  const ticks = [lo, (lo + hi) / 2, hi].map(v => `<text x="${P.l - 4}" y="${Y(v) + 4}" text-anchor="end" class="g-axis">${fmtW(v)}</text><line x1="${P.l}" x2="${W - P.r}" y1="${Y(v)}" y2="${Y(v)}" class="g-grid"/>`).join('');
  const xl = pts.length > 1 ? `<text x="${X(0)}" y="${H - 6}" class="g-axis">${md(parseYmd(pts[0].r.date))}</text><text x="${X(pts.length - 1)}" y="${H - 6}" text-anchor="end" class="g-axis">${md(parseYmd(pts[pts.length - 1].r.date))}</text>` : '';
  const bestP = pts.reduce((a, p) => (p.kg > a.kg ? p : a), pts[0]);
  const recent = pts.slice(-5).reverse().map(p =>
    `<div><span class="d">${md(parseYmd(p.r.date))}</span><span>${esc(setsText(p.x))}</span><span class="muted">${p.vol ? fmtW(p.vol) + 'kg' : ''}</span></div>`).join('');
  $('#growthBody').innerHTML =
    `<svg viewBox="0 0 ${W} ${H}" class="growth-svg" role="img" aria-label="${esc(name)} 최고 무게 추이">${ticks}<path d="${line}" class="g-line"/>${dots}${xl}</svg>
     <div class="stat-tiles"><div class="tile"><b>${fmtW(fromKg(bestP.kg, unit))}<small>${unit}</small></b><span>최고 무게 (${md(parseYmd(bestP.r.date))})</span></div>
       <div class="tile"><b>${pts.length}</b><span>한 횟수</span></div>
       <div class="tile"><b>${fmtW(Math.max(...pts.map(p => p.vol)))}<small>kg</small></b><span>최고 볼륨</span></div></div>
     <p class="muted">점 = 그날 가장 무거운 세트 · 큰 점 = 신기록</p>
     <div class="mini-list growth-list">${recent}</div>`;
}
$('#growthEx').onchange = renderGrowth;

/* ---------------- 기록 검색 (제목·내용·종목·메모, 초성 가능) ---------------- */
function searchRecords(q) {
  const k = normKey(q);
  if (!k) return [];
  const onlyCho = /^[ㄱ-ㅎ]+$/.test(k);
  const hit = s => { const n = normKey(s || ''); return n.includes(k) || (onlyCho && choseong(n).includes(k)); };
  return records.filter(r => hit(r.title) || hit(r.description) || hit(r.result) || hit(r.memo) || (r.exercises || []).some(x => hit(x.name)))
    .sort((a, b) => recOrder(b, a));
}
$('#searchInput').addEventListener('input', e => {
  const q = e.target.value.trim();
  const res = searchRecords(q);
  $('#searchResults').innerHTML = !q ? '' : res.length
    ? `<p class="muted">${res.length}개 찾음</p>` + res.slice(0, 50).map(r => {
      const d = parseYmd(r.date);
      const exs = (r.exercises || []).map(x => x.name).join(', ');
      return `<button type="button" class="search-hit" data-date="${r.date}"><span class="d">${d.getFullYear() % 100}.${d.getMonth() + 1}.${d.getDate()}(${DOW[d.getDay()]})</span>
        <span><b>${esc(r.title || '운동')}</b>${r.result ? ` · ${esc(r.result)}` : ''}${exs ? `<br><span class="muted">${esc(exs)}</span>` : ''}</span></button>`;
    }).join('')
    : '<div class="empty-msg">찾는 기록이 없어요.</div>';
});
$('#searchResults').addEventListener('click', e => {
  const b = e.target.closest('.search-hit'); if (!b) return;
  selectedDate = b.dataset.date;
  const d = parseYmd(selectedDate); viewY = d.getFullYear(); viewM = d.getMonth();
  renderCalendar();
  $('#dayTitle').scrollIntoView({ behavior: 'smooth', block: 'start' });
});

/* ---------------- 백업 알림 ---------------- */
function renderBackupNote() {
  const last = +store('lastBackup') || 0;
  $('#lastBackupText').textContent = last ? `마지막 백업: ${ymd(new Date(last))}` : '아직 백업한 적 없어요.';
  const el = $('#backupNote');
  if (!records.length || Date.now() < (+store('backupSnooze') || 0)) { el.hidden = true; return; }
  const since = last || Math.min(...records.map(r => r.createdAt || Date.now()));
  const days = Math.floor((Date.now() - since) / 864e5);
  if (days < 7) { el.hidden = true; return; }
  el.hidden = false;
  $('#backupNoteText').textContent = last ? `마지막 백업이 ${days}일 전이에요.` : `기록 ${records.length}개를 아직 백업하지 않았어요.`;
}
$('#backupNow').onclick = () => $('#exportBtn').click();
$('#backupLater').onclick = () => { store('backupSnooze', String(Date.now() + 3 * 864e5)); renderBackupNote(); };

/* ---------------- 오프라인 사용 (서비스 워커) ---------------- */
if ('serviceWorker' in navigator && !IS_NATIVE && /^https?:$/.test(location.protocol)) {
  window.addEventListener('load', () => navigator.serviceWorker.register('sw.js').catch(err => console.warn('오프라인 준비 실패', err)));
}

/* ---------------- 시작 ---------------- */
(async function init() {
  db = await openDB();
  await loadAll();
  migrateEquip();
  renderEquipDatalist();
  $('#sClientId').value = store('gcid') || '';
  $('#sCalId').value = store('gcalId') || '';
  fillGoalForm();
  $('#sEquip').value = equipList().join('\n');
  setBadge();
  if (IS_NATIVE) {
    $('#sClientIdHint').textContent = '안드로이드 앱에서도 "웹 애플리케이션" 유형의 클라이언트 ID를 넣으세요. (안드로이드 유형 클라이언트는 따로 만들어 두기만 하면 됩니다)';
    // 예전에 연결했으면 창 없이 조용히 다시 연결
    if (store('gNative') === '1' && !hasToken()) nativeRefresh().then(() => { gLoadedKey = ''; renderCalendar(); }).catch(() => { });
  }
  const draft = loadDraft();
  resetForm(selectedDate);
  if (draft) { restoreDraft(draft); toast('작성 중이던 기록이 있어요. 기록 탭에서 이어서 쓰세요.', 4000); }
  renderCalendar();
})();
