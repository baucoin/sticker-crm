// Cloudflare Worker: serves the CRM web app (static files in /public) and an MCP server at /mcp/<MCP_SECRET>
// so Claude can read and log to the CRM. Secrets (set with `wrangler secret put`):
//   SUPABASE_URL, SUPABASE_ANON_KEY, CRM_KEY (matches private.settings crm_key), MCP_SECRET

import { checkEmail, addresses, fingerprint, KINDS } from './message_check.js';

const SERVER_INFO = { name: 'sticker-art-crm', version: '1.1.0' };

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname.startsWith('/mcp')) return handleMcp(req, env, url);
    if (url.pathname.startsWith('/api/')) return handleApi(req, env, url);
    if (url.pathname === '/inquiry') return handleInquiry(req, env, url);
    if (url.pathname.startsWith('/_deploy/')) return new Response('Not found', { status: 404 });
    if (env.ASSETS) return env.ASSETS.fetch(req);
    return siteFile(env, url.pathname === '/' ? '/index.html' : url.pathname);
  },
};

// Fallback for deploys without the static-assets binding: site files are kept in the site_files table
// (scripts/publish_site.py uploads /public there).
async function siteFile(env, path) {
  const rows = await db(env, `site_files?path=eq.${encodeURIComponent(path)}&select=content_type,body`).catch(() => []);
  if (!rows?.length) return new Response('Not found', { status: 404 });
  return new Response(rows[0].body, { headers: { 'Content-Type': rows[0].content_type, 'Cache-Control': 'no-cache' } });
}

