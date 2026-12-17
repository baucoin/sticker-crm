// Sticker Art CRM: plain JavaScript, no build step. Talks straight to Supabase.
import { createClient } from 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.45.4/+esm';

const cfg = window.CRM_CONFIG || {};
const sb = createClient(cfg.supabaseUrl, cfg.supabaseAnonKey);
const $app = document.getElementById('app');

// ---------- helpers ----------
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const today = () => new Date().toLocaleDateString('en-CA'); // YYYY-MM-DD in local time
const fmtDate = (d) => d ? new Date(d.length === 10 ? d + 'T12:00:00' : d).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) : '';
const fmtDateTime = (d) => d ? new Date(d).toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' }) : '';
const money = (n) => n == null ? '' : '$' + Number(n).toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 0 });
const localDate = (iso) => new Date(iso).toLocaleDateString('en-CA'); // YYYY-MM-DD in Bryant's time zone, not UTC
// Build a PostgREST "or" filter that matches text containing q in any of cols (quotes so commas/parentheses work)
// Word search: every word must appear somewhere (any order), so "grand canyon caverns" finds "Grand Canyon Cavern Inn". Plurals and filler words are loosened.
const STOP = new Set(['the', 'and', 'of', 'a', '&', 'inc', 'llc', 'co']);
const words = (q) => q.toLowerCase().split(/[\s,/&+-]+/).filter((w) => w && !STOP.has(w)).map((w) => (w.length > 4 && w.endsWith('s') ? w.slice(0, -1) : w));
const wordSearch = (query, cols, q) => { const W = words(q); if (!W.length) return query.or(orIlike(cols, q)); W.forEach((w) => { query = query.or(orIlike(cols, w)); }); return query; };
const orIlike = (cols, q) => { const v = q.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '\\%').replace(/_/g, '\\_').replace(/\*/g, ' '); return cols.map((c) => `${c}.ilike."%${v}%"`).join(','); };
let routeSeq = 0;
const noteDrafts = {}; // half-typed notes per store survive page redraws
// Stop double-clicks/Enter from saving twice: a form can submit once every 1.5 s
document.addEventListener('submit', (e) => {
  const f = e.target;
  if (f.dataset.busy) { e.preventDefault(); e.stopImmediatePropagation(); return; }
  f.dataset.busy = '1'; f.querySelectorAll('button').forEach((b) => (b.disabled = true));
  setTimeout(() => { delete f.dataset.busy; f.querySelectorAll('button').forEach((b) => (b.disabled = false)); }, 1500);
}, true);
const dueClass = (d) => !d ? '' : d < today() ? 'overdue' : d === today() ? 'due-today' : '';
function toast(msg) { const t = document.getElementById('toast'); t.textContent = msg; t.classList.add('show'); setTimeout(() => t.classList.remove('show'), 2200); }
function fail(error) { if (error) { console.error(error); toast('Error: ' + (error.message || error)); throw error; } }
const KINDS = { note: 'Note', email: 'Email', call: 'Call', faire: 'Faire message', mail: 'Mail', order: 'Order', task: 'Task done', system: 'Update' };
const STATUSES = ['not-contacted', 'contacted', 'replied', 'ordered', 'seasonal-hold', 'sample-hold', 'skip'];
const ACCOUNT = ['Active', 'Overdue', 'Lapsed', 'Dormant', 'Closed'];
const CHANNELS = ['faire', 'direct', 'both', 'prospect'];
// Every follow-up says what to do. These four are the choices when setting one.
const FU_TYPES = ['Call', 'Email', 'Faire', 'Other'];
const FU_TITLE = { Call: 'Call', Email: 'Email', Faire: 'Faire message', Other: 'Follow up' };
const CATEGORIES = [...FU_TYPES, 'Sample', 'Ship', 'Meeting', 'Thank-you'];
// store id -> its next open task, so a follow-up date with no task can be flagged
async function openTaskMap() {
  const { data, error } = await sb.from('tasks').select('store_id,title,category,due_date').is('done_at', null).not('store_id', 'is', null).order('due_date', { nullsFirst: false }).limit(10000);
  fail(error); const m = {}; data.forEach((t) => { m[t.store_id] ||= t; }); return m;
}
// put the next task on each store row; stores with no task go first
function markTasks(rows, m) { rows.forEach((s) => { s._task = m[s.id] || null; }); return rows.sort((a, b) => (a._task ? 1 : 0) - (b._task ? 1 : 0)); }
const typePicker = (name, cls = '') => `<div class="fu-types ${cls}" role="radiogroup">${FU_TYPES.map((t) => `<label class="fu-type"><input type="radio" name="${name}" value="${t}" required><span>${t}</span></label>`).join('')}</div>`;
let me = null;

function storeTags(s) {
  let h = '';
  if (s.key_account) h += '<span class="tag key">Key account</span>';
  if (s.holdout) h += '<span class="tag hold">Holdout</span>';
  if (s.archived_at) h += '<span class="tag">Archived</span>';
  for (const t of s.tags || []) h += `<span class="tag">${esc(t)}</span>`;
  return h;
}

