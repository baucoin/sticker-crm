// Pre-send check for outreach emails: the clear-cut rules, in code. Pure functions, no database or network.
// Voice stays a judgment call, but the reviewer has to quote the lines it relied on and the quotes must be in the email.
//
// checkEmail({ kind, to, subject, html, attachments, voice, bryant_ok }, store, today) -> { pass, fix, look, ... }
//   fix  = must be corrected before sending (any item means pass: false)
//   look = worth a second look, does not block

export const KINDS = {
  cold: 'first email to a store that has never ordered',
  'cold-followup': 'next email to a store that never answered or ordered',
  checkin: 'reorder or win-back email to a store that has ordered',
  'after-call': 'email following a call with the store',
  reply: 'answer to an email the store sent',
  order: 'thank-you, invoice, tracking or other order business',
};
const OUTREACH = ['cold', 'cold-followup', 'checkin'];
const MIN_GAP_DAYS = 28, COLD_FOLLOWUP_GAP_DAYS = 6;

// Accounts whose emails always need Bryant's OK, on top of the store's own key_account flag
const BRYANT_ONLY = /\b(REI|WH ?Smith|Marshall Retail|Eastern National|Delaware North|Aramark|Xanterra|Liberty Mountain)\b/i;
const TOWN_HOLDS = [
  { city: /^durango$/i, except: /san juan mountains association/i, why: 'Durango stores are not contacted' },
  { city: /^pagosa springs$/i, until: '2027-02-01', why: 'Pagosa Springs is on hold until Feb 1' },
];

const BANNED = [
  [/\btammy\b/i, 'never mention Tammy'],
  [/\bworldwide\b/i, 'never mention Worldwide'],
  [/\bjust (following|checking|circling|wanted|touching)\b/i, 'no "just following up" style openers'],
  [/\b(following up|circling back|touching base)\b/i, 'be direct or use a real hook, not "following up"'],
  [/\b(I'm|I am) reaching out\b|\bmy name is\b/i, 'open with the point or a hook'],
  [/\bholler\b/i, 'say "Hit me up..."'],
  [/\b(hot take|utiliz\w+|leverag\w+|procur\w+|exceptional|merchandise)\b/i, 'not a word Bryant uses'],
  [/\bski (designs?|stickers?|wraps?)\b/i, 'say mountain or winter designs'],
  [/\bprinted (locally|in (durango|colorado))\b/i, 'stickers are not printed in Colorado; say "printed in the USA"'],
];
const PITCH = /\bscreen[- ]?print\w*|\bdishwasher|\bthick(er)?\b/i;
const PLACEHOLDER = /\{\{.*?\}\}|\[(first ?name|name|store|city|photo|image|insert)[^\]]*\]|\bTODO\b|\bXXX\b/i;

const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', nbsp: ' ', rsquo: "'", lsquo: "'", ldquo: '"', rdquo: '"', mdash: '\u2014', ndash: '\u2013', hellip: '...' };
const decode = (s) => s.replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16))).replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(+d)).replace(/&([a-z]+);/gi, (m, n) => ENT[n.toLowerCase()] ?? m);

// Only the new part of the email: everything above the quoted earlier messages
export function ownHtml(html) {
  const at = String(html).search(/<(div|blockquote)[^>]*class="?[^">]*gmail_(extra|quote)|<blockquote/i);
  return at < 0 ? String(html) : html.slice(0, at);
}
export function toText(html) {
  return decode(String(html).replace(/<(style|script)[\s\S]*?<\/\1>/gi, '').replace(/\s*\n\s*/g, ' ').replace(/<br\s*\/?>|<\/(p|div|li|h\d|tr)>/gi, '\n').replace(/<[^>]+>/g, ''))
    .replace(/[\u2018\u2019]/g, "'").replace(/[\u201c\u201d]/g, '"').replace(/[^\S\n]+/g, ' ').split('\n').map((l) => l.trim()).join('\n').replace(/\n{3,}/g, '\n\n').trim();
}
const attr = (tag, name) => decode((tag.match(new RegExp(`\\b${name}\\s*=\\s*("([^"]*)"|'([^']*)')`, 'i')) || []).slice(2).find((x) => x != null) || '');
export function links(html) {
  return [...html.matchAll(/<a\b[^>]*>([\s\S]*?)<\/a>/gi)].map((m) => ({ href: attr(m[0].slice(0, m[0].indexOf('>') + 1), 'href'), text: toText(m[1]), at: m.index }));
}
const images = (html) => [...html.matchAll(/<img\b[^>]*>/gi)].map((m) => ({ alt: attr(m[0], 'alt'), src: attr(m[0], 'src'), at: m.index }));
const host = (u) => { try { return new URL(/^[a-z]+:/i.test(u) ? u : `https://${u}`).hostname.replace(/^www\./, ''); } catch { return ''; } };
const letters = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
const dotless = (e) => { const [u, d] = e.split('@'); return `${u.replace(/\./g, '')}@${d}`; };
const daysBetween = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 864e5);
export const addresses = (v) => (Array.isArray(v) ? v : String(v || '').split(/[,;]/)).map((x) => (String(x).match(/<([^>]+)>/)?.[1] || String(x)).trim().toLowerCase()).filter(Boolean);

