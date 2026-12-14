# My Mate Bill

Your alibi, by text. £5 a go.

Pick an excuse, name the real people you were with, and your "mate" texts (or WhatsApps) your phone something like:

> Great seeing you mate. Shame the boxing lasted so long — hope you didn't get in trouble!

## Run it

```
npm install
cp .env.example .env   # leave keys blank for demo mode
npm start              # http://localhost:3000
```

Demo mode (no keys): no payment is taken and messages are printed to the console instead of sent.

## Put it online for friends (free, real texts)

1. Get a Twilio account and a UK number that can send SMS.
2. On [Render](https://render.com): **New > Blueprint**, pick this repo. It reads `render.yaml`.
3. Fill in the settings it asks for:
   - `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_SMS_FROM` (from Twilio)
   - `ACCESS_CODE` — any word; give it to your friends with the link. Stops strangers spending your Twilio credit.
   - `BASE_URL` — the address Render gives you, e.g. `https://my-mate-bill.onrender.com`
   - Leave the Stripe ones empty: no payment, the button says "free while testing".
4. Send friends the address and the code. Each phone can send `MAX_PER_DAY` (default 5) a day.

Note: `data.json` is wiped whenever Render redeploys. Fine for testing; use a database before charging people.

## Going live (taking the £5)

1. **Stripe** (the £5): set `STRIPE_SECRET_KEY`. Add a webhook to `https://YOUR-DOMAIN/api/stripe-webhook`
   for `checkout.session.completed`, and put its signing secret in `STRIPE_WEBHOOK_SECRET`. Set `BASE_URL` to your domain.
   A message is only sent once Stripe confirms payment.
2. **Twilio** (the texts): set `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN` and `TWILIO_SMS_FROM` (a UK number).
   Tell users to save that number in their contacts as their fake friend's name.
3. **WhatsApp**: set `TWILIO_WHATSAPP_FROM`. Note: WhatsApp only allows free-text business messages
   inside a 24-hour window after the user messages you, otherwise it needs pre-approved templates.
   Easiest route: have users send "hi Bill" to the number once at sign-up.

## How it's built

- `server.js` — Express. Users (keyed by phone), orders, Stripe Checkout, webhook verification,
  Twilio sending, and scheduled sends (reloaded on restart). Stores data in `data.json`.
- `public/index.html` — the whole front end: excuse picker, message generator with re-roll, live phone preview.
  Add new excuses to the `EXCUSES` array.

## Before launch

- Swap `data.json` for a real database (Postgres/SQLite) and add login if you want a full account area.
- Add terms of use and a privacy notice (you store phone numbers and emails, so UK GDPR applies).