// ---------- router ----------
const routes = [
  [/^#?\/?$/, viewToday],
  [/^#\/stores$/, viewStores],
  [/^#\/stores\/new$/, viewNewStore],
  [/^#\/store\/([\w-]+)$/, viewStore],
  [/^#\/tasks$/, viewTasks],
  [/^#\/followups$/, viewFollowups],
  [/^#\/orders$/, viewOrders],
  [/^#\/activity$/, viewActivity],
  [/^#\/search\/(.*)$/, viewSearch],
  [/^#\/settings$/, viewSettings],
  [/^#\/playbook$/, viewPlaybook],
];
async function route() {
  if (!me) return viewLogin();
  const h = location.hash || '#/';
  const seq = ++routeSeq;
  document.body.classList.remove('wide');
  if (!h.startsWith('#/search/')) document.querySelector('#quicksearch input').value = '';
  document.querySelectorAll('nav a').forEach((a) => a.classList.toggle('on', a.getAttribute('href') === h.split('?')[0]));
  for (const [re, fn] of routes) {
    const m = h.split('?')[0].match(re);
    if (m) {
      window.scrollTo(0, 0);
      const args = m.slice(1).map((x) => { try { return decodeURIComponent(x); } catch { return x; } });
      try { await fn(...args); } catch (e) { console.error(e); if (seq === routeSeq) $app.innerHTML = `<div class="panel"><p>Something went wrong loading this page.</p><p class="muted small">${esc(e.message || e)}</p><p><a href="#/">Back to Today</a></p></div>`; }
      return;
    }
  }
  $app.innerHTML = '<p>Not found.</p>';
}
window.addEventListener('hashchange', route);
const params = () => new URLSearchParams((location.hash.split('?')[1]) || '');

// ---------- auth ----------
function viewLogin() {
  const seq = routeSeq;
  ['nav', 'quicksearch', 'signout', 'settingslink'].forEach((id) => (document.getElementById(id).hidden = true));
  if (seq !== routeSeq) return;
  $app.innerHTML = `
  <div class="panel login">
    <h1>Sign in</h1>
    <form class="stack" id="loginform">
      <label>Email<input type="email" name="email" required autocomplete="username"></label>
      <label>Password<input type="password" name="password" required autocomplete="current-password"></label>
      <button>Sign in</button>
    </form>
    <div class="stack" style="margin-top:12px">
      <button type="button" class="ghost" id="googlein" hidden>Sign in with Google</button>
      <button type="button" class="link small" id="emaillink">Forgot your password? Email me a sign-in link</button>
    </div>
  </div>`;
  const f = document.getElementById('loginform');
  const back = location.origin + '/';
  // The Google button shows only once Google sign-in is turned on in Supabase
  fetch(cfg.supabaseUrl + '/auth/v1/settings', { headers: { apikey: cfg.supabaseAnonKey } }).then((r) => r.json())
    .then((x) => { if (x?.external?.google) document.getElementById('googlein').hidden = false; }).catch(() => {});
  document.getElementById('googlein').onclick = async () => {
    const { error } = await sb.auth.signInWithOAuth({ provider: 'google', options: { redirectTo: back } });
    if (error) toast(error.message);
  };
  document.getElementById('emaillink').onclick = async () => {
    if (!f.email.value) return toast('Type your email first');
    const { error } = await sb.auth.signInWithOtp({ email: f.email.value, options: { shouldCreateUser: false, emailRedirectTo: back } });
    toast(error ? error.message : 'Check your email for a sign-in link');
  };
  f.onsubmit = async (e) => {
    e.preventDefault();
    const { error } = await sb.auth.signInWithPassword({ email: f.email.value, password: f.password.value });
    if (error) toast(error.message);
  };
}
document.getElementById('signout').onclick = () => sb.auth.signOut();
// quick search with live suggestions (like Highrise)
const qsForm = document.getElementById('quicksearch'), qsInput = qsForm.querySelector('input');
const qsBox = document.createElement('div'); qsBox.className = 'qs-drop'; qsBox.hidden = true; qsForm.appendChild(qsBox);
let qsTimer, qsSeq = 0, qsSel = -1;
const qsItems = () => [...qsBox.querySelectorAll('a')];
const qsHi = (i) => { const L = qsItems(); qsSel = Math.max(-1, Math.min(i, L.length - 1)); L.forEach((a, j) => a.classList.toggle('on', j === qsSel)); };
const qsClose = () => { qsBox.hidden = true; qsSel = -1; };
qsInput.setAttribute('autocomplete', 'off');
qsInput.addEventListener('input', () => {
  clearTimeout(qsTimer); const q = qsInput.value.trim();
  if (q.length < 2) return qsClose();
  qsTimer = setTimeout(async () => {
    const my = ++qsSeq;
    const [st, ppl] = await Promise.all([
      wordSearch(sb.from('stores').select('id,name,city,state,archived_at,key_account'), ['name', 'city', 'email'], q).order('archived_at', { nullsFirst: true }).order('name').limit(8),
      sb.from('contacts').select('id,name,email,store_id,stores(name)').or(orIlike(['name', 'email'], q)).limit(4),
    ]);
    if (my !== qsSeq || qsInput.value.trim() !== q) return;
    const rows = [
      ...(st.data || []).map((x) => `<a href="#/store/${x.id}"><b>${esc(x.name)}</b>${x.key_account ? ' ★' : ''} <span class="muted small">${esc([x.city, x.state].filter(Boolean).join(', '))}${x.archived_at ? ' · archived' : ''}</span></a>`),
      ...(ppl.data || []).filter((c) => c.store_id).map((c) => `<a href="#/store/${c.store_id}">${esc(c.name || c.email)} <span class="muted small">at ${esc(c.stores?.name || '')}</span></a>`),
      `<a href="#/search/${encodeURIComponent(q)}" class="qs-all">Search everything for “${esc(q)}” (notes too)</a>`,
    ];
    qsBox.innerHTML = rows.join(''); qsBox.hidden = false; qsSel = -1;
    qsItems().forEach((a) => a.addEventListener('mousedown', (e) => e.preventDefault()));
    qsItems().forEach((a) => a.addEventListener('click', () => { qsClose(); qsInput.blur(); }));
  }, 180);
});
qsInput.addEventListener('keydown', (e) => {
  if (qsBox.hidden) return;
  if (e.key === 'ArrowDown') { e.preventDefault(); qsHi(qsSel + 1); }
  else if (e.key === 'ArrowUp') { e.preventDefault(); qsHi(qsSel - 1); }
  else if (e.key === 'Escape') qsClose();
});
qsInput.addEventListener('blur', () => setTimeout(qsClose, 150));
qsForm.onsubmit = (e) => {
  e.preventDefault();
  const pick = qsItems()[qsSel];
  if (!qsBox.hidden && pick) { location.hash = pick.getAttribute('href'); qsClose(); qsInput.blur(); return; }
  qsClose();
  const q = qsInput.value.trim();
  if (q) location.hash = '#/search/' + encodeURIComponent(q);
};
sb.auth.onAuthStateChange((_ev, session) => {
  const was = me; me = session?.user || null;
  ['nav', 'quicksearch', 'signout', 'settingslink'].forEach((id) => (document.getElementById(id).hidden = !me));
  if (!!was !== !!me) setTimeout(route, 0); // never call supabase inside this callback (it deadlocks)
});

// ---------- Today ----------
async function viewToday() {
  const seq = routeSeq;
  document.body.classList.add('wide');
  const t = today();
  const [tasks, follow, recent, ordersRecent, taskMap] = await Promise.all([
    sb.from('tasks').select('*, stores(id,name,slug)').is('done_at', null).lte('due_date', t).order('due_date').limit(200),
    sb.from('stores').select('id,name,city,state,next_follow_up,status,channel,key_account,holdout,tags,extra').lte('next_follow_up', t).or('status.is.null,status.neq.skip').is('archived_at', null).order('next_follow_up').limit(200),
    sb.from('timeline').select('id,kind,occurred_at,author,subject,body,store_id,stores(name)').eq('internal', false).order('occurred_at', { ascending: false }).limit(15),
    sb.from('orders').select('*, stores(id,name)').order('ordered_at', { ascending: false }).limit(8),
    openTaskMap(),
  ]);
  [tasks, follow, recent, ordersRecent].forEach((r) => fail(r.error));
  // A store with a task due already shows under Tasks due, so don't list it twice
  const taskStores = new Set(tasks.data.map((x) => x.store_id)); follow.data = markTasks(follow.data.filter((x) => !taskStores.has(x.id)), taskMap);
  const noTask = follow.data.filter((x) => !x._task).length;
  const wk = addDays(t, 7);
  const weekCount = (await sb.from('stores').select('id', { count: 'exact', head: true }).gt('next_follow_up', t).lte('next_follow_up', wk).or('status.is.null,status.neq.skip').is('archived_at', null)).count || 0;
  const upcoming = await sb.from('tasks').select('*, stores(id,name)').is('done_at', null).gt('due_date', t).order('due_date').limit(10);
  if (seq !== routeSeq) return;
  $app.innerHTML = `
  <h1>Today <span class="muted small">${fmtDate(t)}</span></h1>
  <div class="grid3 today-grid">
    <div class="col-activity">
      <div class="panel"><h2 style="margin-top:0">Latest activity</h2>${recent.data.map((e) => `
        <div class="task"><span><a href="#/store/${e.store_id}">${esc(e.stores?.name || '')}</a> <span class="muted small">${KINDS[e.kind] || e.kind} · ${fmtDate(e.occurred_at)}</span>
        <div class="small">${esc(((e.subject && !/^Outreach Tracker/.test(e.subject) ? e.subject : e.body) || e.subject || '').slice(0, 140))}</div></span></div>`).join('')}</div>
    </div>
    <div class="col-today">
      <div class="panel today-panel"><h2 style="margin-top:0">Tasks due (${tasks.data.length})</h2>
        ${tasks.data.length ? tasks.data.map(taskRow).join('') : '<p class="muted">Nothing due. Nice.</p>'}
      </div>
      <div class="panel today-panel"><div class="row"><h2 style="margin:0">Follow-ups due (${follow.data.length})</h2>${noTask ? `<span class="notask-count">${noTask} need${noTask === 1 ? 's' : ''} a task</span>` : ''}<span class="spacer"></span><a href="#/followups">Next 7 days: ${weekCount} →</a></div>
        ${follow.data.length ? follow.data.map(followRow).join('') : '<p class="muted">No follow-ups due today.</p>'}
      </div>
    </div>
    <div class="col-side">
      <div class="panel"><h2 style="margin-top:0">Latest orders</h2>${ordersRecent.data.map((o) => `
        <div class="task"><span>${o.stores ? `<a href="#/store/${o.stores.id}">${esc(o.stores.name)}</a>` : esc(o.customer_name || '')}<div class="muted small">${esc(o.channel)} ${esc(o.order_no || '')} · ${fmtDate(o.ordered_at)}</div></span><span class="spacer"></span><b>${money(o.total)}</b></div>`).join('') || '<p class="muted">None yet.</p>'}</div>
      <details class="panel"><summary><h2 style="display:inline;margin:0">Coming up</h2></summary>${upcoming.data?.length ? upcoming.data.map(taskRow).join('') : '<p class="muted">No upcoming tasks.</p>'}</details>
    </div>
  </div>`;
  bindTaskRows(); bindFollowRows(viewToday);
}

function taskRow(t) {
  const store = t.stores ? `<a class="task-store" href="#/store/${t.stores.id}">${esc(t.stores.name)}</a>` : '';
  return `<div class="task" data-task="${t.id}" data-due="${esc(t.due_date || '')}" data-title="${esc(t.title)}" data-cat="${esc(t.category || '')}">
    <input type="checkbox" title="Mark done" ${t.done_at ? 'checked' : ''}>
    <span class="task-body">${store}
      <div class="task-title">${esc(t.title)}</div>
      <div class="small muted"><span class="${dueClass(t.due_date)}">${t.due_date ? 'Due ' + fmtDate(t.due_date) : 'No date'}</span>${t.category ? ' · ' + esc(t.category) : ''} · <button class="link small task-change" data-toggle title="Reschedule, edit or delete">Change</button></div>
      <div class="task-menu" hidden>
        <button class="ghost small" data-act="snooze">Move to tomorrow</button>
        <button class="ghost small" data-act="week">Move a week later</button>
        <button class="ghost small" data-act="edit">Edit or delete</button>
      </div></span>
  </div>`;
}
function bindTaskRows(onChange) {
  document.querySelectorAll('[data-task]').forEach((el) => {
    const id = el.dataset.task;
    el.querySelector('input[type=checkbox]').onchange = async (e) => {
      const done = e.target.checked;
      const { data, error } = await sb.from('tasks').update({ done_at: done ? new Date().toISOString() : null }).eq('id', id).select('*').single();
      fail(error);
      if (done && data.store_id) {
        await sb.from('timeline').upsert({ store_id: data.store_id, kind: 'task', author: 'Bryant', subject: 'Task done: ' + data.title, occurred_at: new Date().toISOString(), source: 'manual', source_id: 'taskdone:' + id }, { onConflict: 'source_id' })
          .then(({ error }) => error && console.warn(error));
      }
      if (!done) await sb.from('timeline').delete().eq('source_id', 'taskdone:' + id).then(({ error }) => error && console.warn(error));
      toast(done ? 'Done' : 'Reopened');
      onChange ? onChange() : el.style.opacity = done ? .45 : 1;
    };
    const tg = el.querySelector('[data-toggle]');
    if (tg) tg.onclick = () => { const m = el.querySelector('.task-menu'); m.hidden = !m.hidden; tg.textContent = m.hidden ? 'Change' : 'Close'; };
    el.querySelectorAll('[data-act]').forEach((b) => b.onclick = async () => {
      if (b.dataset.act === 'edit') return editTask(el, id, onChange);
      const cur = el.dataset.due; const base = cur && cur > today() ? cur : today(); // push from the task's own date (or today if it's overdue)
      const d = new Date(base + 'T12:00:00'); d.setDate(d.getDate() + (b.dataset.act === 'week' ? 7 : 1));
      fail((await sb.from('tasks').update({ due_date: d.toLocaleDateString('en-CA') }).eq('id', id)).error);
      toast('Moved to ' + fmtDate(d.toLocaleDateString('en-CA'))); onChange ? onChange() : route();
    });
  });
}

async function editTask(el, id, onChange) {
  el.innerHTML = `<form class="row" style="width:100%">
    <input name="title" value="${el.dataset.title}" required style="flex:1;min-width:140px">
    <input type="date" name="due" value="${el.dataset.due}">
    <select name="category">${[...CATEGORIES, ...(el.dataset.cat && !CATEGORIES.includes(el.dataset.cat) ? [el.dataset.cat] : [])].map((c) => `<option ${c === el.dataset.cat ? 'selected' : ''}>${c}</option>`).join('')}</select>
    <button>Save</button><button type="button" class="ghost" data-cancel>Cancel</button><button type="button" class="danger" data-del>Delete</button></form>`;
  const f = el.querySelector('form'); const redo = () => (onChange ? onChange() : route());
  f.onsubmit = async (e) => { e.preventDefault(); if (!f.title.value.trim()) return toast('A task needs a title');
    fail((await sb.from('tasks').update({ title: f.title.value.trim(), due_date: f.due.value || null, category: f.category.value }).eq('id', id)).error); toast('Saved'); redo(); };
  f.querySelector('[data-cancel]').onclick = redo;
  f.querySelector('[data-del]').onclick = async () => { if (confirm('Delete this task?')) { fail((await sb.from('tasks').delete().eq('id', id)).error); toast('Deleted'); redo(); } };
}

// The store's own follow-up date, drawn like a task row so the Next follow-up box is one list
function storeFuRow(s, t) {
  return `<div class="task${t.noTask ? ' no-task' : ''}" data-storefu="${s.id}">
    <input type="checkbox" title="Mark done">
    <span class="task-body"><div class="task-title">${esc(t.title)}</div>
      ${t.noTask ? '<div class="notask-msg">No task yet: pick Call, Email or Faire below and press Set follow-up.</div>' : ''}
      <div class="small muted"><span class="${dueClass(t.due_date)}">Due ${fmtDate(t.due_date)}</span> · <button class="link small task-change" data-toggle>Change</button></div>
      <div class="task-menu" hidden>
        <button class="ghost small" data-fuact="day">Move to tomorrow</button>
        <button class="ghost small" data-fuact="week">Move a week later</button>
        <button class="ghost small" data-fuact="clear">Remove</button>
      </div></span></div>`;
}
function addDays(d, n) { const x = new Date(d + 'T12:00:00'); x.setDate(x.getDate() + n); return x.toLocaleDateString('en-CA'); }
function followReason(s) { const ex = s.extra || {}; return ex.nextTask || ex.lastNote || ''; }
function followRow(s) {
  const why = followReason(s), nt = s._task, missing = s._task === null;
  return `<div class="task${missing ? ' no-task' : ''}" data-fu="${s.id}" data-due="${esc(s.next_follow_up || '')}"><span class="task-body">
    <a class="task-store" href="#/store/${s.id}">${esc(s.name)}</a>
    ${nt ? `<div class="task-title"><span class="type-badge">${esc(nt.category || 'Task')}</span> ${esc(nt.title)}${nt.due_date ? ` <span class="small ${dueClass(nt.due_date)}">· ${fmtDate(nt.due_date)}</span>` : ''}</div>` : ''}
    ${missing ? `<div class="notask-msg">No task yet. What's next?</div><div class="fu-types small-types">${FU_TYPES.map((t) => `<button type="button" class="ghost small" data-futype="${t}">${t}</button>`).join('')}</div>` : ''}
    ${why ? `<div class="small muted">${esc(why)}</div>` : ''}
    <div class="small muted"><span class="${dueClass(s.next_follow_up)}">${fmtDate(s.next_follow_up)}</span> · ${esc([s.city, s.state].filter(Boolean).join(', '))} · ${esc(s.channel || '')}${s.status ? ' · ' + esc(s.status) : ''} ${storeTags(s)}
      · <button class="link small" data-fuweek>Move a week later</button></div></span></div>`;
}
function bindFollowRows(redo) {
  // One tap gives a flagged store its task: due on its follow-up date (or today if that has passed)
  document.querySelectorAll('[data-fu] [data-futype]').forEach((b) => (b.onclick = async () => {
    const el = b.closest('[data-fu]'); const type = b.dataset.futype; const d = el.dataset.due > today() ? el.dataset.due : today();
    fail((await sb.from('tasks').insert({ store_id: el.dataset.fu, title: FU_TITLE[type], category: type, due_date: d, source: 'manual' })).error);
    fail((await sb.from('stores').update({ next_follow_up: d }).eq('id', el.dataset.fu)).error);
    toast(`${type} task added`); redo();
  }));
  document.querySelectorAll('[data-fu] [data-fuweek]').forEach((b) => (b.onclick = async () => {
    const el = b.closest('[data-fu]'); const base = el.dataset.due > today() ? el.dataset.due : today(); const d = addDays(base, 7);
    fail((await sb.from('stores').update({ next_follow_up: d }).eq('id', el.dataset.fu)).error); toast('Moved to ' + fmtDate(d)); redo();
  }));
}

// ---------- Follow-ups ----------
async function viewFollowups() {
  const seq = routeSeq;
  const p = params(); const range = p.get('range') || 'week'; const t = today();
  const ranges = { overdue: ['Overdue', null, addDays(t, -1)], today: ['Today', t, t], week: ['Next 7 days', t, addDays(t, 7)], month: ['Next 30 days', t, addDays(t, 30)], all: ['All upcoming', t, null] };
  const [, from, to] = ranges[range] || ranges.week;
  let q = sb.from('stores').select('id,name,city,state,next_follow_up,status,channel,key_account,holdout,tags,extra', { count: 'exact' })
    .not('next_follow_up', 'is', null).or('status.is.null,status.neq.skip').is('archived_at', null).order('next_follow_up').order('name').limit(500);
  if (from) q = q.gte('next_follow_up', from);
  if (to) q = q.lte('next_follow_up', to);
  if (p.get('key')) q = q.eq('key_account', true);
  if (p.get('channel')) q = q.eq('channel', p.get('channel'));
  const [{ data: all, count, error }, taskMap] = await Promise.all([q, openTaskMap()]); fail(error);
  if (seq !== routeSeq) return;
  markTasks(all, taskMap); all.sort((a, b) => (a.next_follow_up < b.next_follow_up ? -1 : a.next_follow_up > b.next_follow_up ? 1 : 0) || ((a._task ? 1 : 0) - (b._task ? 1 : 0)));
  const noTask = all.filter((x) => !x._task).length;
  const data = p.get('notask') ? all.filter((x) => !x._task) : all;
  const link = (k, v, label) => { const n = params(); (n.get(k) === v || (k === 'range' && !n.get('range') && v === 'week')) ? (k !== 'range' && n.delete(k)) : n.set(k, v); const on = k === 'range' ? range === v : p.get(k) === v; return `<a class="chip ${on ? 'on' : ''}" href="#/followups?${n}">${label}</a>`; };
  const groups = {}; data.forEach((s) => (groups[s.next_follow_up] ||= []).push(s));
  $app.innerHTML = `<h1>Follow-ups</h1>
    <div class="panel"><div class="chips">${Object.entries(ranges).map(([k, v]) => link('range', k, v[0])).join(' ')}</div>
    <div class="chips" style="margin-top:6px">${link('key', '1', '★ Key accounts')} ${link('channel', 'faire', 'Faire')} ${link('channel', 'direct', 'Direct')} ${link('channel', 'both', 'Faire + direct')} ${link('channel', 'prospect', 'Prospects')} ${link('notask', '1', `<span class="danger-ink">Needs a task (${noTask})</span>`)}</div></div>
    <p class="muted small">${count} store${count === 1 ? '' : 's'}${count > 500 ? ' (showing the first 500)' : ''}. Red ones have a date but nothing saying call, email or Faire: tap one to add it.</p>
    ${Object.entries(groups).map(([d, L]) => `<div class="panel"><h2 style="margin-top:0">${d === t ? 'Today' : fmtDate(d)} <span class="muted small">(${L.length})</span></h2>${L.map(followRow).join('')}</div>`).join('') || '<p class="muted">Nothing in this range.</p>'}`;
  bindFollowRows(viewFollowups);
}

// ---------- Stores list ----------
let tagCache = null;
async function allTags() {
  if (tagCache) return tagCache;
  const counts = {};
  for (let from = 0; ; from += 1000) {
    const { data, error } = await sb.from('stores').select('tags').range(from, from + 999); fail(error);
    data.forEach((r) => (r.tags || []).forEach((t) => (counts[t] = (counts[t] || 0) + 1)));
    if (data.length < 1000) break;
  }
  return (tagCache = Object.entries(counts).sort((a, b) => b[1] - a[1]));
}

async function viewStores() {
  const seq = routeSeq;
  const p = params();
  const tags = await allTags();
  const sel = (name, opts, label) => `<select data-f="${name}"><option value="">${label}</option>${opts.map((o) => `<option ${p.get(name) === o ? 'selected' : ''}>${esc(o)}</option>`).join('')}</select>`;
  const chip = (key, val, label) => `<button class="chip ${p.get(key) === val ? 'on' : ''}" data-chip="${key}" data-val="${val}">${label}</button>`;
  if (seq !== routeSeq) return;
  $app.innerHTML = `
  <div class="row"><h1>Stores</h1><span class="spacer"></span><a href="#/stores/new"><button>+ New store</button></a></div>
  <div class="panel">
    <div class="row">
      <input type="search" data-f="q" placeholder="Name, city, contact email…" value="${esc(p.get('q') || '')}" style="flex:1;min-width:200px">
      ${sel('channel', CHANNELS, 'Any channel')}
      ${sel('account', ACCOUNT, 'Any account status')}
      ${sel('status', STATUSES, 'Any outreach status')}
      ${sel('tag', tags.map((t) => t[0]), 'Any tag')}
      <input data-f="state" placeholder="State" value="${esc(p.get('state') || '')}" style="width:70px">
    </div>
    <div class="chips">
      ${chip('ordered', '1', 'Has ordered')} ${chip('key', '1', '★ Key accounts')} ${chip('channel', 'faire', 'Faire')} ${chip('channel', 'direct', 'Direct')} ${chip('channel', 'both', 'Faire + direct')}
      ${chip('holdout', '1', 'Holdouts')} ${chip('due', '1', 'Follow-up due')} ${chip('account', 'Active', 'Active')} ${chip('account', 'Overdue', 'Overdue')}
      ${chip('account', 'Lapsed', 'Lapsed')} ${chip('account', 'Dormant', 'Dormant')} ${chip('status', 'replied', 'Replied')} ${chip('archived', '1', 'Archived')}
      ${p.toString() ? '<button class="chip" id="clearf">✕ Clear</button>' : ''}
    </div>
  </div>
  <div id="list"><p class="muted">Loading…</p></div>`;
  const setParam = (k, v) => { const q = params(); v ? q.set(k, v) : q.delete(k); q.delete('page'); location.hash = '#/stores' + (q.toString() ? '?' + q : ''); };
  $app.querySelectorAll('select[data-f]').forEach((s) => (s.onchange = () => setParam(s.dataset.f, s.value)));
  $app.querySelectorAll('input[data-f]').forEach((s) => (s.onkeydown = (e) => e.key === 'Enter' && setParam(s.dataset.f, s.value.trim())));
  $app.querySelectorAll('[data-chip]').forEach((c) => (c.onclick = () => setParam(c.dataset.chip, p.get(c.dataset.chip) === c.dataset.val ? '' : c.dataset.val)));
  const clr = document.getElementById('clearf'); if (clr) clr.onclick = () => (location.hash = '#/stores');

  const sort = p.get('sort') || 'name', dir = p.get('dir') === 'desc', page = +(p.get('page') || 0), per = 100;
  let q = sb.from('store_list').select('id,name,city,state,channel,account_status,status,key_account,holdout,tags,next_follow_up,last_contact,last_order,faire_spend,shopify_spend,next_task_due,archived_at', { count: 'exact' });
  if (p.get('q')) q = wordSearch(q, ['name', 'city', 'email', 'background'], p.get('q'));
  if (p.get('channel')) q = q.eq('channel', p.get('channel'));
  if (p.get('account')) q = q.eq('account_status', p.get('account'));
  if (p.get('status')) q = q.eq('status', p.get('status'));
  if (p.get('tag')) q = q.contains('tags', [p.get('tag')]);
  if (p.get('state')) q = q.ilike('state', p.get('state').trim());
  if (p.get('key')) q = q.eq('key_account', true);
  if (p.get('holdout')) q = q.eq('holdout', true);
  if (p.get('due')) q = q.lte('next_follow_up', today());
  if (p.get('ordered')) q = q.gt('order_total', 0); // paid orders only; $0 sample orders don't count
  q = p.get('archived') ? q.not('archived_at', 'is', null) : q.is('archived_at', null);
  q = q.order(sort, { ascending: !dir, nullsFirst: false }).range(page * per, page * per + per - 1);
  const { data, count, error } = await q; fail(error);
  if (seq !== routeSeq) return;
  const th = (col, label) => `<th data-sort="${col}">${label}${sort === col ? (dir ? ' ↓' : ' ↑') : ''}</th>`;
  document.getElementById('list').innerHTML = `
    <p class="muted small">${count} stores</p>
    <div class="tablewrap"><table>
      <thead><tr>${th('name', 'Store')}${th('state', 'Where')}${th('account_status', 'Account')}${th('status', 'Outreach')}${th('last_contact', 'Last contact')}${th('next_follow_up', 'Follow up')}${th('last_order', 'Last order')}</tr></thead>
      <tbody>${data.map((s) => `<tr>
        <td><a href="#/store/${s.id}">${esc(s.name)}</a><div>${storeTags(s)}</div></td>
        <td>${esc([s.city, s.state].filter(Boolean).join(', '))}<div class="muted small">${esc(s.channel || '')}</div></td>
        <td>${esc(s.account_status || '')}</td><td>${esc(s.status || '')}</td>
        <td>${fmtDate(s.last_contact)}</td><td class="${dueClass(s.next_follow_up)}">${fmtDate(s.next_follow_up)}</td><td>${fmtDate(s.last_order)}</td></tr>`).join('')}
      </tbody></table></div>
    <div class="pager">${page > 0 ? '<button class="ghost" id="prev">← Prev</button>' : ''}<span class="muted small">Page ${page + 1} of ${Math.max(1, Math.ceil(count / per))}</span>${(page + 1) * per < count ? '<button class="ghost" id="next">Next →</button>' : ''}</div>`;
  document.querySelectorAll('th[data-sort]').forEach((h) => (h.onclick = () => { const q2 = params(); const c = h.dataset.sort; q2.set('dir', q2.get('sort') === c && q2.get('dir') !== 'desc' ? 'desc' : 'asc'); q2.set('sort', c); location.hash = '#/stores?' + q2; }));
  const go = (n) => { const q2 = params(); q2.set('page', n); location.hash = '#/stores?' + q2; };
  document.getElementById('prev')?.addEventListener('click', () => go(page - 1));
  document.getElementById('next')?.addEventListener('click', () => go(page + 1));
}

// ---------- Store form (new + edit) ----------
function storeForm(s = {}) {
  const opt = (arr, v) => '<option value=""></option>' + arr.map((o) => `<option ${o === v ? 'selected' : ''}>${o}</option>`).join('');
  return `
  <div class="formgrid">
    <label>Name<input name="name" required value="${esc(s.name)}"></label>
    <label>City<input name="city" value="${esc(s.city)}"></label>
    <label>State<input name="state" value="${esc(s.state)}"></label>
    <label>Email<input name="email" value="${esc(s.email)}"></label>
    <label>Phone<input name="phone" value="${esc(s.phone)}"></label>
    <label>Website<input name="website" value="${esc(s.website)}"></label>
    <label>Address<input name="address" value="${esc(s.address)}"></label>
    <label>Channel<select name="channel">${opt(CHANNELS, s.channel)}</select></label>
    <label>Account status<select name="account_status">${opt(ACCOUNT, s.account_status)}</select></label>
    <label>Outreach status<select name="status">${opt(STATUSES, s.status)}</select></label>
    ${s.id ? '' : `<label>Next follow-up<input type="date" name="next_follow_up" value="${esc(s.next_follow_up || '')}"></label>`}
    <label>Paused until<input type="date" name="pause_until" value="${esc(s.pause_until || '')}"></label>
    <label>Tags (comma separated)<input name="tags" value="${esc((s.tags || []).join(', '))}"></label>
    <label style="flex-direction:row;align-items:center;gap:6px"><input type="checkbox" name="key_account" ${s.key_account ? 'checked' : ''}> Key account</label>
    <label style="flex-direction:row;align-items:center;gap:6px"><input type="checkbox" name="holdout" ${s.holdout ? 'checked' : ''}> Holdout</label>
  </div>
  <label class="small muted" style="display:block;margin-top:8px">Background<textarea name="background">${esc(s.background)}</textarea></label>`;
}
function readStoreForm(f) {
  const v = (n) => f[n].value.trim() || null;
  if (!f.name.value.trim()) { toast('The store needs a name'); f.name.focus(); return null; }
  const st = v('state');
  const tags = []; f.tags.value.split(',').map((t) => t.trim()).filter(Boolean).forEach((t) => { if (!tags.some((x) => x.toLowerCase() === t.toLowerCase())) tags.push(matchTag(t)); });
  return {
    name: f.name.value.trim(), city: v('city'), state: st && st.length <= 3 ? st.toUpperCase() : st, email: v('email'), phone: v('phone'), website: v('website'), address: v('address'),
    channel: v('channel'), account_status: v('account_status'), status: v('status'), ...(f.next_follow_up ? { next_follow_up: v('next_follow_up') } : {}), pause_until: v('pause_until'),
    tags, key_account: f.key_account.checked, holdout: f.holdout.checked, background: v('background'),
  };
}
// reuse the existing spelling of a tag ("faire" -> "Faire") so the same tag isn't kept twice
const matchTag = (t) => (tagCache || []).map((x) => x[0]).find((x) => x.toLowerCase() === t.toLowerCase()) || t;
const slugify = (s) => s.toLowerCase().replace(/&/g, 'and').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
function viewNewStore() {
  const seq = routeSeq;
  if (seq !== routeSeq) return;
  $app.innerHTML = `<h1>New store</h1><form class="panel" id="sf">${storeForm({ channel: 'prospect', status: 'not-contacted' })}<div class="row" style="margin-top:10px"><button>Save store</button><a href="#/stores">Cancel</a></div></form>`;
  document.getElementById('sf').onsubmit = async (e) => {
    e.preventDefault();
    const rec = readStoreForm(e.target); if (!rec) return; rec.slug = slugify(rec.name) + '-' + Date.now().toString(36).slice(-4);
    const { data, error } = await sb.from('stores').insert(rec).select('id').single(); fail(error);
    tagCache = null; location.hash = '#/store/' + data.id;
  };
}

// ---------- Store page ----------
async function viewStore(id) {
  const seq = routeSeq;
  const [st, contacts, tl, tasks, orders] = await Promise.all([
    sb.from('stores').select('*').eq('id', id).single(),
    sb.from('contacts').select('*').eq('store_id', id).order('name'),
    sb.from('timeline').select('*').eq('store_id', id).order('occurred_at', { ascending: false }).limit(500),
    sb.from('tasks').select('*').eq('store_id', id).order('due_date', { nullsFirst: false }),
    sb.from('orders').select('*').eq('store_id', id).order('ordered_at', { ascending: false }),
  ]);
  if (seq !== routeSeq) return;
  if (st.error) { $app.innerHTML = '<p>Store not found.</p>'; return; }
  const s = st.data;
  const relQ = [`id.eq.${s.parent_id || s.id}`, `parent_id.eq.${s.parent_id || s.id}`].join(',');
  const rel = ((await sb.from('stores').select('id,name,city,state,parent_id').or(relQ).neq('id', s.id).order('name')).data) || [];
  if (seq !== routeSeq) return;
  const parent = s.parent_id ? rel.find((r) => r.id === s.parent_id) : null;
  const kids = rel.filter((r) => r.parent_id === s.id);
  const sibs = s.parent_id ? rel.filter((r) => r.parent_id === s.parent_id) : [];
  const rl = (r) => `<a href="#/store/${r.id}">${esc(r.name)}</a>${r.city ? ` <span class="muted small">${esc(r.city)}</span>` : ''}`;
  const openTasks = tasks.data.filter((t) => !t.done_at);
  // One list of what's next: open tasks plus the store's own follow-up date (hidden when a task already sits on that day)
  const storeFu = s.next_follow_up && !openTasks.some((t) => t.due_date === s.next_follow_up) ? { storeFu: true, noTask: !openTasks.length, title: followReason(s) || 'Follow up', due_date: s.next_follow_up } : null;
  const upcoming = [...openTasks, ...(storeFu ? [storeFu] : [])].sort((a, b) => (a.due_date || '9999') < (b.due_date || '9999') ? -1 : 1);
  const spend = orders.data.reduce((a, o) => a + Number(o.total || 0), 0);
  const ex = s.extra || {};
  if (seq !== routeSeq) return;
  $app.innerHTML = `
  <div class="row"><h1 style="margin-bottom:2px">${esc(s.name)}</h1><span class="spacer"></span><button class="ghost" id="editbtn">Edit</button></div>
  <div style="margin-bottom:12px">${storeTags(s)} <span class="muted small">${esc([s.city, s.state].filter(Boolean).join(', '))}</span></div>
  ${parent || kids.length ? `<div class="panel related-banner">${parent ? `Location of <b>${rl(parent)}</b>${sibs.length ? `. Other locations: ${sibs.map(rl).join(', ')}` : ''}` : `Parent account. Locations: ${kids.map(rl).join(', ')}`}</div>` : ''}
  <div class="grid2">
    <div>
      <div class="panel story" id="story"></div>
      <form class="panel" id="addnote">
        <div class="row" style="margin-bottom:6px">
          <select name="kind">${['note', 'email', 'call', 'faire', 'mail'].map((k) => `<option value="${k}">${KINDS[k]}</option>`).join('')}</select>
          <select name="contact_id"><option value="">About the store</option>${contacts.data.map((c) => `<option value="${c.id}">${esc(c.name)}</option>`).join('')}</select>
          <input type="datetime-local" name="when" title="When it happened (leave blank for now)">
        </div>
        <textarea name="body" placeholder="Add a note, paste an email, log a call…" required></textarea>
        <div class="row" style="margin-top:6px">
          <label class="small muted"><input type="checkbox" name="contacted" checked> Counts as contact</label>
          <span class="spacer"></span><button>Add to timeline</button></div>
      </form>
      <div class="row tl-head"><div class="tabs" role="tablist">
          <button type="button" class="tab" data-tab="mine">Your story <span class="muted small" id="cnt-mine"></span></button>
          <button type="button" class="tab" data-tab="claude">Claude's notes <span class="muted small" id="cnt-claude"></span></button></div>
        <span class="spacer"></span>
        <select id="tlfilter"><option value="">Everything</option>${Object.entries(KINDS).map(([k, v]) => `<option value="${k}">${v}</option>`).join('')}</select></div>
      <p class="muted small tl-hint" id="tlhint"></p>
      <div class="timeline" id="tl"></div>
    </div>
    <div>
      <div class="panel" id="infopanel">
        <dl class="kv">
          ${s.email ? `<dt>Email</dt><dd><a href="mailto:${esc(s.email)}">${esc(s.email)}</a></dd>` : ''}
          ${s.phone ? `<dt>Phone</dt><dd><a href="tel:${esc(s.phone)}">${esc(s.phone)}</a></dd>` : ''}
          ${s.website ? `<dt>Website</dt><dd><a href="${esc(/^https?:/.test(s.website) ? s.website : 'https://' + s.website)}" target="_blank" rel="noopener">${esc(s.website)}</a></dd>` : ''}
          ${s.address ? `<dt>Address</dt><dd>${esc(s.address)}</dd>` : ''}
          <dt>Channel</dt><dd>${esc(s.channel || '')}</dd>
          <dt>Account</dt><dd>${esc(s.account_status || '')}</dd>
          <dt>Outreach</dt><dd>${esc(s.status || '')}</dd>
          ${s.pause_until ? `<dt>Paused until</dt><dd>${fmtDate(s.pause_until)}</dd>` : ''}
          <dt>Last contact</dt><dd>${fmtDate(s.last_contact) || '—'}</dd>
          <dt>Last order</dt><dd>${fmtDate(s.last_order) || '—'}</dd>
          <dt>Spend</dt><dd>Faire ${money(s.faire_spend)} · Direct ${money(s.shopify_spend)}${orders.data.length ? ` <span class="muted small">(${orders.data.length} orders here, ${money(spend)})</span>` : ''}</dd>
        </dl>
        ${s.background ? (s.background.length > 280 ? `<details class="small" style="margin-top:8px"><summary>${esc(s.background.slice(0, 200))}… <span class="muted">(more)</span></summary><p style="white-space:pre-wrap">${esc(s.background)}</p></details>` : `<p class="small" style="white-space:pre-wrap;margin-bottom:0">${esc(s.background)}</p>`) : ''}
        ${Object.keys(ex).length ? `<details class="small" style="margin-top:8px"><summary class="muted">More tracker fields</summary><dl class="kv" style="margin-top:6px">${Object.entries(ex).filter(([, v]) => v !== '' && v != null).map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(typeof v === 'object' ? JSON.stringify(v) : v)}</dd>`).join('')}</dl></details>` : ''}
      </div>
      <div class="panel" id="nextpanel"><div class="row"><h2 style="margin:0">Next follow-up</h2><span class="spacer"></span><button class="link small" id="showdone">${tasks.data.length - openTasks.length} done</button></div>
        ${upcoming.length ? '' : '<p class="fu-empty">Nothing scheduled yet. Set the next follow-up below.</p>'}
        <div id="tasklist">${upcoming.map((t, i) => `<div class="${i === 0 ? 'fu-first' : ''}">${t.storeFu ? storeFuRow(s, t) : taskRow(t)}</div>`).join('')}</div>
        <div id="donelist" hidden>${tasks.data.filter((t) => t.done_at).map((t) => taskRow(t)).join('')}</div>
        <form id="addtask" class="fu-add">
          <div class="small muted">What's next?</div>
          ${typePicker('type')}
          <input name="title" placeholder="Details (optional)">
          <div class="row"><input type="date" name="due" required value="${addDays(today(), 7)}"><button>Set follow-up</button></div>
          <div class="small muted fu-quick">${[['Tomorrow', 1], ['1 week', 7], ['2 weeks', 14], ['1 month', 30]].map(([l, n]) => `<button type="button" class="link small" data-qd="${n}">${l}</button>`).join(' · ')}</div>
        </form>
      </div>
      <div class="panel"><div class="row"><h2 style="margin:0">Related stores</h2><span class="spacer"></span><button class="link" id="linkrel">+ Link</button></div>
        ${parent ? `<div class="task"><span>Part of ${rl(parent)}</span><span class="spacer"></span><button class="link small" data-unlink="${s.id}">Unlink</button></div>` : ''}
        ${kids.map((k) => `<div class="task"><span>Location: ${rl(k)}</span><span class="spacer"></span><button class="link small" data-unlink="${k.id}">Unlink</button></div>`).join('')}
        ${sibs.map((k) => `<div class="task"><span class="muted small">Same account:</span> <span>${rl(k)}</span></div>`).join('')}
        ${!parent && !kids.length ? '<p class="muted small">Not linked to other stores. Use Link for chains or one owner with several locations.</p>' : ''}
        <div id="relbox" hidden><input type="search" id="relq" placeholder="Search for the related store…" style="width:100%;margin-top:6px"><div id="relres"></div></div>
      </div>
      <div class="panel"><div class="row"><h2 style="margin:0">People</h2><span class="spacer"></span><button class="link" id="addperson">+ Add</button></div>
        <div id="people">${contacts.data.map((c) => `<div class="task" data-person="${c.id}"><span><b>${esc(c.name)}</b>${c.title ? ` <span class="muted small">${esc(c.title)}</span>` : ''}
          <div class="small">${c.email ? `<a href="mailto:${esc(c.email)}">${esc(c.email)}</a> ` : ''}${c.phone ? esc(c.phone) : ''}</div>${c.background ? `<div class="small muted">${esc(c.background)}</div>` : ''}</span>
          <span class="spacer"></span><button class="link small" data-editperson="${c.id}">Edit</button></div>`).join('') || '<p class="muted small">No people yet.</p>'}</div>
      </div>
      <div class="panel row"><button class="ghost" id="archstore">${s.archived_at ? 'Bring back from archive' : 'Archive this store'}</button><span class="spacer"></span><button class="link" id="delstore" style="color:var(--danger)">Delete this store…</button></div>
    </div>
  </div>`;

  // timeline render
  // Two tabs: "Your story" (what actually happened) and "Claude's notes" (Claude's working notes and reminders)
  const isSample = (e) => e.kind === 'order' && /^\$0(\.00)?$/.test((e.body || '').trim());
  const mine = tl.data.filter((e) => !e.internal), notes = tl.data.filter((e) => e.internal);
  const renderStory = () => {
    const samples = mine.filter(isSample), paid = orders.data.filter((o) => Number(o.total) > 0);
    const lastCall = mine.find((e) => e.kind === 'call');
    const facts = [
      samples.length ? `Samples sent ${samples.length === 1 ? fmtDate(samples[0].occurred_at) : `${samples.length}× (last ${fmtDate(samples[0].occurred_at)})`}` : '',
      paid.length ? `${paid.length} order${paid.length > 1 ? 's' : ''}, last ${fmtDate(paid[0].ordered_at)}` : 'No paid orders yet',
      lastCall ? `Last call ${fmtDate(lastCall.occurred_at)}` : '',
      s.last_contact ? `Last contact ${fmtDate(s.last_contact)}` : '',
    ].filter(Boolean);
    const n0 = upcoming[0];
    const next = n0 ? `Next: ${n0.title}${n0.due_date ? ' · ' + fmtDate(n0.due_date) : ''}` : 'No next follow-up set';
    document.getElementById('story').innerHTML = `
      <div class="row"><h2 style="margin:0">The story so far</h2><span class="spacer"></span><button type="button" class="link small" id="editstory">${s.summary ? 'Edit' : 'Write it'}</button></div>
      ${s.summary ? `<div class="story-text">${esc(s.summary)}</div>` : '<p class="muted small" style="margin:4px 0">No story yet. Claude writes a few plain lines here the next time it works this store, or click Write it.</p>'}
      <div class="small muted story-facts">${facts.map(esc).join(' · ')}</div>
      <div class="small story-next">${esc(next)}</div>`;
    document.getElementById('editstory').onclick = () => {
      const box = document.getElementById('story');
      box.innerHTML = `<form class="stack"><textarea name="summary" style="min-height:90px" placeholder="A few plain lines: what happened and what's next">${esc(s.summary)}</textarea>
        <div class="row"><button>Save</button><button type="button" class="ghost" data-cancel>Cancel</button></div></form>`;
      const f = box.querySelector('form');
      box.querySelector('[data-cancel]').onclick = renderStory;
      f.onsubmit = async (ev) => { ev.preventDefault(); fail((await sb.from('stores').update({ summary: f.summary.value.trim() || null }).eq('id', id)).error); toast('Saved'); viewStore(id); };
    };
  };
  renderStory();
  let tab = sessionStorage.getItem('tltab') || 'mine';
  const renderTl = () => {
    const f = document.getElementById('tlfilter').value;
    const rows = (tab === 'mine' ? mine : notes).filter((e) => !f || e.kind === f);
    document.querySelectorAll('.tabs .tab').forEach((b) => b.classList.toggle('on', b.dataset.tab === tab));
    document.getElementById('cnt-mine').textContent = mine.length; document.getElementById('cnt-claude').textContent = notes.length;
    document.getElementById('tlhint').textContent = tab === 'mine' ? '' : 'Claude\'s working notes: drafts, corrections, reminders, re-dated follow-ups. Not part of the store\'s story.';
    document.getElementById('tl').innerHTML = rows.map((e) => `
      <div class="entry k-${esc(e.kind)}${e.internal ? ' internal' : ''}${isSample(e) ? ' sample' : ''}" data-entry="${e.id}">
        <div class="meta"><b>${isSample(e) ? 'Samples sent' : KINDS[e.kind] || esc(e.kind)}</b><span>${fmtDateTime(e.occurred_at)}</span>${e.author ? `<span>· ${esc(e.author)}</span>` : ''}
          ${e.contact_id ? `<span>· ${esc(contacts.data.find((c) => c.id === e.contact_id)?.name || '')}</span>` : ''}
          <span class="spacer"></span>${e.source !== 'manual' ? `<span>${esc(e.source)}</span>` : ''}
          <button class="link small move" data-move="${e.id}" title="${e.internal ? 'Show this in your story' : 'Move this to Claude\'s notes'}">${e.internal ? 'Move to my story' : 'Move to Claude\'s notes'}</button>
          <button class="link small" data-edit="${e.id}">Edit</button></div>
        ${e.subject ? `<div class="subject">${esc(isSample(e) ? e.subject.replace(/ order /, ' sample order ') : e.subject)}</div>` : ''}
        ${e.body && !isSample(e) ? `<div class="body${tab === 'mine' && e.body.length > 220 ? ' clamp' : ''}">${esc(e.body)}</div>` : ''}
      </div>`).join('') || `<p class="muted">${tab === 'mine' ? 'Nothing here yet.' : 'No notes from Claude.'}</p>`;
    document.querySelectorAll('[data-edit]').forEach((b) => (b.onclick = () => editEntry(tl.data.find((x) => x.id === b.dataset.edit))));
    document.querySelectorAll('#tl .body.clamp').forEach((b) => (b.onclick = () => b.classList.remove('clamp')));
    document.querySelectorAll('[data-move]').forEach((b) => (b.onclick = async () => {
      const e = tl.data.find((x) => x.id === b.dataset.move);
      fail((await sb.from('timeline').update({ internal: !e.internal }).eq('id', e.id)).error);
      toast(e.internal ? 'Moved to your story' : 'Moved to Claude\'s notes'); viewStore(id);
    }));
  };
  document.querySelectorAll('.tabs .tab').forEach((b) => (b.onclick = () => { tab = b.dataset.tab; sessionStorage.setItem('tltab', tab); renderTl(); }));
  document.getElementById('tlfilter').onchange = renderTl;
  renderTl();

  const editEntry = (e) => {
    const box = document.querySelector(`[data-entry="${e.id}"]`);
    const local = new Date(new Date(e.occurred_at).getTime() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 16);
    box.innerHTML = `<form class="stack">
      <div class="row"><select name="kind">${Object.entries(KINDS).map(([k, v]) => `<option value="${k}" ${k === e.kind ? 'selected' : ''}>${v}</option>`).join('')}</select>
      <input type="datetime-local" name="when" value="${local}"></div>
      ${e.subject ? `<input name="subject" value="${esc(e.subject)}" placeholder="Subject">` : '<input type="hidden" name="subject" value="">'}
      <textarea name="body" style="min-height:140px">${esc(e.body)}</textarea>
      <label class="small muted"><input type="checkbox" name="internal" ${e.internal ? 'checked' : ''}> Claude's note (keep it out of my story)</label>
      <div class="row"><button>Save</button><button type="button" class="ghost" data-cancel>Cancel</button><span class="spacer"></span><button type="button" class="danger" data-del>Delete</button></div></form>`;
    const f = box.querySelector('form');
    f.onsubmit = async (ev) => {
      ev.preventDefault();
      if (!f.when.value || isNaN(new Date(f.when.value))) return toast('Pick a date and time');
      if (!f.body.value.trim() && !f.subject.value.trim()) return toast('The note is empty. Use Delete to remove it.');
      fail((await sb.from('timeline').update({ kind: f.kind.value, subject: f.subject.value || null, body: f.body.value, internal: f.internal.checked, occurred_at: new Date(f.when.value).toISOString() }).eq('id', e.id)).error);
      toast('Saved'); viewStore(id);
    };
    box.querySelector('[data-cancel]').onclick = renderTl;
    box.querySelector('[data-del]').onclick = async () => { if (confirm('Delete this entry?')) { fail((await sb.from('timeline').delete().eq('id', e.id)).error); viewStore(id); } };
  };

  document.getElementById('addnote').onsubmit = async (ev) => {
    ev.preventDefault(); const f = ev.target;
    if (!f.body.value.trim()) return toast('Type the note first');
    const when = f.when.value ? new Date(f.when.value).toISOString() : new Date().toISOString();
    fail((await sb.from('timeline').insert({ store_id: id, contact_id: f.contact_id.value || null, kind: f.kind.value, body: f.body.value, occurred_at: when, author: 'Bryant', source: 'manual' })).error);
    const upd = {};
    const day = localDate(when);
    if (f.contacted.checked && (!s.last_contact || day > s.last_contact)) upd.last_contact = day;
    if (f.contacted.checked && (!s.status || s.status === 'not-contacted')) upd.status = 'contacted';
    if (s.archived_at && f.contacted.checked) upd.archived_at = null;
    if (Object.keys(upd).length) fail((await sb.from('stores').update(upd).eq('id', id)).error);
    delete noteDrafts[id];
    const ahead = upcoming.some((t) => t.due_date && t.due_date >= today());
    toast(ahead ? 'Added' : 'Added. Now set the next follow-up.');
    await viewStore(id);
    if (!ahead) { const p = document.getElementById('nextpanel'); p?.classList.add('fu-nudge'); p?.scrollIntoView({ behavior: 'smooth', block: 'center' }); document.querySelector('#addtask [name=title]')?.focus({ preventScroll: true }); }
  };
  const nb = document.querySelector('#addnote textarea[name=body]');
  if (noteDrafts[id]) nb.value = noteDrafts[id];
  nb.oninput = () => (noteDrafts[id] = nb.value);
  // One way to set the next follow-up: a date, plus what to do if you want. With words it becomes a task; without, it's the store's follow-up date.
  document.getElementById('addtask').onsubmit = async (ev) => {
    ev.preventDefault(); const f = ev.target; const title = f.title.value.trim(), d = f.due.value;
    if (!d) return toast('Pick a date');
    const type = f.type.value; if (!type) return toast('Pick Call, Email, Faire or Other');
    // Always a task that says what to do, and the store's follow-up date moves to it
    fail((await sb.from('tasks').insert({ store_id: id, title: title || FU_TITLE[type], due_date: d, category: type, source: 'manual' })).error);
    fail((await sb.from('stores').update({ next_follow_up: d, ...(s.archived_at ? { archived_at: null } : {}) }).eq('id', id)).error);
    toast(`${type} set for ` + fmtDate(d)); viewStore(id);
  };
  document.querySelectorAll('[data-qd]').forEach((b) => (b.onclick = () => { document.querySelector('#addtask [name=due]').value = addDays(today(), +b.dataset.qd); }));
  document.getElementById('showdone').onclick = () => { const d = document.getElementById('donelist'); d.hidden = !d.hidden; };
  bindTaskRows(() => viewStore(id));
  const setFu = async (d, msg) => { fail((await sb.from('stores').update({ next_follow_up: d }).eq('id', id)).error); toast(msg || (d ? 'Moved to ' + fmtDate(d) : 'Removed')); viewStore(id); };
  const sfr = document.querySelector('[data-storefu]');
  if (sfr) {
    const tg = sfr.querySelector('[data-toggle]'); tg.onclick = () => { const m = sfr.querySelector('.task-menu'); m.hidden = !m.hidden; tg.textContent = m.hidden ? 'Change' : 'Close'; };
    const base = () => (s.next_follow_up > today() ? s.next_follow_up : today());
    sfr.querySelectorAll('[data-fuact]').forEach((b) => (b.onclick = () => setFu(b.dataset.fuact === 'clear' ? null : addDays(base(), b.dataset.fuact === 'week' ? 7 : 1))));
    sfr.querySelector('input[type=checkbox]').onchange = async () => {
      await sb.from('timeline').insert({ store_id: id, kind: 'task', author: 'Bryant', subject: 'Follow-up done', occurred_at: new Date().toISOString(), source: 'manual' }).then(({ error }) => error && console.warn(error));
      setFu(null, 'Done');
    };
  }

  document.getElementById('editbtn').onclick = () => {
    const p = document.getElementById('infopanel');
    p.innerHTML = `<form id="ef">${storeForm(s)}<div class="row" style="margin-top:10px"><button>Save</button><button type="button" class="ghost" id="canceledit">Cancel</button></div></form>`;
    p.scrollIntoView({ behavior: 'smooth' });
    document.getElementById('canceledit').onclick = () => viewStore(id);
    document.getElementById('ef').onsubmit = async (ev) => {
      ev.preventDefault(); const rec = readStoreForm(ev.target); if (!rec) return; fail((await sb.from('stores').update(rec).eq('id', id)).error); tagCache = null; toast('Saved'); viewStore(id);
    };
  };
  const personForm = (c = {}) => `<form class="stack" id="pf" style="margin-top:8px">
      <input name="name" placeholder="Name" required value="${esc(c.name)}"><input name="title" placeholder="Title / role" value="${esc(c.title)}">
      <input name="email" placeholder="Email" value="${esc(c.email)}"><input name="phone" placeholder="Phone" value="${esc(c.phone)}">
      <textarea name="background" placeholder="Notes" style="min-height:50px">${esc(c.background)}</textarea>
      <div class="row"><button>Save</button><button type="button" class="ghost" onclick="this.closest('form').remove()">Cancel</button>${c.id ? '<span class="spacer"></span><button type="button" class="danger" id="pdel">Delete</button>' : ''}</div></form>`;
  const bindPerson = (c) => {
    const f = document.getElementById('pf');
    f.onsubmit = async (ev) => {
      ev.preventDefault();
      if (!f.name.value.trim()) return toast('The person needs a name');
      const rec = { store_id: id, name: f.name.value.trim(), title: f.title.value || null, email: f.email.value || null, phone: f.phone.value || null, background: f.background.value || null };
      fail((c ? await sb.from('contacts').update(rec).eq('id', c.id) : await sb.from('contacts').insert(rec)).error); viewStore(id);
    };
    document.getElementById('pdel')?.addEventListener('click', async () => { if (confirm('Delete this person?')) { fail((await sb.from('contacts').delete().eq('id', c.id)).error); viewStore(id); } });
  };
  document.getElementById('addperson').onclick = () => { document.getElementById('pf')?.remove(); document.getElementById('people').insertAdjacentHTML('beforeend', personForm()); bindPerson(null); };
  document.querySelectorAll('[data-editperson]').forEach((b) => (b.onclick = () => {
    document.getElementById('pf')?.remove(); const c = contacts.data.find((x) => x.id === b.dataset.editperson);
    document.querySelector(`[data-person="${c.id}"]`).insertAdjacentHTML('afterend', personForm(c)); bindPerson(c);
  }));
  document.querySelectorAll('[data-unlink]').forEach((b) => (b.onclick = async () => {
    fail((await sb.from('stores').update({ parent_id: null }).eq('id', b.dataset.unlink)).error); toast('Unlinked'); viewStore(id);
  }));
  document.getElementById('linkrel').onclick = () => { const bx = document.getElementById('relbox'); bx.hidden = !bx.hidden; if (!bx.hidden) document.getElementById('relq').focus(); };
  let relT;
  document.getElementById('relq').oninput = (e) => { clearTimeout(relT); relT = setTimeout(async () => {
    const q = e.target.value.trim(); const box = document.getElementById('relres'); if (q.length < 2) { box.innerHTML = ''; return; }
    const { data } = await wordSearch(sb.from('stores').select('id,name,city,state,parent_id'), ['name', 'city'], q).neq('id', id).order('name').limit(12);
    box.innerHTML = (data || []).map((r) => `<div class="task"><span>${rl(r)}</span><span class="spacer"></span>
      <button class="link small" data-rel="${r.id}" data-how="child">Is a location of this</button>
      <button class="link small" data-rel="${r.id}" data-how="parent">Is the parent of this</button></div>`).join('') || '<p class="muted small">No matches</p>';
    box.querySelectorAll('[data-rel]').forEach((b) => (b.onclick = async () => {
      const other = b.dataset.rel;
      const r = b.dataset.how === 'child' ? await sb.from('stores').update({ parent_id: s.parent_id && s.parent_id !== other ? s.parent_id : id }).eq('id', other)
        : await sb.from('stores').update({ parent_id: other }).eq('id', id);
      fail(r.error); toast('Linked'); viewStore(id);
    }));
  }, 250); };
  document.getElementById('archstore').onclick = async () => {
    fail((await sb.from('stores').update({ archived_at: s.archived_at ? null : new Date().toISOString() }).eq('id', id)).error);
    toast(s.archived_at ? 'Back in the active list' : 'Archived. It stays searchable, and the Archived filter shows it.'); viewStore(id);
  };
  document.getElementById('delstore').onclick = async () => {
    if (prompt(`Type DELETE to remove ${s.name} and its whole timeline.`) ?.trim().toUpperCase() === 'DELETE') { fail((await sb.from('stores').delete().eq('id', id)).error); toast('Deleted'); location.hash = '#/stores'; }
  };
}

// ---------- Tasks ----------
async function viewTasks() {
  const seq = routeSeq;
  const p = params(); const show = p.get('show') || 'open';
  let q = sb.from('tasks').select('*, stores(id,name)');
  q = show === 'done' ? q.not('done_at', 'is', null).order('done_at', { ascending: false }).limit(200) : q.is('done_at', null).order('due_date', { nullsFirst: false }).limit(1000);
  const { data, error } = await q; fail(error);
  const t = today();
  const groups = show === 'done' ? { 'Recently done': data } : {
    Overdue: data.filter((x) => x.due_date && x.due_date < t), Today: data.filter((x) => x.due_date === t),
    Upcoming: data.filter((x) => x.due_date > t), 'No date': data.filter((x) => !x.due_date) };
  if (seq !== routeSeq) return;
  $app.innerHTML = `<div class="row"><h1>Tasks</h1><span class="spacer"></span>
    <a href="#/tasks"><button class="${show === 'open' ? '' : 'ghost'}">Open</button></a><a href="#/tasks?show=done"><button class="${show === 'done' ? '' : 'ghost'}">Done</button></a></div>
    ${Object.entries(groups).filter(([, v]) => v.length).map(([k, v]) => `<div class="panel"><h2 style="margin-top:0">${k} (${v.length})</h2>${v.map(taskRow).join('')}</div>`).join('') || '<p class="muted">No tasks.</p>'}`;
  bindTaskRows(viewTasks);
}

// ---------- Orders ----------
async function viewOrders() {
  const seq = routeSeq;
  const p = params(); const ch = p.get('channel') || '';
  let q = sb.from('orders').select('*, stores(id,name)').order('ordered_at', { ascending: false }).limit(300);
  if (ch) q = q.eq('channel', ch);
  const { data, error } = await q; fail(error);
  const total = data.reduce((a, o) => a + Number(o.total || 0), 0);
  if (seq !== routeSeq) return;
  $app.innerHTML = `<div class="row"><h1>Orders</h1><span class="spacer"></span>
    <a href="#/orders"><button class="${!ch ? '' : 'ghost'}">All</button></a><a href="#/orders?channel=shopify"><button class="${ch === 'shopify' ? '' : 'ghost'}">Shopify</button></a><a href="#/orders?channel=faire"><button class="${ch === 'faire' ? '' : 'ghost'}">Faire</button></a></div>
    <p class="muted small">Showing the latest ${data.length} orders (${money(total)} across these)</p>
    <div class="tablewrap"><table><thead><tr><th>Date</th><th>Store</th><th>Channel</th><th>Order</th><th>Total</th></tr></thead><tbody>
    ${data.map((o) => `<tr><td>${fmtDate(o.ordered_at)}</td><td>${o.stores ? `<a href="#/store/${o.stores.id}">${esc(o.stores.name)}</a>` : `<span class="muted">${esc(o.customer_name || '')} (no store matched)</span>`}</td>
      <td>${esc(o.channel)}</td><td>${esc(o.order_no || '')}</td><td>${money(o.total)}</td></tr>`).join('')}</tbody></table></div>`;
}

// ---------- Activity feed ----------
async function viewActivity() {
  const seq = routeSeq;
  const page = +(params().get('page') || 0), all = params().get('notes') === '1';
  let q = sb.from('timeline').select('*, stores(id,name)');
  if (!all) q = q.eq('internal', false);
  const { data, error } = await q.order('occurred_at', { ascending: false }).range(page * 50, page * 50 + 49); fail(error);
  if (seq !== routeSeq) return;
  const qs = (p) => `#/activity?page=${p}${all ? '&notes=1' : ''}`;
  $app.innerHTML = `<div class="row"><h1>All activity</h1><span class="spacer"></span><a href="#/activity${all ? '' : '?notes=1'}">${all ? 'Hide Claude\'s notes' : 'Include Claude\'s notes'}</a></div><div class="timeline">${data.map((e) => `
    <div class="entry k-${esc(e.kind)}${e.internal ? ' internal' : ''}"><div class="meta"><b>${KINDS[e.kind] || esc(e.kind)}</b>${e.internal ? '<span>Claude\'s note</span>' : ''}<a href="#/store/${e.store_id}">${esc(e.stores?.name || '')}</a><span>${fmtDateTime(e.occurred_at)}</span>${e.author ? `<span>· ${esc(e.author)}</span>` : ''}</div>
    ${e.subject ? `<div class="subject">${esc(e.subject)}</div>` : ''}${e.body ? `<div class="body">${esc(e.body.length > 600 ? e.body.slice(0, 600) + '…' : e.body)}</div>` : ''}</div>`).join('')}</div>
    <div class="pager">${page ? `<a href="${qs(page - 1)}"><button class="ghost">← Newer</button></a>` : ''}${data.length === 50 ? `<a href="${qs(page + 1)}"><button class="ghost">Older →</button></a>` : ''}</div>`;
}

// ---------- Search ----------
async function viewSearch(q) {
  const seq = routeSeq;
  document.querySelector('#quicksearch input').value = q;
  const [stores, people, notes] = await Promise.all([
    wordSearch(sb.from('stores').select('id,name,city,state,channel,key_account,holdout,tags,archived_at'), ['name', 'city', 'email', 'background'], q).order('name').limit(50),
    sb.from('contacts').select('id,name,email,store_id,stores(name)').or(orIlike(['name', 'email'], q)).limit(50),
    sb.from('timeline').select('id,kind,occurred_at,subject,body,store_id,stores(name)').or(orIlike(['body', 'subject'], q)).order('occurred_at', { ascending: false }).limit(50),
  ]);
  const hl = (txt) => { const t = String(txt || ''); const i = t.toLowerCase().indexOf(q.toLowerCase()); const a = Math.max(0, i - 80); return esc((a ? '…' : '') + t.slice(a, a + 220)); };
  if (seq !== routeSeq) return;
  $app.innerHTML = `<h1>Search: “${esc(q)}”</h1>
    <div class="panel"><h2 style="margin-top:0">Stores (${stores.data?.length || 0})</h2>${(stores.data || []).map((x) => `<div class="task"><a href="#/store/${x.id}">${esc(x.name)}</a> ${storeTags(x)}<span class="muted small">${esc([x.city, x.state].filter(Boolean).join(', '))}</span></div>`).join('') || '<p class="muted small">None</p>'}</div>
    <div class="panel"><h2 style="margin-top:0">People (${people.data?.length || 0})</h2>${(people.data || []).map((x) => `<div class="task"><span>${esc(x.name)} <span class="muted small">${esc(x.email || '')}</span></span>${x.store_id ? `· <a href="#/store/${x.store_id}">${esc(x.stores?.name || '')}</a>` : ''}</div>`).join('') || '<p class="muted small">None</p>'}</div>
    <div class="panel"><h2 style="margin-top:0">Notes and emails (${notes.data?.length || 0})</h2>${(notes.data || []).map((x) => `<div class="task"><span><a href="#/store/${x.store_id}">${esc(x.stores?.name || '')}</a> <span class="muted small">${KINDS[x.kind] || x.kind} · ${fmtDate(x.occurred_at)}</span><div class="small">${hl(x.body || x.subject)}</div></span></div>`).join('') || '<p class="muted small">None</p>'}</div>`;
}

// ---------- Playbook, handoffs, wins ----------
async function viewPlaybook() {
  const seq = routeSeq;
  const [pb, ho, wins] = await Promise.all([
    sb.from('playbook').select('*').order('sort'),
    sb.from('handoffs').select('*').eq('status', 'open').order('created_on', { ascending: false }),
    sb.from('wins').select('*').order('won_on', { ascending: false }).limit(200),
  ]);
  [pb, ho, wins].forEach((r) => fail(r.error));
  const month = today().slice(0, 7);
  const counted = wins.data.filter((w) => w.confidence === 'counted');
  const thisMonth = counted.filter((w) => w.won_on.slice(0, 7) === month).reduce((a, w) => a + Number(w.amount || 0), 0);
  if (seq !== routeSeq) return;
  $app.innerHTML = `<h1>Playbook</h1>
  <div class="stats">
    <div class="panel"><div class="muted small">Outreach wins this month</div><div class="stat">${money(thisMonth)}</div><div class="muted small">goal $1,000</div></div>
    <div class="panel"><div class="muted small">All counted wins</div><div class="stat">${money(counted.reduce((a, w) => a + Number(w.amount || 0), 0))}</div><div class="muted small">${counted.length} orders</div></div>
    <div class="panel"><div class="muted small">Open handoff notes</div><div class="stat">${ho.data.length}</div></div>
  </div>
  <div class="grid2"><div>
    ${pb.data.map((x) => `<div class="panel" data-pb="${x.id}"><div class="row"><h2 style="margin:0">${esc(x.heading)}</h2><span class="spacer"></span><button class="link small" data-editpb="${x.id}">Edit</button></div>
      <div class="body small" style="white-space:pre-wrap;margin-top:6px">${esc(x.body)}</div></div>`).join('')}
    <button class="ghost" id="addpb">+ Add section</button>
  </div><div>
    <div class="panel"><h2 style="margin-top:0">Open handoff notes</h2>${ho.data.map((h) => `<div class="task" data-ho="${h.id}"><span><b>${esc(h.topic)}</b>
      <div class="small muted">${esc(h.from_who || '')} → ${esc(h.to_who || 'all')} · ${fmtDate(h.created_on)}</div>${h.note ? `<div class="small" style="white-space:pre-wrap">${esc(h.note.length > 400 ? h.note.slice(0, 400) + '…' : h.note)}</div>` : ''}</span>
      <span class="spacer"></span><button class="link small" data-closeho="${h.id}">Done</button></div>`).join('') || '<p class="muted small">None open.</p>'}
      <form id="addho" class="stack" style="margin-top:8px"><input name="topic" placeholder="New note: topic" required><textarea name="note" placeholder="Details" style="min-height:50px"></textarea>
      <div class="row"><input name="to" placeholder="To (e.g. daily-tasks, all)" value="all"><button>Add note</button></div></form></div>
    <div class="panel"><h2 style="margin-top:0">Wins</h2>${wins.data.map((w) => `<div class="task"><span>${w.store_id ? `<a href="#/store/${w.store_id}">${esc(w.store_name)}</a>` : esc(w.store_name || '')}
      <div class="small muted">${fmtDate(w.won_on)} · ${esc(w.channel || '')} · ${esc(w.contact_by || '')}${w.confidence !== 'counted' ? ' · possible' : ''}</div></span><span class="spacer"></span><b>${money(w.amount)}</b></div>`).join('') || '<p class="muted small">None yet.</p>'}</div>
  </div></div>`;
  const editForm = (x = {}) => `<form class="stack"><input name="heading" value="${esc(x.heading)}" placeholder="Heading" required><textarea name="body" style="min-height:160px">${esc(x.body)}</textarea>
    <div class="row"><button>Save</button><button type="button" class="ghost" data-cancel>Cancel</button>${x.id ? '<span class="spacer"></span><button type="button" class="danger" data-del>Delete</button>' : ''}</div></form>`;
  const bindEdit = (box, x) => {
    const f = box.querySelector('form');
    f.onsubmit = async (e) => { e.preventDefault(); const rec = { heading: f.heading.value.trim(), body: f.body.value };
      if (!rec.heading) return toast('Give the section a heading');
      const r = x ? await sb.from('playbook').update(rec).eq('id', x.id) : await sb.from('playbook').insert({ ...rec, sort: 1000 });
      if (r.error?.code === '23505') return toast('There is already a section with that heading');
      fail(r.error); toast('Saved'); viewPlaybook(); };
    f.querySelector('[data-cancel]').onclick = viewPlaybook;
    f.querySelector('[data-del]')?.addEventListener('click', async () => { if (confirm('Delete this section?')) { fail((await sb.from('playbook').delete().eq('id', x.id)).error); viewPlaybook(); } });
  };
  document.querySelectorAll('[data-editpb]').forEach((b) => (b.onclick = () => { const x = pb.data.find((y) => y.id === b.dataset.editpb); const box = document.querySelector(`[data-pb="${x.id}"]`); box.innerHTML = editForm(x); bindEdit(box, x); }));
  document.getElementById('addpb').onclick = (e) => { const box = document.createElement('div'); box.className = 'panel'; box.innerHTML = editForm(); e.target.before(box); bindEdit(box, null); };
  document.querySelectorAll('[data-closeho]').forEach((b) => (b.onclick = async () => { if (!confirm('Mark this note done? It will drop off this list.')) return; fail((await sb.from('handoffs').update({ status: 'done', done_by: 'Bryant', done_on: today() }).eq('id', b.dataset.closeho)).error); toast('Marked done'); viewPlaybook(); }));
  document.getElementById('addho').onsubmit = async (e) => { e.preventDefault(); const f = e.target;
    fail((await sb.from('handoffs').insert({ from_who: 'bryant', to_who: f.to.value.trim() || 'all', topic: f.topic.value.trim(), note: f.note.value || null, created_on: today() })).error); toast('Added'); viewPlaybook(); };
}

// ---------- Settings ----------
function viewSettings() {
  const seq = routeSeq;
  if (seq !== routeSeq) return;
  $app.innerHTML = `<h1>Settings</h1><form class="panel stack" id="pw" style="max-width:380px">
    <p class="muted small" style="margin:0">Signed in as ${esc(me.email)}</p>
    <label>New password<input type="password" name="p1" minlength="8" required autocomplete="new-password"></label>
    <label>Type it again<input type="password" name="p2" minlength="8" required autocomplete="new-password"></label>
    <button>Change password</button></form>`;
  document.getElementById('pw').onsubmit = async (e) => {
    e.preventDefault(); const f = e.target;
    if (f.p1.value !== f.p2.value) return toast('The two passwords don\'t match');
    const { error } = await sb.auth.updateUser({ password: f.p1.value });
    toast(error ? error.message : 'Password changed'); if (!error) f.reset();
  };
}

// ---------- boot ----------
if (!cfg.supabaseUrl) { $app.innerHTML = '<p>Missing config.js (Supabase URL and public key).</p>'; }
else { const { data } = await sb.auth.getSession(); me = data.session?.user || null; ['nav', 'quicksearch', 'signout', 'settingslink'].forEach((id) => (document.getElementById(id).hidden = !me)); route(); }