// A fingerprint of the wording that ignores spacing and formatting, so the sent copy can be matched to what was checked
export const fingerprint = (htmlOrText) => {
  const s = letters(toText(ownHtml(htmlOrText)));
  let h = 5381n; for (const c of s) h = (h * 33n + BigInt(c.charCodeAt(0))) & 0xffffffffffffffffn;
  return h.toString(16);
};

export function checkEmail(m, store, today) {
  const fix = [], look = [];
  if (!KINDS[m.kind]) throw new Error(`kind must be one of: ${Object.keys(KINDS).join(', ')}`);
  if (!m.html || !/<(p|div|br|a)\b/i.test(m.html)) throw new Error('html is required: pass the HTML body of the draft as Gmail has it, not plain text.');
  const html = ownHtml(m.html), text = toText(html), lines = text.split('\n').filter(Boolean);
  const as = links(html), imgs = images(html), outreach = OUTREACH.includes(m.kind);
  const paid = (store.orders || []).filter((o) => Number(o.total) > 0).sort((a, b) => String(b.ordered_at).localeCompare(String(a.ordered_at)));
  const faireOwned = store.channel === 'faire' || (store.channel === 'both' && paid[0]?.channel === 'faire');

  // --- who it goes to ---
  const known = (store.emails || []).map((e) => e.toLowerCase());
  const to = addresses(m.to);
  if (!to.length) fix.push('No recipient.');
  for (const e of to) {
    if (known.includes(e)) continue;
    const near = known.find((k) => dotless(k) === dotless(e));
    fix.push(near ? `${e} is missing or has extra dots: the CRM has ${near}.` : `${e} is not an address on this store in the CRM. Confirm it from a real email header or the store's site, then add_contact.`);
  }
  const hello = lines[0]?.match(/^(?:hey|hi|hello|morning|afternoon|good morning|good afternoon)\s+([A-Z][a-z]+)/)?.[1];
  const names = (store.contact_names || []).join(' ').toLowerCase();
  if (hello && !/^(there|all|team|everyone|folks|again)$/i.test(hello) && !new RegExp(`\\b${hello.toLowerCase()}\\b`).test(names)) look.push(`Greets "${hello}", who is not a contact on this store in the CRM.`);

  // --- may we email them now ---
  if ((store.key_account || BRYANT_ONLY.test(store.name)) && !m.bryant_ok) fix.push('Key account: needs Bryant\'s OK on this exact email (pass bryant_ok with his words).');
  if (store.status === 'skip') fix.push('Store is marked skip.');
  if (outreach) {
    if (store.holdout) fix.push('Store is a holdout: no outreach.');
    if (store.pause_until && store.pause_until > today) fix.push(`Store is paused until ${store.pause_until}.`);
    for (const h of TOWN_HOLDS) if (h.city.test(store.city || '') && !h.except?.test(store.name) && !(h.until && today >= h.until)) fix.push(`${h.why}.`);
    const gap = m.kind === 'cold-followup' ? COLD_FOLLOWUP_GAP_DAYS : MIN_GAP_DAYS;
    const since = store.last_contact ? daysBetween(store.last_contact, today) : null;
    // Bryant can choose to write sooner; nobody else can
    if (since != null && since < gap) (m.bryant_ok ? look : fix).push(`Last contacted ${since} day${since === 1 ? '' : 's'} ago (${store.last_contact}); wait at least ${gap}.`);
    if (m.kind.startsWith('cold') && paid.length) fix.push('This store has ordered before, so it is not a cold email. Use kind checkin.');
    if (m.kind === 'checkin' && !paid.length) look.push('No paid order on record for this store. Is it really a check-in?');
  }

  // --- links ---
  for (const a of as) {
    if (/google\.[a-z.]+\/url\?/i.test(a.href)) { fix.push(`Link "${a.text}" goes through a google.com redirect. Swap it for the direct address in Gmail.`); continue; }
    if (/^mailto:/i.test(a.href)) continue;
    if (!host(a.href)) { fix.push(`Link "${a.text}" has no working address.`); continue; }
    if (/^(https?:\/\/)?(www\.)?[a-z0-9-]+(\.[a-z0-9-]+)+(\/\S*)?$/i.test(a.text) && host(a.text) !== host(a.href)) fix.push(`Link shows ${a.text} but opens ${host(a.href)}.`);
  }
  if (/google\.[a-z.]+\/url\?/i.test(text)) fix.push('A raw google.com redirect address is showing in the text.');
  const target = (a) => { const g = a.href.match(/google\.[a-z.]+\/url\?.*?q=([^&]+)/i); let h = g ? g[1] : a.href; try { h = decodeURIComponent(h); } catch { /* keep as is */ } return host(h); };
  const direct = as.filter((a) => target(a) === 'stickerartwholesale.com'), faire = as.filter((a) => target(a) === 'stickerart.faire.com');
  const order = [...direct, ...faire];
  if (outreach && !order.length) fix.push('No clickable order link.');
  if (faireOwned && (direct.length || /stickerartwholesale\.com|\b(OCT|STICKER)10\b/i.test(text))) fix.push('This store buys on Faire: point it to stickerart.faire.com only, with no direct site or direct code.');
  if (direct.length && !/password/i.test(text)) fix.push('The wholesale site is linked without the password line.');
  for (const l of lines) if (/password/i.test(l) && /durango/i.test(l) && !/durango$/i.test(l)) fix.push('Nothing may follow "durango" on the password line, not even a period.');
  if (order.length && imgs.length && Math.min(...imgs.map((i) => i.at)) < Math.max(...order.map((a) => a.at))) fix.push('Order links must be above the pictures.');

  // --- wording ---
  for (const [re, why] of BANNED) { const hit = (`${m.subject || ''}\n${text}`).match(re); if (hit) fix.push(`"${hit[0]}": ${why}.`); }
  if (PLACEHOLDER.test(text)) fix.push(`Unfilled placeholder: ${text.match(PLACEHOLDER)[0]}`);
  if (outreach && /\$\s?\d/.test(text)) fix.push('No prices in outreach emails.');
  if (/winter mountains?/i.test(text) && /pre-?order|(ships|lands|arrives) (early|next|in) /i.test(text) && today > '2026-11-30') fix.push('Old news: the Winter Mountains wrap is in stock, not on pre-order.');
  const signs = lines.filter((l) => /^[-\u2013\u2014]?\s*Bryant( AuCoin)?$/i.test(l)).length;
  if (signs !== 1) fix.push(signs ? `Signed ${signs} times; sign off once.` : 'No "Bryant" sign-off on its own line.');
  if (m.kind === 'cold') {
    if (!/screen[- ]?print/i.test(text)) fix.push('A first email mentions screen printing.');
    if (!/(^|[.!?]\s+|\n)(they're |they are )?truly dishwasher safe\.(\s|$)/i.test(text)) fix.push('"Truly dishwasher safe." must stand as its own sentence in a first email.');
    if (!/no opening order minimums?/i.test(text)) fix.push('A first email says "No opening order minimums."');
    if (!faire.length || !direct.length) fix.push('A first email gives both ways to order (direct and Faire).');
  } else if ((paid.length || store.known) && m.kind !== 'reply' && PITCH.test(text)) fix.push(`"${text.match(PITCH)[0]}": this store already knows the product, so leave out the screen-printed / dishwasher safe / thicker pitch.`);
  const own = text.replace(/\n/g, ' ').match(/\bjust\b/gi); if (own) look.push('Uses "just". Cut it if it is filler.');
  if (/\bwhen(ever)? you're ready to (order|buy)\b/i.test(text)) look.push('"When you\'re ready to order" assumes a sale. Make it their choice ("If you think they\'d be a good fit...").');
  const words = text.split(/\s+/).length; if (outreach && words > 170) look.push(`${words} words. Can anything be cut?`);

  // --- pictures ---
  const files = [...(m.attachments || []), ...imgs.map((i) => i.alt)].filter(Boolean);
  if (files.some((f) => /\bboot\b|hiking[-_ ]makes[-_ ]me[-_ ]happy/i.test(String(f).replace(/[-_.]/g, ' ')))) fix.push('Leave the Hiking Boot out of email photos.');
  if (/\b(pics?|photos?|pictures?) (is |are )?(below|attached)\b/i.test(text) && !imgs.length && !(m.attachments || []).length) fix.push('The email promises a photo but has none.');

  // --- voice: judged by the writer against the bryant-voice skill, with quotes that must really be in the email ---
  const v = m.voice || {}, body = letters(text);
  const need = { opening: 'the opening line and why it earns the next one', ask: 'the one clear next step' };
  if (m.kind === 'checkin' || m.kind === 'after-call') need.personal = 'the line that could only be written to this store';
  if (outreach || m.kind === 'after-call') for (const [k, what] of Object.entries(need)) {
    const q = letters(v[k]);
    if (!q) fix.push(`Voice review: quote ${what} (voice.${k}).`);
    else if (q.length < 8 || !body.includes(q)) fix.push(`Voice review: voice.${k} is not a line in this email.`);
  }
  return { pass: !fix.length, fix, look, words, fingerprint: fingerprint(m.html) };
}
