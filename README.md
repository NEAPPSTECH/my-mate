# My Mate Bill

Your alibi, by text. £5 a go.

Pick an excuse, name the real people you were with, and your "mate" texts your phone something like:

> Great seeing you mate. Shame the boxing lasted so long — hope you didn't get in trouble!

## Run it locally

```
npm install
cp .env.example .env   # leave keys blank for demo mode
npm start              # http://localhost:3000
```

Demo mode (no keys): no payment is taken and messages are printed to the console instead of sent.

## Settings

| Setting | What it does |
|---|---|
| `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN` | Sends real texts. Blank = demo mode. |
| `TWILIO_SMS_FROM` | `friend` = the text shows the fake friend's name (UK sender name, max 11 letters). Or a `+44` number. |
| `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` | Takes the £5. Blank = free. Webhook: `BASE_URL/api/stripe-webhook`, event `checkout.session.completed`. |
| `ACCESS_CODE` | If set, users need this code. For testing with friends; leave blank for the public. |
| `MAX_PER_DAY` | Messages per phone number per day (default 5). |
| `OPERATOR_NAME`, `CONTACT_EMAIL` | Your name/business and email, shown in the terms and privacy pages. |
| `BASE_URL` | The site's public address, e.g. `https://mymatebill.co.uk`. |

## Hosting

On Render: **New > Blueprint**, pick this repo. It reads `render.yaml`.

## How it's built

- **No database.** With Stripe on, each paid message is stored in its Stripe payment's metadata until it's sent,
  then the phone number, text and friend's name are wiped from it. After a restart the server re-reads Stripe
  and picks up any messages still waiting. Stripe's payment record is the only thing kept.
- **Failed sends are refunded automatically.**
- **Free mode** (no Stripe) keeps orders in memory, so a restart loses messages scheduled for later. Fine for testing.
- `server.js` — Express server: Stripe Checkout, webhook verification, Twilio sending, scheduling.
- `public/index.html` — the front end. Add new excuses to the `EXCUSES` array.
- `pages/terms.html`, `pages/privacy.html` — served at `/terms` and `/privacy` with your name and email filled in.
  They're a sensible starting point, not legal advice: get them checked if you're unsure.
