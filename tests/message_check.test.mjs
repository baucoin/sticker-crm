// node --test tests/*.test.mjs
// The failing emails are real December 2026 mistakes with names and addresses changed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { checkEmail, fingerprint } from '../src/message_check.js';

const DAY = '2026-12-23';
const BLOCK = '<p>There are two ways to order:</p><p><b>1. Buy direct</b> from our <b>WHOLESALE</b> site: <a href="https://www.stickerartwholesale.com" target="_blank">www.stickerartwholesale.com</a><br><b>PASSWORD</b> to open website: <i>durango</i></p><p><b>2. Buy through FAIRE:</b> <a href="https://stickerart.faire.com">stickerart.faire.com</a></p>';
const IMG = '<p><img src="cid:att0" alt="Winter Mountains wrap" width="500"></p>';
const GOOGLE = 'https://www.google.com/url?q=https://www.stickerartwholesale.com&amp;source=gmail&amp;sa=E';
const shop = (o = {}) => ({ name: 'Pine Street Outfitters', city: 'Boulder', channel: 'direct', status: 'contacted', last_contact: '2026-10-01', emails: ['pat.lee@example.com'], contact_names: ['Pat Lee'], orders: [{ channel: 'shopify', total: 200, ordered_at: '2025-05-01' }], ...o });
const lead = (o = {}) => shop({ channel: 'prospect', orders: [], last_contact: null, emails: ['books@example.com'], contact_names: [], ...o });
const intro = '<p>Hey Pat -</p><p>Hope things are good on Pearl Street! It&#39;s been a while since that Boulder order. Our new Winter Mountains wrap is in and proving quite popular, pic below.</p>';
const good = { kind: 'checkin', to: 'pat.lee@example.com', subject: 'new winter wrap', html: `<div dir="ltr">${intro}${BLOCK}${IMG}<p>- Bryant</p></div>`,
  voice: { opening: 'Hope things are good on Pearl Street!', personal: "It's been a while since that Boulder order", ask: 'There are two ways to order' } };
const cold = { kind: 'cold', to: 'books@example.com', subject: 'low minimums / stickers + bottle wraps',
  html: '<p>Hey there, it&#39;s Bryant from Sticker Art.</p><p>We make screen printed nature stickers and water bottle wraps. They&#39;re a lot thicker than regular vinyl. Truly dishwasher safe.</p><p>No opening order minimums.</p><p>Happy to drop a few samples in the mail so you can see them in person.</p><p>There are two ways to order:</p><p><b>Buy direct</b><br><a href="https://stickerartwholesale.com">stickerartwholesale.com</a><br>Password: durango</p><p><b>Buy through Faire</b><br><a href="https://stickerart.faire.com">stickerart.faire.com</a></p><img src="cid:a" alt="wrap"><p>- Bryant<br><a href="mailto:wholesale@stickerart.com">wholesale@stickerart.com</a></p>',
  voice: { opening: "Hey there, it's Bryant from Sticker Art.", ask: 'Happy to drop a few samples in the mail' } };
const fails = (m, s, re) => { const r = checkEmail(m, s, DAY); assert.equal(r.pass, false); assert.ok(r.fix.some((f) => re.test(f)), `expected ${re}, got: ${r.fix.join(' | ')}`); };
const passes = (m, s) => assert.deepEqual(checkEmail(m, s, DAY).fix, []);