// ---------- Supabase REST helper ----------
async function db(env, path, { method = 'GET', body, prefer } = {}) {
  const r = await fetch(`${env.SUPABASE_URL}/rest/v1/${path}`, {
    method,
    headers: {
      apikey: env.SUPABASE_ANON_KEY, Authorization: `Bearer ${env.SUPABASE_ANON_KEY}`, 'x-crm-key': env.CRM_KEY,
      'Content-Type': 'application/json', Prefer: prefer || 'return=representation',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const txt = await r.text();
  if (!r.ok) throw new Error(`Database error ${r.status}: ${txt}`);
  return txt ? JSON.parse(txt) : null;
}
const enc = encodeURIComponent;
const clean = (s) => String(s).replace(/[%,()*]/g, ' ').trim();
// escape text for a LIKE pattern, and build an "or" filter matching it in any of cols (quoted so commas/parentheses work)
const likeEsc = (q) => String(q).trim().replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '\\%').replace(/_/g, '\\_').replace(/\*/g, ' ');
// escape text for a plain (unquoted) ilike filter that should match exactly, ignoring case
const plainLike = (q) => String(q).trim().replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_').replace(/\*/g, ' ');
const STOP = new Set(['the', 'and', 'of', 'a', '&', 'inc', 'llc', 'co']);
const qWords = (q) => String(q).toLowerCase().split(/[\s,/&+-]+/).filter((w) => w && !STOP.has(w)).map((w) => (w.length > 4 && w.endsWith('s') ? w.slice(0, -1) : w));
// every word must match one of the columns: and=(or(...),or(...))
const wordIlike = (cols, q) => { const W = qWords(q); if (W.length < 2) return orIlike(cols, W[0] || q);
  return 'and=(' + W.map((w) => 'or(' + cols.map((c) => `${c}.ilike.${enc(`"%${likeEsc(w)}%"`)}`).join(',') + ')').join(',') + ')'; };
const orIlike = (cols, q) => 'or=(' + cols.map((c) => `${c}.ilike.${enc(`"%${likeEsc(q)}%"`)}`).join(',') + ')';
const today = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Denver' });

// Every follow-up date comes with a task that says what to do: Call, Email, Faire or Other.
const FU_TYPES = ['Call', 'Email', 'Faire', 'Other'];
const TASK_CATEGORIES = [...FU_TYPES, 'Sample', 'Ship', 'Meeting', 'Thank-you'];
const FU_DEFAULT_TITLE = { Call: 'Call', Email: 'Email', Faire: 'Faire message', Other: 'Follow up' };
const FU_FIELDS = {
  follow_up_type: { type: 'string', enum: FU_TYPES, description: 'What the next follow-up is: Call, Email, Faire (message on Faire) or Other. Required whenever you set next_follow_up on a store with no open task: it creates (or moves) the store\'s follow-up task so the follow-up never sits there without saying what to do.' },
  follow_up_what: { type: 'string', description: 'Optional task wording, e.g. "Call Amy: did samples land?". Defaults to the type.' },
};
const openTasksFor = (env, storeId) => db(env, `tasks?store_id=eq.${storeId}&done_at=is.null&select=id,title,category,due_date,source&order=due_date.asc.nullslast`);
// Create the store's follow-up task, or move the one already made for a follow-up
async function setFollowUpTask(env, s, date, type, what) {
  const open = await openTasksFor(env, s.id);
  const mine = open.find((t) => t.source === 'followup');
  const body = { title: what || FU_DEFAULT_TITLE[type], category: type, due_date: date };
  const r = mine ? await db(env, `tasks?id=eq.${mine.id}`, { method: 'PATCH', body })
    : await db(env, 'tasks', { method: 'POST', body: { ...body, store_id: s.id, source: 'followup' } });
  return r[0];
}
const NEEDS_TASK = (name) => `${name} has a follow-up date but no open task saying what to do. Call again with follow_up_type (Call, Email, Faire or Other), or use create_task.`;

async function findStore(env, ref) {
  if (!ref) throw new Error('store is required (id, slug or name)');
  if (/^[0-9a-f-]{36}$/.test(ref)) { const r = await db(env, `stores?id=eq.${ref}&select=*`); if (r[0]) return r[0]; }
  let r = await db(env, `stores?slug=eq.${enc(ref)}&select=*`); if (r[0]) return r[0];
  const pat = String(ref).trim().replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_').replace(/\*/g, ' ');  // plain filters take no quotes
  r = await db(env, `stores?name=ilike.${enc(pat)}&select=*`); if (r.length === 1) return r[0];
  r = await db(env, `stores?name=ilike.${enc('%' + pat + '%')}&select=id,name,city,state&limit=10`);
  if (r.length === 1) return (await db(env, `stores?id=eq.${r[0].id}&select=*`))[0];
  if (!r.length) throw new Error(`No store matches "${ref}". Use search_stores or create_store.`);
  throw new Error(`"${ref}" matches several stores: ${r.map((x) => `${x.name} (${x.city || ''} ${x.state || ''}, id ${x.id})`).join('; ')}. Pass the id.`);
}

// ---------- tools ----------
const STORE_FIELDS = {
  name: { type: 'string' }, city: { type: 'string' }, state: { type: 'string' }, address: { type: 'string' },
  email: { type: 'string' }, phone: { type: 'string' }, website: { type: 'string' },
  channel: { type: 'string', enum: ['faire', 'direct', 'both', 'prospect'] },
  account_status: { type: 'string', enum: ['Active', 'Overdue', 'Lapsed', 'Dormant', 'Closed'] },
  status: { type: 'string', enum: ['not-contacted', 'contacted', 'replied', 'ordered', 'seasonal-hold', 'sample-hold', 'skip'] },
  key_account: { type: 'boolean' }, holdout: { type: 'boolean' }, tags: { type: 'array', items: { type: 'string' } },
  background: { type: 'string' },
  summary: { type: 'string', description: "The story so far, shown at the top of Bryant's tab: 2-4 short plain sentences of what actually happened and what's next (e.g. \"Mailed samples Oct 26. Bryant called Nov 17: Marek wasn't sure they arrived, so we sent a fresh set to him. Next: call to see if they landed.\"). No ids, file paths, draft status or rules. Rewrite it whenever something real happens." },
  next_follow_up: { type: 'string', description: 'YYYY-MM-DD' }, pause_until: { type: 'string', description: 'YYYY-MM-DD' },
};
// After a tool sets next_follow_up: make/move the typed task, or warn when the store is left with no task
async function followUpTaskFor(env, s, a) {
  if (a.follow_up_type && !FU_TYPES.includes(a.follow_up_type)) throw new Error(`follow_up_type must be one of: ${FU_TYPES.join(', ')}`);
  if (!a.next_follow_up) return a.follow_up_type ? { warning: 'follow_up_type only works together with next_follow_up.' } : {};
  if (a.follow_up_type) return { follow_up_task: await setFollowUpTask(env, s, a.next_follow_up, a.follow_up_type, a.follow_up_what) };
  const open = await openTasksFor(env, s.id);
  return open.length ? {} : { warning: NEEDS_TASK(s.name) };
}
const pick = (o, keys) => Object.fromEntries(Object.entries(o).filter(([k, v]) => keys.includes(k) && v !== undefined));

const TOOLS = [
  {
    name: 'search_stores',
    description: 'Find stores by name, city, email or background text, with optional filters (channel, account status, outreach status, tag, state, key account, holdout, follow-up due). Returns a short list.',
    inputSchema: { type: 'object', properties: {
      query: { type: 'string' }, channel: STORE_FIELDS.channel, account_status: STORE_FIELDS.account_status, status: STORE_FIELDS.status,
      tag: { type: 'string' }, state: { type: 'string' }, key_account: { type: 'boolean' }, holdout: { type: 'boolean' },
      follow_up_due: { type: 'boolean', description: 'Only stores whose next follow-up is today or earlier' },
      has_ordered: { type: 'boolean', description: 'true = only stores with at least one paid order ($0 sample orders do not count); false = never paid' },
      include_archived: { type: 'boolean', description: 'Archived stores (never ordered, gone quiet) are hidden unless this is true' },
      archived_only: { type: 'boolean' }, limit: { type: 'number' } } },
    async run(env, a) {
      const f = ['select=id,slug,name,city,state,channel,account_status,status,key_account,holdout,tags,last_contact,next_follow_up,last_order,archived_at'];
      if (a.query) f.push(wordIlike(['name', 'city', 'email', 'background'], a.query));
      if (a.channel) f.push(`channel=eq.${a.channel}`);
      if (a.account_status) f.push(`account_status=eq.${a.account_status}`);
      if (a.status) f.push(`status=eq.${a.status}`);
      if (a.tag) f.push(`tags=cs.{${enc('"' + a.tag + '"')}}`);
      if (a.state) f.push(`state=ilike.${enc(a.state)}`);
      if (a.key_account != null) f.push(`key_account=is.${a.key_account}`);
      if (a.holdout != null) f.push(`holdout=is.${a.holdout}`);
      if (a.follow_up_due) f.push(`next_follow_up=lte.${today()}`);
      if (a.has_ordered != null) f.push(`order_total=${a.has_ordered ? 'gt' : 'eq'}.0`); // paid orders only
      if (a.archived_only) f.push('archived_at=not.is.null'); else if (!a.include_archived) f.push('archived_at=is.null');
      f.push(`order=name`, `limit=${Math.min(a.limit || 25, 200)}`);
      return db(env, `${a.has_ordered != null ? 'store_list' : 'stores'}?${f.join('&')}`);
    },
  },
  {
    name: 'get_store',
    description: 'Get one store with its people, open tasks, orders and recent timeline (notes, emails, calls, Faire messages, orders). Read this before contacting a store.',
    inputSchema: { type: 'object', properties: { store: { type: 'string', description: 'Store id, slug or exact/partial name' }, timeline_limit: { type: 'number' } }, required: ['store'] },
    async run(env, a) {
      const s = await findStore(env, a.store);
      const root = s.parent_id || s.id;
      const [contacts, tasks, orders, timeline, related] = await Promise.all([
        db(env, `contacts?store_id=eq.${s.id}&select=id,name,title,email,phone,background`),
        db(env, `tasks?store_id=eq.${s.id}&done_at=is.null&select=id,title,category,due_date&order=due_date`),
        db(env, `orders?store_id=eq.${s.id}&select=channel,order_no,ordered_at,total&order=ordered_at.desc&limit=50`),
        db(env, `timeline?store_id=eq.${s.id}&select=id,kind,occurred_at,author,subject,body,source,internal&order=occurred_at.desc&limit=${Math.min(a.timeline_limit || 40, 500)}`),
        db(env, `stores?or=(id.eq.${root},parent_id.eq.${root})&id=neq.${s.id}&select=id,name,city,state,parent_id`),
      ]);
      const related_stores = related.map((r) => ({ ...r, relation: r.id === s.parent_id ? 'parent account' : r.parent_id === s.id ? 'location of this store' : 'same parent account' }));
      return { store: s, related_stores, contacts, open_tasks: tasks, orders, timeline };
    },
  },
  {
    name: 'log_activity',
    description: 'Add an entry to a store\'s timeline (note, email, call, Faire message, mail). Optionally sets the next follow-up date and marks the store as contacted. Use after every outreach or reply. The timeline has two tabs. Bryant\'s tab ("Your story") is only what actually happened, each entry ONE short plain line: "Emailed Marek: fresh samples on the way", "Bryant called, Marek wasn\'t sure samples arrived", "Amy replied: will reorder in March". Claude\'s tab (internal: true) holds working detail: drafts and draft status, corrections, re-dated follow-ups, reminders, file paths, Gmail/draft ids, reasoning. When something real happens, log the short line for Bryant and, if needed, a separate internal note for the detail, and refresh the store summary.',
    inputSchema: { type: 'object', properties: {
      store: { type: 'string' }, kind: { type: 'string', enum: ['note', 'email', 'call', 'faire', 'mail', 'system'] },
      subject: { type: 'string' }, body: { type: 'string' }, occurred_at: { type: 'string', description: 'ISO date/time; defaults to now' },
      author: { type: 'string', description: 'Who did it, e.g. Bryant, Claude, faire-daily. Defaults to Claude' },
      counts_as_contact: { type: 'boolean', description: 'Update last contact date (default true for email/call/faire/mail)' },
      next_follow_up: { type: 'string', description: 'YYYY-MM-DD' }, ...FU_FIELDS, status: STORE_FIELDS.status,
      contact_name: { type: 'string', description: 'Person at the store this was with (optional)' },
      source_id: { type: 'string', description: 'Optional unique id (e.g. gmail:<message id>) so the same item is never logged twice' },
      internal: { type: 'boolean', description: "true = Claude's notes tab (working detail Bryant doesn't need). false = Bryant's tab (real emails, calls, mail, Faire messages, replies, samples). Default: true for notes/updates written by Claude, false otherwise." },
      summary: { type: 'string', description: "Optional: also replace the store's 'story so far' (2-4 plain sentences, what happened + what's next)" } },
      required: ['store', 'kind', 'body'] },
    async run(env, a) {
      const s = await findStore(env, a.store);
      const when = a.occurred_at ? new Date(a.occurred_at).toISOString() : new Date().toISOString();
      let contact_id = null;
      if (a.contact_name) { const c = await db(env, `contacts?store_id=eq.${s.id}&name=ilike.*${enc(clean(a.contact_name))}*&select=id&limit=1`); contact_id = c[0]?.id || null; }
      const author = a.author || 'Claude';
      const internal = a.internal ?? (['note', 'system'].includes(a.kind) && !/^bryant$/i.test(author));
      const row = { store_id: s.id, contact_id, kind: a.kind, subject: a.subject || null, body: a.body, occurred_at: when, author, source: 'claude', source_id: a.source_id || null, internal };
      const ins = await db(env, `timeline${a.source_id ? '?on_conflict=source_id' : ''}`, { method: 'POST', body: row, prefer: a.source_id ? 'return=representation,resolution=ignore-duplicates' : undefined });
      const upd = {};
      const contact = a.counts_as_contact ?? ['email', 'call', 'faire', 'mail'].includes(a.kind);
      const day = new Date(when).toLocaleDateString('en-CA', { timeZone: 'America/Denver' });
      if (contact && (!s.last_contact || day > s.last_contact)) upd.last_contact = day;
      if (a.status) upd.status = a.status; else if (contact && (!s.status || s.status === 'not-contacted')) upd.status = 'contacted';
      if (a.next_follow_up) upd.next_follow_up = a.next_follow_up;
      if (a.summary) upd.summary = a.summary;
      if (contact && s.archived_at) upd.archived_at = null; // talking to them again brings them back
      if (Object.keys(upd).length) await db(env, `stores?id=eq.${s.id}`, { method: 'PATCH', body: upd });
      const fu = await followUpTaskFor(env, s, a);
      return { logged: ins?.[0] || 'already logged', store: s.name, store_updates: upd, ...fu };
    },
  },
  {
    name: 'check_email',
    description: 'Pre-send check. Run it on EVERY email to a store before it is sent, scheduled or called ready, with the HTML body as Gmail has it. Checks the clear-cut rules in code (right address, contact gap, holds, key accounts, links, password line, photo order, sign-off, banned words) against the store\'s CRM record, and records the result. pass: false lists what to fix; fix it and run it again. After 3 failed tries stop and show Bryant. Voice is still your job: read the email against the bryant-voice skill first, then quote the lines you relied on in voice. If the wording changes after a pass, check it again.',
    inputSchema: { type: 'object', properties: {
      store: { type: 'string', description: 'Store id, slug or name' }, to: { type: 'string', description: 'Recipient address(es), comma separated, copied from the draft' },
      kind: { type: 'string', enum: Object.keys(KINDS), description: Object.entries(KINDS).map(([k, v]) => `${k}: ${v}`).join('; ') },
      subject: { type: 'string' }, html: { type: 'string', description: 'HTML body of the draft' },
      attachments: { type: 'array', items: { type: 'string' }, description: 'Photo file names' },
      voice: { type: 'object', description: 'Exact lines from the email: opening (first line), ask (the one next step), personal (the line only this store could get; check-ins and after-call emails)', properties: { opening: { type: 'string' }, ask: { type: 'string' }, personal: { type: 'string' } } },
      bryant_ok: { type: 'string', description: 'Bryant\'s own words approving this exact email. Needed for key accounts and for writing sooner than the minimum gap. Never fill this in without them.' },
      author: { type: 'string', description: 'Which thread is sending' } }, required: ['store', 'to', 'kind', 'html'] },
    async run(env, a) {
      const s = await findStore(env, a.store);
      const [contacts, orders, touches] = await Promise.all([
        db(env, `contacts?store_id=eq.${s.id}&select=name,email`),
        db(env, `orders?store_id=eq.${s.id}&select=channel,total,ordered_at`),
        db(env, `timeline?store_id=eq.${s.id}&kind=in.(email,call,faire)&internal=is.false&select=id&limit=3`),
      ]);
      const store = { ...s, orders, contact_names: contacts.map((c) => c.name), emails: [s.email, ...contacts.map((c) => c.email)].filter(Boolean).flatMap(addresses), known: touches.length >= 3 };
      const r = checkEmail(a, store, today());
      const line = r.pass ? `Email check passed (${a.kind}) to ${a.to}` : `Email check failed (${a.kind}) to ${a.to}: ${r.fix.join(' ')}`;
      await db(env, 'timeline', { method: 'POST', prefer: 'return=minimal', body: { store_id: s.id, kind: 'system', subject: a.subject || null, body: line, author: a.author || 'Claude', source: 'email-check', internal: true,
        meta: { pass: r.pass, to: addresses(a.to), kind: a.kind, fingerprint: r.fingerprint, fix: r.fix, look: r.look, voice: a.voice || null, bryant_ok: a.bryant_ok || null } } });
      return { store: s.name, ...r };
    },
  },
  {
    name: 'audit_sent_emails',
    description: 'Did every sent email pass check_email first? Pass the store emails from Gmail Sent (e.g. since the last brief). Lists any with no passing check, or whose wording changed after it passed. Emails Bryant wrote or edited himself will show up here too; leave those out of the report.',
    inputSchema: { type: 'object', properties: { emails: { type: 'array', items: { type: 'object', properties: { to: { type: 'string' }, subject: { type: 'string' }, html: { type: 'string', description: 'Optional; needed to spot wording changed after the check' } }, required: ['to'] } }, days: { type: 'number', description: 'How far back a check may be (default 14)' } }, required: ['emails'] },
    async run(env, a) {
      const since = new Date(Date.now() - (a.days || 14) * 864e5).toISOString();
      const checks = await db(env, `timeline?source=eq.email-check&occurred_at=gte.${since}&select=meta,occurred_at&order=occurred_at.desc&limit=2000`);
      const passed = checks.filter((c) => c.meta?.pass);
      const unchecked = [], changed = [];
      for (const e of a.emails) {
        const mine = passed.filter((c) => addresses(e.to).every((t) => c.meta.to.includes(t)));
        if (!mine.length) unchecked.push({ to: e.to, subject: e.subject });
        else if (e.html && !mine.some((c) => c.meta.fingerprint === fingerprint(e.html))) changed.push({ to: e.to, subject: e.subject });
      }
      return { report: `Email check: ${a.emails.length - unchecked.length - changed.length} of ${a.emails.length} sent emails passed as sent.`, unchecked, changed_after_check: changed };
    },
  },
  {
    name: 'update_activity',
    description: "Fix a timeline entry by id (from get_store): shorten its text for Bryant's tab, or move it between Bryant's tab and Claude's notes (internal).",
    inputSchema: { type: 'object', properties: { id: { type: 'string' }, internal: { type: 'boolean' }, subject: { type: 'string' }, body: { type: 'string' } }, required: ['id'] },
    async run(env, a) {
      const upd = pick(a, ['internal', 'subject', 'body']);
      if (!Object.keys(upd).length) throw new Error('Nothing to change');
      return db(env, `timeline?id=eq.${enc(a.id)}`, { method: 'PATCH', body: upd });
    },
  },
  {
    name: 'list_due',
    description: 'What needs doing: open tasks due by a date (default today, America/Denver) and stores whose follow-up date has arrived. Each follow-up shows its next open task (type Call/Email/Faire/Other). Stores in needs_task have a follow-up date but NO task saying what to do: read the store (get_store), decide Call, Email or Faire, and set it with create_task or follow_up_type before acting. Never build a call list from a task with no store; check each store\'s own record.',
    inputSchema: { type: 'object', properties: { through: { type: 'string', description: 'YYYY-MM-DD, default today' } } },
    async run(env, a) {
      const d = a.through || today();
      const [tasks, stores, open] = await Promise.all([
        db(env, `tasks?done_at=is.null&due_date=lte.${d}&select=id,title,category,due_date,store_id,stores(name)&order=due_date&limit=300`),
        db(env, `stores?next_follow_up=lte.${d}&archived_at=is.null&or=(status.is.null,status.neq.skip)&select=id,name,city,state,channel,status,key_account,next_follow_up,last_contact&order=next_follow_up&limit=300`),
        db(env, `tasks?done_at=is.null&store_id=not.is.null&select=store_id,title,category,due_date&order=due_date.asc.nullslast&limit=10000`),
      ]);
      const next = {}; open.forEach((t) => { next[t.store_id] ||= t; });
      const follow_ups = stores.map((s) => next[s.id] ? { ...s, next_task: next[s.id] } : { ...s, missing_task: true });
      const needs_task = follow_ups.filter((s) => s.missing_task).map((s) => ({ id: s.id, name: s.name, city: s.city, state: s.state, channel: s.channel, next_follow_up: s.next_follow_up }));
      const out = { through: d, tasks: tasks.map((t) => ({ ...t, type: t.category, ...(t.store_id ? {} : { no_store: true }) })), follow_ups, needs_task };
      if (needs_task.length) out.warning = `${needs_task.length} store(s) have a follow-up due but no task saying whether to call, email or message on Faire. Check each one's own record (get_store) and give it a typed task before putting it on any list.`;
      if (tasks.some((t) => !t.store_id)) out.no_store_warning = 'Tasks marked no_store are not tied to a store (old multi-store lists). Do not work from them: check each store\'s own record, then close them.';
      return out;
    },
  },
  {
    name: 'create_task',
    description: 'Create a task on ONE store with a due date and a type (Call, Email, Faire or Other). Tasks must belong to a store: for a call list covering several stores, make one task per store, never one umbrella task. Only a reminder about the business itself (e.g. review Faire ads) may skip the store, with business_task: true. Also sets the store\'s next follow-up date to this task when the store has no other open task or its date has passed.',
    inputSchema: { type: 'object', properties: { store: { type: 'string', description: 'Store id, slug or name (required)' }, title: { type: 'string' }, due_date: { type: 'string', description: 'YYYY-MM-DD' }, category: { type: 'string', enum: TASK_CATEGORIES, description: 'Call, Email, Faire (message on Faire) or Other; Sample/Ship/Meeting/Thank-you also allowed' },
      business_task: { type: 'boolean', description: 'Only for a reminder not about any store (e.g. review Faire ads). Never for calls, emails or Faire messages to stores.' } }, required: ['title', 'category', 'due_date'] },
    async run(env, a) {
      const cat = TASK_CATEGORIES.find((c) => c.toLowerCase() === String(a.category || '').toLowerCase());
      if (!cat) throw new Error(`category must be one of: ${TASK_CATEGORIES.join(', ')}`);
      if (!a.store) {
        if (!a.business_task || ['Call', 'Email', 'Faire'].includes(cat)) throw new Error('Every store task needs a store. For several stores, create one task per store (never one list task). Only a business reminder that is about no store may use business_task: true.');
        return db(env, 'tasks', { method: 'POST', body: { store_id: null, title: a.title, due_date: a.due_date || null, category: cat, source: 'claude' } });
      }
      const s = await findStore(env, a.store);
      const others = await openTasksFor(env, s.id);
      const r = await db(env, 'tasks', { method: 'POST', body: { store_id: s.id, title: a.title, due_date: a.due_date || null, category: cat, source: 'claude' } });
      if (a.due_date && (!s.next_follow_up || s.next_follow_up < today() || !others.length || a.due_date < s.next_follow_up))
        await db(env, `stores?id=eq.${s.id}`, { method: 'PATCH', body: { next_follow_up: a.due_date } });
      return r;
    },
  },
  {
    name: 'update_task',
    description: 'Complete, reopen, reschedule or rename a task by id.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' }, done: { type: 'boolean' }, due_date: { type: 'string' }, title: { type: 'string' } }, required: ['id'] },
    async run(env, a) {
      const upd = {};
      if (a.done != null) upd.done_at = a.done ? new Date().toISOString() : null;
      if (a.due_date) upd.due_date = a.due_date;
      if (a.title) upd.title = a.title;
      const r = await db(env, `tasks?id=eq.${a.id}`, { method: 'PATCH', body: upd });
      if (a.done && r[0]?.store_id) await db(env, 'timeline?on_conflict=source_id', { method: 'POST', prefer: 'return=minimal,resolution=ignore-duplicates',
        body: { store_id: r[0].store_id, kind: 'task', subject: 'Task done: ' + r[0].title, author: 'Claude', source: 'claude', source_id: 'taskdone:' + a.id, internal: true } });
      if (a.done && r[0]?.store_id && !(await openTasksFor(env, r[0].store_id)).length)
        return { task: r[0], next_step: 'This store has no open task now. Set its next follow-up with a type (create_task, or log_activity/update_store with next_follow_up + follow_up_type), unless the store said no.' };
      return r;
    },
  },
  {
    name: 'create_store',
    description: 'Add a new store (search first so you do not create a duplicate).',
    inputSchema: { type: 'object', properties: STORE_FIELDS, required: ['name'] },
    async run(env, a) {
      const slug = a.name.toLowerCase().replace(/&/g, 'and').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
      const exists = await db(env, `stores?slug=eq.${enc(slug)}&select=id`);
      return db(env, 'stores', { method: 'POST', body: { ...pick(a, Object.keys(STORE_FIELDS)), slug: exists.length ? `${slug}-${Date.now().toString(36).slice(-4)}` : slug } });
    },
  },
  {
    name: 'update_store',
    description: 'Change a store\'s fields: status, account status, channel, follow-up date, tags, key account, holdout, archived, contact info, background.',
    inputSchema: { type: 'object', properties: { store: { type: 'string' }, ...STORE_FIELDS, ...FU_FIELDS, archived: { type: 'boolean', description: 'Archive (hide from lists) or bring back' }, parent_store: { type: 'string', description: 'Link this store as a location of another store (id, slug or name); empty string unlinks' }, add_tags: { type: 'array', items: { type: 'string' } }, remove_tags: { type: 'array', items: { type: 'string' } } }, required: ['store'] },
    async run(env, a) {
      const s = await findStore(env, a.store);
      const upd = pick(a, Object.keys(STORE_FIELDS));
      if (a.parent_store != null) upd.parent_id = a.parent_store === '' ? null : (await findStore(env, a.parent_store)).id;
      if (a.archived != null) upd.archived_at = a.archived ? new Date().toISOString() : null;
      if (a.add_tags || a.remove_tags) {
        const t = new Set(upd.tags || s.tags || []);
        (a.add_tags || []).forEach((x) => t.add(x)); (a.remove_tags || []).forEach((x) => t.delete(x));
        upd.tags = [...t];
      }
      const r = await db(env, `stores?id=eq.${s.id}`, { method: 'PATCH', body: upd });
      const fu = await followUpTaskFor(env, s, a);
      return Object.keys(fu).length ? { store: r[0], ...fu } : r;
    },
  },
  {
    name: 'add_contact',
    description: 'Add or update a person at a store. Matches an existing person by contact_id, then email, then name at the same store, so adding an email to someone already saved updates them instead of making a copy.',
    inputSchema: { type: 'object', properties: { store: { type: 'string' }, contact_id: { type: 'string', description: 'Update this exact contact (from get_store)' }, name: { type: 'string' }, title: { type: 'string' }, email: { type: 'string' }, phone: { type: 'string' }, background: { type: 'string' } }, required: ['store', 'name'] },
    async run(env, a) {
      const s = await findStore(env, a.store);
      const rec = pick(a, ['name', 'title', 'email', 'phone', 'background']);
      let ex = [];
      if (a.contact_id) {
        ex = await db(env, `contacts?id=eq.${enc(a.contact_id)}&store_id=eq.${s.id}&select=id`);
        if (!ex[0]) throw new Error(`No contact ${a.contact_id} at ${s.name}.`);
      }
      if (!ex[0] && a.email) ex = await db(env, `contacts?store_id=eq.${s.id}&email=ilike.${enc(plainLike(a.email))}&select=id`);
      if (!ex[0]) {
        // same name at the same store: prefer the record with no email yet, so a new email fills it in
        const byName = await db(env, `contacts?store_id=eq.${s.id}&name=ilike.${enc(plainLike(a.name))}&select=id,email&order=created_at`);
        ex = byName.filter((c) => !c.email).concat(byName.filter((c) => c.email));
      }
      return ex[0] ? db(env, `contacts?id=eq.${ex[0].id}`, { method: 'PATCH', body: rec }) : db(env, 'contacts', { method: 'POST', body: { ...rec, store_id: s.id } });
    },
  },
  {
    name: 'merge_contacts',
    description: 'Merge a duplicate person into the one to keep: fills the kept record\'s blank fields from the duplicate, moves the duplicate\'s timeline entries to the kept record, then deletes the duplicate.',
    inputSchema: { type: 'object', properties: { keep_id: { type: 'string', description: 'Contact id to keep' }, remove_id: { type: 'string', description: 'Duplicate contact id to delete' } }, required: ['keep_id', 'remove_id'] },
    async run(env, a) {
      if (a.keep_id === a.remove_id) throw new Error('keep_id and remove_id are the same contact.');
      const [k] = await db(env, `contacts?id=eq.${enc(a.keep_id)}&select=*`);
      const [r] = await db(env, `contacts?id=eq.${enc(a.remove_id)}&select=*`);
      if (!k) throw new Error(`No contact ${a.keep_id}.`);
      if (!r) throw new Error(`No contact ${a.remove_id}.`);
      if (k.store_id !== r.store_id) throw new Error('These contacts are at different stores. Merge only duplicates at the same store.');
      const fill = {};
      for (const f of ['title', 'email', 'phone', 'background']) if (!k[f] && r[f]) fill[f] = r[f];
      if (Object.keys(fill).length) await db(env, `contacts?id=eq.${k.id}`, { method: 'PATCH', body: fill });
      await db(env, `timeline?contact_id=eq.${r.id}`, { method: 'PATCH', body: { contact_id: k.id }, prefer: 'return=minimal' });
      await db(env, `contacts?id=eq.${r.id}`, { method: 'DELETE', prefer: 'return=minimal' });
      return { kept: (await db(env, `contacts?id=eq.${k.id}&select=id,name,title,email,phone,background`))[0], deleted: { id: r.id, name: r.name } };
    },
  },
  {
    name: 'delete_contact',
    description: 'Delete a person from a store (for example an empty duplicate). Timeline entries stay on the store. If the person is a duplicate of someone else, use merge_contacts instead.',
    inputSchema: { type: 'object', properties: { contact_id: { type: 'string' } }, required: ['contact_id'] },
    async run(env, a) {
      const r = await db(env, `contacts?id=eq.${enc(a.contact_id)}`, { method: 'DELETE' });
      if (!r?.length) throw new Error(`No contact ${a.contact_id}.`);
      return { deleted: r.map((c) => ({ id: c.id, name: c.name, store_id: c.store_id })) };
    },
  },
  {
    name: 'record_order',
    description: 'Record a Shopify or Faire order (idempotent on channel + order number). Matches the store by store id/slug, customer email, or a name only when exactly one store has that name. Chains and Faire \"NOT PROVIDED\" buyers are never auto-matched: matched_store:false comes back with candidates, so look up the ship-to city (Faire order email / Shopify shippingAddress) and call again with store=<id>. For NOT PROVIDED with no store in that city, use store=faire-buyer-name-not-provided and customer_name \"NOT PROVIDED - City, ST\". Calling again with the same order number re-files it.',
    inputSchema: { type: 'object', properties: {
      channel: { type: 'string', enum: ['shopify', 'faire'] }, order_no: { type: 'string' }, ordered_at: { type: 'string' }, total: { type: 'number' },
      status: { type: 'string' }, customer_name: { type: 'string' }, customer_email: { type: 'string' }, store: { type: 'string', description: 'Store id/slug/name if known' },
      items: { type: 'array', items: { type: 'object' } } }, required: ['channel', 'order_no', 'ordered_at'] },
    async run(env, a) {
      // Name matching is strict here: chains (REI, The UPS Store) and Faire "NOT PROVIDED" buyers share names,
      // so a name only matches when exactly one store has it. Otherwise return candidates and let the caller
      // pick by ship-to city and pass store=<id>.
      let s = null; let candidates = []; let reason = '';
      const notProvided = (v) => /not\s*provided/i.test(String(v || ''));
      const byName = async (name) => {
        if (notProvided(name)) { reason = 'Buyer name is NOT PROVIDED: look up the ship-to city and pass store=<id> (or the faire-buyer-name-not-provided store if none in that city).'; return null; }
        const pat = String(name).trim().replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_').replace(/\*/g, ' ');
        const exact = await db(env, `stores?name=ilike.${enc(pat)}&select=id,name,city,state&limit=10`);
        const like = await db(env, `stores?name=ilike.${enc('%' + pat + '%')}&select=id,name,city,state&limit=10`);
        if (exact.length === 1 && like.length === 1) return exact[0];
        if (!exact.length && like.length === 1) return like[0];
        if (exact.length > 1 || like.length > 1) { candidates = exact.length > 1 ? exact : like; reason = `Several stores share the name "${name}": check the ship-to city and pass store=<id>.`; }
        return null;
      };
      if (a.store) {
        if (/^[0-9a-f-]{36}$/.test(a.store)) s = (await db(env, `stores?id=eq.${a.store}&select=id,name`))[0] || null;
        if (!s) s = (await db(env, `stores?slug=eq.${enc(a.store)}&select=id,name`))[0] || null;
      }
      if (!s && a.customer_email) { /* email beats name: it tells chain locations apart */ const r = await db(env, `stores?email=ilike.${enc(a.customer_email)}&select=id,name&limit=2`); if (r.length === 1) s = r[0];
        if (!s) { const c = await db(env, `contacts?email=ilike.${enc(a.customer_email)}&select=store_id&limit=2`); if (c.length === 1 && c[0].store_id) s = { id: c[0].store_id }; } }
      if (!s && a.store && !/^[0-9a-f-]{36}$/.test(a.store)) s = await byName(a.store);
      if (!s && !candidates.length && a.customer_name) s = await byName(a.customer_name);
      const row = { channel: a.channel, order_no: a.order_no, ordered_at: new Date(a.ordered_at).toISOString(), total: a.total ?? null, status: a.status || null,
        customer_name: a.customer_name || null, customer_email: a.customer_email || null, items: a.items || [], source_id: `${a.channel}:${a.order_no}` };
      if (s?.id) row.store_id = s.id; // unmatched re-sends never wipe a store already set on the order
      if (!s?.id && notProvided(a.customer_name)) delete row.customer_name; // keep a "NOT PROVIDED - City, ST" label already saved
      const r = await db(env, 'orders?on_conflict=source_id', { method: 'POST', body: row, prefer: 'return=representation,resolution=merge-duplicates' });
      return s?.id || r[0]?.store_id ? { order: r[0], matched_store: true, ...(s?.id ? {} : { note: 'Kept the store already on this order.' }) } : { order: r[0], matched_store: false, reason: reason || 'No store matched. Use search_stores or create_store, then call record_order again with store=<id>.', candidates };
    },
  },
  {
    name: 'search_timeline',
    description: 'Full-text search across all notes, emails and messages in every store\'s timeline.',
    inputSchema: { type: 'object', properties: { query: { type: 'string' }, since: { type: 'string', description: 'YYYY-MM-DD' }, limit: { type: 'number' } }, required: ['query'] },
    async run(env, a) {
      return db(env, `timeline?${orIlike(['body', 'subject'], a.query)}${a.since ? `&occurred_at=gte.${a.since}` : ''}&select=id,kind,occurred_at,author,subject,body,store_id,stores(name)&order=occurred_at.desc&limit=${Math.min(a.limit || 25, 100)}`);
    },
  },
  {
    name: 'recent_activity',
    description: 'Latest timeline entries across all stores (what happened lately), optionally since a date or by author.',
    inputSchema: { type: 'object', properties: { since: { type: 'string' }, author: { type: 'string' }, limit: { type: 'number' } } },
    async run(env, a) {
      return db(env, `timeline?select=kind,occurred_at,author,subject,body,internal,store_id,stores(name)${a.since ? `&occurred_at=gte.${a.since}` : ''}${a.author ? `&author=ilike.${enc(a.author)}` : ''}&order=occurred_at.desc&limit=${Math.min(a.limit || 30, 200)}`);
    },
  },
  {
    name: 'get_playbook',
    description: 'Read the outreach playbook: standing rules, priorities, who-does-what. Read it at the start of every outreach run.',
    inputSchema: { type: 'object', properties: {} },
    async run(env) { return db(env, 'playbook?select=heading,body,updated_at&order=sort'); },
  },
  {
    name: 'update_playbook',
    description: 'Replace (or add) one playbook section by heading. Only change the playbook when Bryant asks.',
    inputSchema: { type: 'object', properties: { heading: { type: 'string' }, body: { type: 'string' }, sort: { type: 'number' } }, required: ['heading', 'body'] },
    async run(env, a) { return db(env, 'playbook?on_conflict=heading', { method: 'POST', prefer: 'return=representation,resolution=merge-duplicates', body: { heading: a.heading, body: a.body, ...(a.sort != null ? { sort: a.sort } : {}) } }); },
  },
  {
    name: 'list_handoffs',
    description: 'Handoff notes between Claude chats/threads. Default: open notes addressed to "to" or to all.',
    inputSchema: { type: 'object', properties: { to: { type: 'string', description: 'e.g. daily-tasks, faire-chat, win-backs' }, status: { type: 'string', enum: ['open', 'done', 'any'] }, limit: { type: 'number' } } },
    async run(env, a) {
      const f = ['select=id,slug,created_on,from_who,to_who,topic,note,status,progress_note,store_slugs,done_by,done_on,done_note', 'order=created_on.desc', `limit=${Math.min(a.limit || 50, 200)}`];
      if ((a.status || 'open') !== 'any') f.push(`status=eq.${a.status || 'open'}`);
      if (a.to) f.push(`to_who=in.(${enc(a.to)},all)`);
      return db(env, `handoffs?${f.join('&')}`);
    },
  },
  {
    name: 'add_handoff',
    description: 'Leave a handoff note for another chat/thread (or "all").',
    inputSchema: { type: 'object', properties: { from: { type: 'string' }, to: { type: 'string' }, topic: { type: 'string' }, note: { type: 'string' }, store_slugs: { type: 'array', items: { type: 'string' } } }, required: ['from', 'topic'] },
    async run(env, a) { return db(env, 'handoffs', { method: 'POST', body: { slug: `${today()}-${a.from}-${String(a.topic).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40)}`, from_who: a.from, to_who: a.to || 'all', topic: a.topic, note: a.note || null, store_slugs: a.store_slugs || [], created_on: today() } }); },
  },
  {
    name: 'close_handoff',
    description: 'Mark a handoff note done (or add a progress note while keeping it open).',
    inputSchema: { type: 'object', properties: { id: { type: 'string' }, by: { type: 'string' }, note: { type: 'string' }, keep_open: { type: 'boolean' } }, required: ['id'] },
    async run(env, a) {
      const body = a.keep_open ? { progress_note: a.note || null } : { status: 'done', done_by: a.by || 'claude', done_on: today(), done_note: a.note || null };
      return db(env, `handoffs?id=eq.${a.id}`, { method: 'PATCH', body });
    },
  },
  {
    name: 'record_win',
    description: 'Credit an order to outreach (an order that followed a personal email or Faire message within 60 days; blasts excluded). Feeds the $1,000/month goal.',
    inputSchema: { type: 'object', properties: { store: { type: 'string' }, amount: { type: 'number' }, channel: { type: 'string' }, order_no: { type: 'string' }, won_on: { type: 'string' },
      contact_by: { type: 'string' }, contact_on: { type: 'string' }, contact_via: { type: 'string' }, confidence: { type: 'string', enum: ['counted', 'possible'] }, note: { type: 'string' } }, required: ['store', 'amount'] },
    async run(env, a) {
      const s = await findStore(env, a.store);
      return db(env, 'wins', { method: 'POST', body: { store_id: s.id, store_name: s.name, amount: a.amount, channel: a.channel || s.channel, order_no: a.order_no || null, won_on: a.won_on || today(),
        contact_by: a.contact_by || null, contact_on: a.contact_on || null, contact_via: a.contact_via || null, confidence: a.confidence || 'counted', note: a.note || null } });
    },
  },
  {
    name: 'list_wins',
    description: 'Orders credited to outreach, newest first, with the monthly total.',
    inputSchema: { type: 'object', properties: { since: { type: 'string', description: 'YYYY-MM-DD' } } },
    async run(env, a) {
      const rows = await db(env, `wins?select=won_on,store_name,amount,channel,confidence,contact_by,order_no,note${a.since ? `&won_on=gte.${a.since}` : ''}&order=won_on.desc&limit=500`);
      const byMonth = {}; rows.forEach((w) => { if (w.confidence === 'counted') byMonth[w.won_on.slice(0, 7)] = (byMonth[w.won_on.slice(0, 7)] || 0) + Number(w.amount || 0); });
      return { counted_by_month: byMonth, wins: rows };
    },
  },
];

