// My Mate Bill — pay £5, get a text from a "mate" that backs up your story.
// Zero-key demo mode: if Stripe/Twilio keys are missing, payment is skipped and
// messages are logged instead of sent.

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
const BASE_URL = env.BASE_URL || `http://localhost:${PORT}`;
const PRICE = Number(env.PRICE_PENCE || 500);
const STRIPE = !!env.STRIPE_SECRET_KEY;
const TWILIO = !!(env.TWILIO_ACCOUNT_SID && env.TWILIO_AUTH_TOKEN);
const ACCESS_CODE = (env.ACCESS_CODE || '').trim();      // stops strangers spending your Twilio credit
const MAX_PER_DAY = Number(env.MAX_PER_DAY || 5);       // per phone number

// --- JSON file store: users + orders ---
const DB_FILE = path.join(__dirname, 'data.json');
let db = { users: {}, orders: {} };
try { db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); } catch {}
const save = () => fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2));

// UK-friendly phone normalising: 07700 900123 -> +447700900123
function normPhone(p) {
  let s = String(p || '').replace(/[^\d+]/g, '');
  if (s.startsWith('00')) s = '+' + s.slice(2);
  if (s.startsWith('07')) s = '+44' + s.slice(1);
  return /^\+\d{10,15}$/.test(s) ? s : null;
}

const clean = (s, n) => String(s || '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, n);

// --- Twilio send (REST, no SDK) ---
async function sendMessage(order) {
  const to = order.channel === 'whatsapp' ? `whatsapp:${order.phone}` : order.phone;
  const from = order.channel === 'whatsapp' ? `whatsapp:${env.TWILIO_WHATSAPP_FROM}` : env.TWILIO_SMS_FROM;
  if (!TWILIO) {
    console.log(`[demo] would send ${order.channel} to ${order.phone}: "${order.text}"`);
    return { demo: true };
  }
  const auth = Buffer.from(`${env.TWILIO_ACCOUNT_SID}:${env.TWILIO_AUTH_TOKEN}`).toString('base64');
  const r = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${env.TWILIO_ACCOUNT_SID}/Messages.json`, {
    method: 'POST',
    headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ To: to, From: from, Body: order.text }),
  });
  const j = await r.json();
  if (!r.ok) throw new Error(j.message || 'Twilio error');
  return { sid: j.sid };
}

// --- scheduling (survives restarts: pending jobs reloaded on boot) ---
const timers = {};
function schedule(order) {
  clearTimeout(timers[order.id]);
  const wait = Math.max(0, new Date(order.sendAt).getTime() - Date.now());
  timers[order.id] = setTimeout(() => dispatch(order.id), Math.min(wait, 2 ** 31 - 1));
}
async function dispatch(id) {
  const o = db.orders[id];
  if (!o || o.status !== 'paid') return;
  if (new Date(o.sendAt) > Date.now()) return schedule(o);
  try {
    const r = await sendMessage(o);
    o.status = 'sent'; o.sentAt = new Date().toISOString(); o.twilio = r;
  } catch (e) {
    o.status = 'failed'; o.error = e.message;
    console.error('send failed', id, e.message);
  }
  save();
}
for (const o of Object.values(db.orders)) if (o.status === 'paid') schedule(o);

function markPaid(id) {
  const o = db.orders[id];
  if (!o || o.status !== 'pending') return;
  o.status = 'paid'; o.paidAt = new Date().toISOString();
  save(); schedule(o);
}

// --- Stripe (REST, no SDK) ---
async function stripeCheckout(order) {
  const body = new URLSearchParams({
    mode: 'payment',
    'line_items[0][quantity]': '1',
    'line_items[0][price_data][currency]': 'gbp',
    'line_items[0][price_data][unit_amount]': String(PRICE),
    'line_items[0][price_data][product_data][name]': `A text from ${order.friend}`,
    'metadata[orderId]': order.id,
    customer_email: order.email || '',
    success_url: `${BASE_URL}/?paid=${order.id}`,
    cancel_url: `${BASE_URL}/?cancelled=1`,
  });
  if (!order.email) body.delete('customer_email');
  const r = await fetch('https://api.stripe.com/v1/checkout/sessions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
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

// --- app ---
const app = express();

app.post('/api/stripe-webhook', express.raw({ type: 'application/json' }), (req, res) => {
  const raw = req.body.toString('utf8');
  if (!verifyStripe(raw, req.headers['stripe-signature'])) return res.status(400).send('bad signature');
  const ev = JSON.parse(raw);
  if (ev.type === 'checkout.session.completed' && ev.data.object.payment_status === 'paid') {
    markPaid(ev.data.object.metadata?.orderId);
  }
  res.json({ received: true });
});

app.use(express.json({ limit: '20kb' }));
app.use(express.static(path.join(__dirname, 'public')));

app.get('/api/config', (_req, res) => res.json({ price: PRICE, free: !STRIPE, liveSending: TWILIO, needsCode: !!ACCESS_CODE }));

app.post('/api/orders', async (req, res) => {
  const b = req.body || {};
  if (ACCESS_CODE && String(b.code || '').trim().toLowerCase() !== ACCESS_CODE.toLowerCase())
    return res.status(403).json({ error: "Wrong access code. Bill only texts people he knows." });
  const phone = normPhone(b.phone);
  const text = clean(b.text, 480);
  const friend = clean(b.friend, 30) || 'Bill';
  if (!phone) return res.status(400).json({ error: "That phone number doesn't look right. Bill can't text it." });
  if (!text) return res.status(400).json({ error: 'Bill needs something to say.' });
  const sendAt = b.sendAt && !isNaN(Date.parse(b.sendAt)) ? new Date(b.sendAt) : new Date();
  if (sendAt - Date.now() > 7 * 864e5) return res.status(400).json({ error: "Bill doesn't plan more than a week ahead." });

  const today = Object.values(db.orders).filter(o => o.phone === phone && Date.now() - Date.parse(o.createdAt) < 864e5).length;
  if (today >= MAX_PER_DAY) return res.status(429).json({ error: `That's ${MAX_PER_DAY} alibis in a day. Bill is starting to worry about you.` });

  // "sign up": users keyed by phone
  const user = db.users[phone] || (db.users[phone] = { phone, createdAt: new Date().toISOString(), uses: 0 });
  user.name = clean(b.name, 60) || user.name;
  user.email = clean(b.email, 120) || user.email;
  user.uses++;

  const order = {
    id: crypto.randomBytes(8).toString('hex'),
    phone, friend, text,
    channel: b.channel === 'whatsapp' ? 'whatsapp' : 'sms',
    email: user.email, sendAt: sendAt.toISOString(),
    status: 'pending', createdAt: new Date().toISOString(),
  };
  db.orders[order.id] = order;
  save();

  if (!STRIPE) { markPaid(order.id); return res.json({ id: order.id, demo: true, sendAt: order.sendAt }); }
  try {
    const s = await stripeCheckout(order);
    res.json({ id: order.id, checkoutUrl: s.url });
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
});

app.get('/api/orders/:id', (req, res) => {
  const o = db.orders[req.params.id];
  if (!o) return res.status(404).json({ error: 'not found' });
  res.json({ status: o.status, sendAt: o.sendAt, friend: o.friend, channel: o.channel });
});

app.listen(PORT, () => console.log(`My Mate Bill on ${BASE_URL} ${STRIPE ? '' : '(demo payments)'} ${TWILIO ? '' : '(demo sending)'}`));