test('good emails pass', () => { passes(good, shop()); passes(cold, lead()); });
test('12/7 dropped dot in the address', () => fails({ ...good, to: 'patlee@example.com' }, shop(), /CRM has pat\.lee@/));
test('unknown address', () => fails({ ...good, to: 'someone@else.com' }, shop(), /not an address on this store/));
test('12/8 google redirect behind a link', () => fails({ ...good, html: good.html.replace('https://www.stickerartwholesale.com', GOOGLE) }, shop(), /google\.com redirect/));
test('12/7 raw redirect and a period after durango', () => {
  const html = `<div>Morning Pat - the wrap is in.<br><br>Same wholesale site and password: ${GOOGLE} // durango.<br><br>Bryant</div>`;
  fails({ ...good, html }, shop(), /raw google/); fails({ ...good, html }, shop(), /Nothing may follow "durango"/);
});
test('redirects in the quoted older email are ignored', () => passes({ ...good, html: `${good.html}<div class="gmail_extra"><blockquote class="gmail_quote"><a href="${GOOGLE}">x</a><p>- Bryant</p></blockquote></div>` }, shop()));
test('link text and address disagree', () => fails({ ...good, html: good.html.replace('https://stickerart.faire.com', 'https://stickerart.com') }, shop(), /shows stickerart\.faire\.com but opens stickerart\.com/));
test('12/8 pictures above the links, signed twice', () => {
  const html = `${intro}${IMG}${BLOCK}<div>- Bryant</div><p>- Bryant</p>`;
  fails({ ...good, html }, shop(), /above the pictures/); fails({ ...good, html }, shop(), /Signed 2 times/);
});
test('12/8 repeated pitch to a store that already buys', () => fails({ ...good, html: good.html.replace('pic below.', 'pic below. Truly dishwasher safe.') }, shop(), /already knows the product/));
test('12/10 Tammy', () => fails({ ...good, html: good.html.replace('Hope things', "Since Tammy isn't repping us anymore, hope things") }, shop(), /Tammy/));
test('12/1 just following up', () => fails({ ...good, html: good.html.replace('Hope things', 'Just following up, hope things') }, shop(), /following/i));
test('12/1 stale winter wrap news', () => fails({ ...good, html: good.html.replace('is in and proving quite popular', 'is on pre-order') }, shop(), /Old news/));
test('12/7 boot photo', () => fails({ ...good, attachments: ['Hiking-Makes-Me-Happy-Boot.jpg'] }, shop(), /Boot/));
test('12/7 cold email without the no-minimums line', () => fails({ ...cold, html: cold.html.replace('No opening order minimums.', '') }, lead(), /minimums/));
test('promised photo missing', () => fails({ ...good, html: good.html.replace(IMG, '') }, shop(), /promises a photo/));
test('contacted too recently', () => { passes({ ...good, bryant_ok: 'send it' }, shop({ last_contact: '2026-11-26' })); fails(good, shop({ last_contact: '2026-12-09' }), /14 days ago/); passes({ ...cold, kind: 'cold-followup', html: cold.html.replace('Truly dishwasher safe.', '') }, lead({ last_contact: '2026-12-16' })); });
test('holds', () => {
  fails(good, shop({ city: 'Pagosa Springs' }), /Pagosa/); fails(good, shop({ city: 'Durango' }), /Durango/); fails(good, shop({ holdout: true }), /holdout/); fails(good, shop({ pause_until: '2027-01-05' }), /paused/);
  assert.equal(checkEmail(good, shop({ city: 'Pagosa Springs', last_contact: null }), '2027-02-01').pass, true);
});
test('key accounts need Bryant', () => { fails(good, shop({ name: 'REI (Denver)' }), /Bryant's OK/); fails(good, shop({ key_account: true }), /Bryant's OK/); passes({ ...good, bryant_ok: 'looks good, send it' }, shop({ key_account: true })); });
test('Faire stores are never pointed to the direct site', () => {
  fails(good, shop({ channel: 'faire' }), /buys on Faire/);
  fails(good, shop({ channel: 'both', orders: [{ channel: 'faire', total: 90, ordered_at: '2026-06-01' }, { channel: 'shopify', total: 90, ordered_at: '2024-06-01' }] }), /buys on Faire/);
});
test('voice review must quote real lines', () => { fails({ ...good, voice: undefined }, shop(), /Voice review/); fails({ ...good, voice: { ...good.voice, personal: 'I love your store so much' } }, shop(), /not a line in this email/); });
test('short order replies are left alone', () => passes({ kind: 'order', to: 'pat.lee@example.com', html: '<div>Hi Pat - tracking below, let me know if you need anything else!</div><div>PO 1 - Tracking: 1Z</div><div>Thanks!</div><div>Bryant</div>' }, shop({ last_contact: DAY })));
test('fingerprint ignores formatting but not wording', () => { assert.equal(fingerprint('<p>Hey  Pat</p>'), fingerprint('<div>Hey <b>Pat</b></div>')); assert.notEqual(fingerprint('<p>Hey Pat</p>'), fingerprint('<p>Hey Pam</p>')); });