// ---------- Plain HTTP API (for chats without the connector, e.g. a desktop scheduled task using Chrome) ----------
// GET or POST /api/<MCP_SECRET>/<tool>?arg=value...  (POST may send a JSON body instead). GET /api/<secret>/ lists tools.
async function handleApi(req, env, url) {
  const [, , secret, name] = url.pathname.split('/');
  if (!env.MCP_SECRET || secret !== env.MCP_SECRET) return new Response('Not found', { status: 404 });
  const pretty = (o, status = 200) => new Response(JSON.stringify(o, null, 1), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' } });
  if (!name) return pretty({ usage: 'GET /api/<secret>/<tool>?param=value (arrays as JSON or comma-separated). POST with a JSON body also works.',
    tools: TOOLS.map((t) => ({ name: t.name, description: t.description, params: Object.fromEntries(Object.entries(t.inputSchema.properties || {}).map(([k, v]) => [k, v.type + (t.inputSchema.required?.includes(k) ? ' (required)' : '')])) })) });
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) return pretty({ error: `Unknown tool ${name}` }, 404);
  const props = tool.inputSchema.properties || {};
  let args = {};
  if (req.method === 'POST') { try { args = await req.json(); } catch { return pretty({ error: 'Body must be JSON' }, 400); } }
  for (const [k, raw] of url.searchParams) {
    const t = props[k]?.type; let v = raw;
    if (t === 'number') v = Number(raw);
    else if (t === 'boolean') v = /^(1|true|yes)$/i.test(raw);
    else if (t === 'array' || t === 'object') { try { v = JSON.parse(raw); } catch { v = t === 'array' ? raw.split(',').map((x) => x.trim()).filter(Boolean) : raw; } }
    args[k] = v;
  }
  try { return pretty({ ok: true, result: await tool.run(env, args) }); }
  catch (e) { return pretty({ ok: false, error: String(e.message || e) }, 400); }
}

