// My Mate Bill — pay £5, get a text from a "mate" that backs up your story.
//
// No database. With Stripe on, each paid message lives in its Stripe payment's
// metadata until it is sent, then the phone number and text are wiped from it.
// Stripe's payment record is the only thing kept (needed for tax anyway).
// Without Stripe (demo / friends testing) orders live in memory.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');

// --- tiny .env loader (no dependency) ---
try {
  for (const line of fs.readFileSync(path.join(__dirname, '.env'), 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2];
  }
} catch {}

const env = process.env;
const PORT = env.PORT || 3000;
const BASE_URL = (env.BASE_URL || `http://localhost:${PORT}`).replace(/\/$/, '');
const PRICE = Number(env.PRICE_PENCE || 500);
const STRIPE = !!env.STRIPE_SECRET_KEY;
const TWILIO = !!(env.TWILIO_ACCOUNT_SID && env.TWILIO_AUTH_TOKEN);
const ACCESS_CODE = (env.ACCESS_CODE || '').trim();   // stops strangers spending your Twilio credit while testing
const MAX_PER_DAY = Number(env.MAX_PER_DAY || 5);    // per phone number
const SENDER_IS_NAME = (env.TWILIO_SMS_FROM || 'friend').trim().toLowerCase() === 'friend';
const OPERATOR = env.OPERATOR_NAME || 'My Mate Bill';
const CONTACT = env.CONTACT_EMAIL || 'the email address shown on this website';

// UK-friendly phone normalising: 07700 900123 -> +447700900123
function normPhone(p) {
  let s = String(p || '').replace(/[^\d+]/g, '');
  if (s.startsWith('00')) s = '+' + s.slice(2);
  if (s.startsWith('07')) s = '+44' + s.slice(1);
  return /^\+\d{10,15}$/.test(s) ? s : null;
}
const clean = (s, n) => String(s || '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, n);
// SMS sender names: max 11 letters/digits/spaces, at least one letter
function senderName(friend) {
  const s = String(friend || '').replace(/[^A-Za-z0-9 ]/g, '').trim().slice(0, 11).trim();
  return /[A-Za-z]/.test(s) ? s : 'Bill';
}

// --- daily limit per phone (in memory; resets on restart, which is fine) ---
const recent = new Map();
function overLimit(phone) {
  const now = Date.now();
  const list = (recent.get(phone) || []).filter(t => now - t < 864e5);
  recent.set(phone, list);
  return list.length >= MAX_PER_DAY;
}
const countUse = phone => recent.get(phone).push(Date.now());

// --- Twilio send (REST, no SDK) ---
async function sendMessage(o) {
  const sms = o.channel !== 'whatsapp';
  const to = sms ? o.phone : `whatsapp:${o.phone}`;
  const from = sms ? (SENDER_IS_NAME ? senderName(o.friend) : env.TWILIO_SMS_FROM) : `whatsapp:${env.TWILIO_WHATSAPP_FROM}`;
  if (!TWILIO) {
    console.log(`[demo] would send ${o.channel} from "${from}" to ${o.phone}: "${o.text}"`);
    return 'demo';
  }
  const auth = Buffer.from(`${env.TWILIO_ACCOUNT_SID}:${env.TWILIO_AUTH_TOKEN}`).toString('base64');
  const r = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${env.TWILIO_ACCOUNT_SID}/Messages.json`, {
    method: 'POST',
    headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ To: to, From: from, Body: o.text }),
  });
  const j = await r.json();
  if (!r.ok) throw new Error(j.message || 'Twilio error');
  return j.sid;
}

// --- Stripe (REST, no SDK) ---
async function stripe(method, url, params) {
  const r = await fetch(`https://api.stripe.com/v1/${url}`, {
    method,
    headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: params ? new URLSearchParams(params) : undefined,
  });
  const j = await r.json();
  if (!r.ok) throw new Error(j.error?.message || 'Stripe error');
  return j;
}

function verifyStripe(raw, header) {
  if (!env.STRIPE_WEBHOOK_SECRET) return false;
  const parts = Object.fromEntries(String(header || '').split(',').map(p => p.split('=')));
  if (!parts.t || !parts.v1) return false;
  if (Math.abs(Date.now() / 1000 - Number(parts.t)) > 300) return false;
  const sig = crypto.createHmac('sha256', env.STRIPE_WEBHOOK_SECRET).update(`${parts.t}.${raw}`).digest('hex');
  return sig.length === parts.v1.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(parts.v1));
}

// --- scheduling ---
// key: Stripe PaymentIntent id (paid mode) or random id (free mode)
const timers = new Map();
const memOrders = new Map(); // free mode only

function schedule(key, sendAt) {
  if (timers.has(key)) return;
  const wait = Math.max(0, Date.parse(sendAt) - Date.now());
  timers.set(key, setTimeout(() => { timers.delete(key); fire(key); }, Math.min(wait, 2 ** 31 - 1)));
}

const WIPE = { 'metadata[phone]': '', 'metadata[text]': '', 'metadata[friend]': '' };

async function fire(key) {
  if (!STRIPE) {
    const o = memOrders.get(key);
    if (!o) return;
    memOrders.delete(key);
    try { await sendMessage(o); } catch (e) { console.error('send failed', key, e.message); }
    return;
  }
  // paid mode: read the order back from Stripe so a webhook retry can't double-send
  let pi;
  try { pi = await stripe('GET', `payment_intents/${key}`); } catch (e) { console.error('stripe read failed', key, e.message); return; }
  const m = pi.metadata || {};
  if (pi.status !== 'succeeded' || m.mmb !== '1' || m.sent || m.failed) return;
  if (Date.parse(m.sendAt) > Date.now() + 1000) return schedule(key, m.sendAt);
  try {
    await sendMessage(m);
    await stripe('POST', `payment_intents/${key}`, { ...WIPE, 'metadata[sent]': new Date().toISOString() });
  } catch (e) {
    console.error('send failed, refunding', key, e.message);
    try {
      await stripe('POST', 'refunds', { payment_intent: key });
      await stripe('POST', `payment_intents/${key}`, { ...WIPE, 'metadata[failed]': clean(e.message, 200) || 'failed' });
    } catch (e2) { console.error('refund failed', key, e2.message); }
  }
}