// ---------- Public wholesale inquiry form ----------
// POST /inquiry: a copy of each application from the wholesale form on stickerart.com/pages/wholesale-purchasing.
// Accepts form fields (name, email, store, phone, address, website, tax_id, store_type, message) as urlencoded/multipart or JSON.
// Shopify-style names (contact[name], contact[Store name], ...) work too. Matches or creates the store, adds the person,
// logs the inquiry on the store timeline and adds a "Reply to wholesale inquiry" task due today.
const INQUIRY_ORIGINS = ['https://stickerart.com', 'https://www.stickerart.com', 'https://stickerartwholesale.com', 'https://www.stickerartwholesale.com', 'https://co-sticker-art.myshopify.com'];
const INQUIRY_ALIASES = {
  name: ['name', 'contact[name]'], email: ['email', 'contact[email]'], store: ['store', 'contact[Store name]'],
  phone: ['phone', 'contact[phone]'], address: ['address', 'contact[Store address]'], city: ['city'], state: ['state'],
  website: ['website', 'contact[Website]'], tax_id: ['tax_id', 'contact[Resale tax ID]'], store_type: ['store_type', 'contact[Store type]'],
  message: ['message', 'contact[body]'], trap: ['company_fax'], back: ['return_to'],
};
async function handleInquiry(req, env, url) {
  const origin = req.headers.get('Origin') || '';
  const cors = { 'Access-Control-Allow-Origin': INQUIRY_ORIGINS.includes(origin) || origin === url.origin ? origin : INQUIRY_ORIGINS[0], 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type', Vary: 'Origin' };
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
  if (req.method !== 'POST') return new Response('Method not allowed', { status: 405, headers: { ...cors, Allow: 'POST' } });
  let raw = {};
  try {
    const ct = req.headers.get('Content-Type') || '';
    if (ct.includes('json')) raw = await req.json();
    else if (ct.includes('form')) for (const [k, v] of await req.formData()) raw[k] = String(v);
    else for (const [k, v] of new URLSearchParams(await req.text())) raw[k] = v;
  } catch { raw = {}; }
  const f = {};
  const used = new Set();
  for (const [key, names] of Object.entries(INQUIRY_ALIASES)) { const n = names.find((x) => raw[x] != null && String(raw[x]).trim() !== ''); if (n) used.add(n); f[key] = n ? String(raw[n]).trim().slice(0, key === 'message' ? 3000 : 300) : ''; }
  // forms with other field labels (e.g. contact[Company], contact[Business name]): guess by label words
  const GUESS = [['store', /store.?name|company|business|shop.?name/i], ['address', /address|street/i], ['city', /\bcity\b/i], ['state', /\bstate\b/i], ['phone', /phone|tel/i],
    ['website', /website|web.?site|instagram|url/i], ['tax_id', /tax|resale|ein|seller/i], ['store_type', /type|kind/i], ['email', /e-?mail/i], ['name', /name/i], ['message', /body|message|comment|note/i]];
  const extra = [];
  for (const [k, v] of Object.entries(raw)) {
    const val = String(v).trim();
    if (used.has(k) || !val || /^(form_type|utf8|contact\[tags\]|g-recaptcha|h-captcha|authenticity_token|company_fax|return_to)/i.test(k)) continue;
    const label = k.replace(/^contact\[(.*)\]$/, '$1');
    const g = GUESS.find(([key, re]) => re.test(label) && !f[key]);
    if (g) { f[g[0]] = val.slice(0, g[0] === 'message' ? 3000 : 300); used.add(k); } else extra.push([label, val.slice(0, 500)]);
  }
  const wantsJson = (req.headers.get('Accept') || '').includes('json');
  const back = /^https:\/\/([a-z0-9-]+\.)*(stickerart\.com|stickerartwholesale\.com|workers\.dev)\//i.test(f.back) ? f.back : 'https://stickerart.com/pages/wholesale-purchasing';
  const done = (ok, error) => wantsJson
    ? new Response(JSON.stringify(ok ? { ok: true } : { ok: false, error }), { status: ok ? 200 : 400, headers: { ...cors, 'Content-Type': 'application/json' } })
    : Response.redirect(`${back.split('#')[0].split('?')[0]}?inquiry=${ok ? 'thanks' : 'error'}#apply`, 303);
  if (f.trap) return done(true); // bot filled the hidden field
  if (!f.store && f.name) f.store = `${f.name} (store name not given)`;
  if (!f.name || !f.store || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(f.email)) return done(false, 'Please include your name, email and store name.');
  try {
    // find the store: same person email, same store email, or same store name
    let store = null;
    const c = await db(env, `contacts?email=ilike.${enc(likeEsc(f.email))}&select=store_id&limit=1`);
    if (c[0]?.store_id) store = (await db(env, `stores?id=eq.${c[0].store_id}&select=*`))[0];
    if (!store) store = (await db(env, `stores?email=ilike.${enc(likeEsc(f.email))}&select=*&limit=1`))[0];
    if (!store) store = (await db(env, `stores?name=ilike.${enc(likeEsc(f.store))}&select=*&limit=1`))[0];
    const day = today();
    if (store) {
      const upd = { tags: [...new Set([...(store.tags || []), 'web inquiry'])], archived_at: null };
      for (const k of ['address', 'city', 'state', 'phone', 'website']) if (!store[k] && f[k]) upd[k] = f[k];
      if (!store.email) upd.email = f.email;
      if (!['ordered'].includes(store.status)) upd.status = 'replied';
      await db(env, `stores?id=eq.${store.id}`, { method: 'PATCH', body: upd });
    } else {
      const base = f.store.toLowerCase().replace(/&/g, 'and').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'store';
      const taken = await db(env, `stores?slug=eq.${enc(base)}&select=id`);
      store = (await db(env, 'stores', { method: 'POST', body: { name: f.store, slug: taken.length ? `${base}-${Date.now().toString(36).slice(-4)}` : base,
        email: f.email, phone: f.phone || null, address: f.address || null, city: f.city || null, state: f.state || null, website: f.website || null,
        channel: 'prospect', status: 'replied', tags: ['web inquiry'], next_follow_up: day,
        background: `Came in through the wholesale page form on ${day}.${f.store_type ? ` Store type: ${f.store_type}.` : ''}` } }))[0];
    }
    const ex = await db(env, `contacts?store_id=eq.${store.id}&email=ilike.${enc(likeEsc(f.email))}&select=id`);
    const person = { name: f.name, email: f.email, ...(f.phone ? { phone: f.phone } : {}) };
    const contact = ex[0] ? (await db(env, `contacts?id=eq.${ex[0].id}`, { method: 'PATCH', body: person }))[0] : (await db(env, 'contacts', { method: 'POST', body: { ...person, store_id: store.id } }))[0];
    const lines = [['Name', f.name], ['Email', f.email], ['Phone', f.phone], ['Store', f.store], ['Address', [f.address, f.city, f.state].filter(Boolean).join(', ')],
      ['Website', f.website], ['Resale tax ID', f.tax_id], ['Store type', f.store_type], ['Message', f.message], ...extra].filter(([, v]) => v).map(([k, v]) => `${k}: ${v}`);
    const sid = `inquiry:${f.email.toLowerCase()}:${day}`;
    await db(env, 'timeline?on_conflict=source_id', { method: 'POST', prefer: 'return=minimal,resolution=ignore-duplicates',
      body: { store_id: store.id, contact_id: contact?.id || null, kind: 'email', subject: 'Wholesale inquiry from the website form', body: lines.join('\n'), occurred_at: new Date().toISOString(), author: f.name, source: 'web-form', source_id: sid } });
    await db(env, 'tasks?on_conflict=source_id', { method: 'POST', prefer: 'return=minimal,resolution=ignore-duplicates',
      body: { store_id: store.id, title: `Reply to wholesale inquiry from ${f.name} (${f.store})`, due_date: day, category: 'Email', source: 'web-form', source_id: sid } });
    return done(true);
  } catch (e) {
    console.log('inquiry error', e.message);
    return done(false, 'Something went wrong. Please email wholesale@stickerart.com.');
  }
}

// ---------- MCP (Streamable HTTP, JSON responses) ----------
async function handleMcp(req, env, url) {
  const secret = url.pathname.split('/')[2] || (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  if (!env.MCP_SECRET || secret !== env.MCP_SECRET) return new Response('Not found', { status: 404 });
  if (req.method === 'GET') return new Response('Method not allowed', { status: 405, headers: { Allow: 'POST' } });
  if (req.method === 'DELETE') return new Response(null, { status: 204 });
  if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
  let msg;
  try { msg = await req.json(); } catch { return json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, 400); }
  const batch = Array.isArray(msg) ? msg : [msg];
  const out = [];
  for (const m of batch) { const r = await handleRpc(env, m); if (r) out.push(r); }
  if (!out.length) return new Response(null, { status: 202 });
  return json(Array.isArray(msg) ? out : out[0]);
}
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'Content-Type': 'application/json' } });

async function handleRpc(env, m) {
  if (m.id === undefined || m.id === null) return null; // notification
  const ok = (result) => ({ jsonrpc: '2.0', id: m.id, result });
  switch (m.method) {
    case 'initialize':
      return ok({ protocolVersion: m.params?.protocolVersion || '2025-06-18', capabilities: { tools: {} }, serverInfo: SERVER_INFO,
        instructions: 'Sticker Art wholesale CRM: stores (retailers), their people, a timeline of notes/emails/calls/Faire messages/orders, tasks and orders. Read a store with get_store before contacting it; log every outreach or reply with log_activity. Start each outreach run with get_playbook and list_handoffs.' });
    case 'ping': return ok({});
    case 'tools/list': return ok({ tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) });
    case 'tools/call': {
      const tool = TOOLS.find((t) => t.name === m.params?.name);
      if (!tool) return { jsonrpc: '2.0', id: m.id, error: { code: -32602, message: 'Unknown tool' } };
      try {
        const r = await tool.run(env, m.params.arguments || {});
        return ok({ content: [{ type: 'text', text: JSON.stringify(r, null, 1) }] });
      } catch (e) {
        return ok({ content: [{ type: 'text', text: String(e.message || e) }], isError: true });
      }
    }
    default: return { jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'Method not found' } };
  }
}