// After a restart, pick up any paid messages still waiting (last 8 days).
async function resumeFromStripe() {
  let after = '';
  const since = Math.floor(Date.now() / 1000) - 8 * 86400;
  for (let page = 0; page < 20; page++) {
    const list = await stripe('GET', `payment_intents?limit=100&created[gte]=${since}${after ? `&starting_after=${after}` : ''}`);
    for (const pi of list.data) {
      const m = pi.metadata || {};
      if (pi.status === 'succeeded' && m.mmb === '1' && !m.sent && !m.failed) schedule(pi.id, m.sendAt);
    }
    if (!list.has_more) break;
    after = list.data[list.data.length - 1].id;
  }
}

// --- app ---
const app = express();
app.disable('x-powered-by');

app.post('/api/stripe-webhook', express.raw({ type: 'application/json' }), (req, res) => {
  const raw = req.body.toString('utf8');
  if (!verifyStripe(raw, req.headers['stripe-signature'])) return res.status(400).send('bad signature');
  const ev = JSON.parse(raw);
  const s = ev.data?.object;
  if (ev.type === 'checkout.session.completed' && s?.payment_status === 'paid' && s.payment_intent) {
    fire(s.payment_intent); // reads metadata, sends now or schedules
  }
  res.json({ received: true });
});

app.use(express.json({ limit: '20kb' }));

// Terms and privacy: fill in operator name/email from settings
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
for (const page of ['terms', 'privacy']) {
  const tpl = fs.readFileSync(path.join(__dirname, 'pages', `${page}.html`), 'utf8');
  const html = tpl.replaceAll('{{OPERATOR}}', esc(OPERATOR)).replaceAll('{{EMAIL}}', esc(CONTACT));
  app.get([`/${page}`, `/${page}.html`], (_req, res) => res.type('html').send(html));
}

app.use(express.static(path.join(__dirname, 'public')));

app.get('/api/config', (_req, res) => res.json({
  price: PRICE, free: !STRIPE, liveSending: TWILIO, needsCode: !!ACCESS_CODE, senderIsName: SENDER_IS_NAME,
}));

app.post('/api/orders', async (req, res) => {
  const b = req.body || {};
  if (ACCESS_CODE && String(b.code || '').trim().toLowerCase() !== ACCESS_CODE.toLowerCase())
    return res.status(403).json({ error: 'Wrong access code. Bill only texts people he knows.' });
  if (b.agree !== true) return res.status(400).json({ error: 'Tick the box to confirm the small print first.' });
  const phone = normPhone(b.phone);
  const text = clean(b.text, 480);
  const friend = clean(b.friend, 11) || 'Bill';
  if (!phone) return res.status(400).json({ error: "That phone number doesn't look right. Bill can't text it." });
  if (!text) return res.status(400).json({ error: 'Bill needs something to say.' });
  const sendAt = b.sendAt && !isNaN(Date.parse(b.sendAt)) ? new Date(b.sendAt) : new Date();
  if (sendAt - Date.now() > 7 * 864e5) return res.status(400).json({ error: "Bill doesn't plan more than a week ahead." });
  if (overLimit(phone)) return res.status(429).json({ error: `That's ${MAX_PER_DAY} alibis in a day. Bill is starting to worry about you.` });

  const order = { phone, friend, text, channel: b.channel === 'whatsapp' ? 'whatsapp' : 'sms', sendAt: sendAt.toISOString() };

  if (!STRIPE) {
    countUse(phone);
    const id = crypto.randomBytes(8).toString('hex');
    memOrders.set(id, order);
    schedule(id, order.sendAt);
    return res.json({ free: true, sendAt: order.sendAt });
  }

  try {
    const email = clean(b.email, 120);
    const params = {
      mode: 'payment',
      'line_items[0][quantity]': '1',
      'line_items[0][price_data][currency]': 'gbp',
      'line_items[0][price_data][unit_amount]': String(PRICE),
      'line_items[0][price_data][product_data][name]': `A text from ${friend}`,
      'payment_intent_data[metadata][mmb]': '1',
      'payment_intent_data[metadata][phone]': order.phone,
      'payment_intent_data[metadata][friend]': order.friend,
      'payment_intent_data[metadata][text]': order.text,
      'payment_intent_data[metadata][channel]': order.channel,
      'payment_intent_data[metadata][sendAt]': order.sendAt,
      success_url: `${BASE_URL}/?paid=1`,
      cancel_url: `${BASE_URL}/?cancelled=1`,
    };
    if (/^\S+@\S+\.\S+$/.test(email)) params.customer_email = email;
    const s = await stripe('POST', 'checkout/sessions', params);
    countUse(phone);
    res.json({ checkoutUrl: s.url });
  } catch (e) {
    console.error('checkout failed', e.message);
    res.status(502).json({ error: "Couldn't reach the payment page. Try again in a minute." });
  }
});

app.listen(PORT, () => {
  console.log(`My Mate Bill on ${BASE_URL} ${STRIPE ? '(taking payments)' : '(free mode)'} ${TWILIO ? '(sending texts)' : '(demo sending)'}`);
  if (STRIPE) resumeFromStripe().catch(e => console.error('resume failed', e.message));
});
