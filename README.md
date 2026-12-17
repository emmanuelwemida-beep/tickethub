# TicketHub

**An event ticketing API that can't oversell.** Organizers create events with ticket types, buyers pay with Paystack, every seat becomes a QR ticket, and each ticket gets through the door exactly once.

Built with Node.js, Express 5 and MongoDB.

---

## The problem it solves

Popular events sell out in minutes. If a ticketing backend reads "10 left", then writes "9 left", two buyers arriving at the same moment can both buy the last ticket, and the organizer finds out at the door. Buyers who abandon checkout lock up seats nobody else can buy. People screenshot a ticket and send it to friends.

TicketHub handles each of these:

| Problem | How TicketHub handles it |
|---|---|
| Two buyers for the last seat | Seats are taken with one atomic, conditional database update. `available` can never go below zero. |
| Abandoned checkouts | Seats are held for 10 minutes while the buyer pays, then a sweeper puts them back on sale. |
| Payment after the hold ran out | If seats are still left, the buyer gets their tickets; if the event sold out meanwhile, the order is marked `refund_due` and refunded automatically. If the refund request fails, it is logged and retried until Paystack accepts it. |
| Fake "I paid" claims | Tickets are issued only from Paystack's signed webhook, and only for the exact amount. |
| The same webhook twice | Each event is stored once; tickets are unique per seat, so nothing is issued twice. |
| Screenshot sharing | Check-in marks a ticket used in one atomic step; the second scan says when it was first used. |

## Features

- Organizer accounts (bcrypt passwords, JWT sessions)
- Events with up to 10 ticket types: price, quantity, per-order limit, sales cut-off
- Draft and published states; only published events are public
- Paid tickets through Paystack, free tickets issued instantly
- Seat holds with automatic expiry and release
- Late-payment handling: tickets if seats remain, automatic refund if not
- Unique, readable ticket codes (no 0/O or 1/I) and a QR code PNG for each
- Door check-in that only the event's organizer can do
- Live stats per ticket type: sold, held, available, revenue, checked in

## How buying works

```mermaid
sequenceDiagram
    participant B as Buyer
    participant T as TicketHub
    participant DB as MongoDB
    participant P as Paystack

    B->>T: POST /api/events/:id/orders (2 × Regular)
    T->>DB: available ≥ 2 ? available -= 2 (atomic)
    alt not enough seats
        T-->>B: 409 sold_out ("Only 1 left")
    else seats taken
        T->>DB: order (held, expires in 10 min)
        T->>P: initialize transaction
        T-->>B: 201 { checkoutUrl }
        B->>P: pays
        P->>T: charge.success (signed)
        T->>DB: held → paid, issue 2 tickets
    end
```

## Quick start

```bash
git clone https://github.com/emmanuelwemida-beep/tickethub.git
cd tickethub
npm install
cp .env.example .env      # set MONGODB_URI, JWT_SECRET and your Paystack test key
npm run dev               # http://localhost:4100
```

```bash
# 1. Register as an organizer
curl -X POST localhost:4100/api/auth/register -H "Content-Type: application/json" \
  -d '{"name":"Tolu Events","email":"tolu@example.com","password":"a-long-password"}'

# 2. Create an event (prices in kobo: 1500000 = ₦15,000)
curl -X POST localhost:4100/api/events -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"title":"Lagos Tech Fest","venue":"Landmark Centre","startsAt":"2027-03-01T09:00:00Z","endsAt":"2027-03-01T18:00:00Z",
       "tiers":[{"name":"Regular","price":1500000,"quantity":500,"maxPerOrder":4},{"name":"Student","price":0,"quantity":100}]}'

# 3. Publish it
curl -X POST localhost:4100/api/events/$EVENT_ID/publish -H "Authorization: Bearer $TOKEN"

# 4. A buyer orders 2 tickets and gets a Paystack checkout link
curl -X POST localhost:4100/api/events/$EVENT_ID/orders -H "Content-Type: application/json" \
  -d '{"tierId":"'$TIER_ID'","quantity":2,"email":"chidi@example.com","name":"Chidi Okafor"}'
```

In Paystack, set the webhook URL to `https://<your-host>/webhooks/paystack`.

## API

| Method | Path | Who | What it does |
|---|---|---|---|
| POST | `/api/auth/register`, `/api/auth/login` | Organizer | Get a token |
| POST | `/api/events` | Organizer | Create an event with ticket types (draft) |
| POST | `/api/events/:id/publish` | Owner | Put it on sale |
| GET | `/api/events`, `/api/events/:id` | Public | Upcoming events with live availability |
| POST | `/api/events/:id/orders` | Public | Hold seats and get a checkout link (or tickets, if free) |
| GET | `/api/orders/:reference?email=` | Buyer | Order status and tickets |
| GET | `/api/tickets/:code/qr.png` | Buyer | The ticket's QR code |
| POST | `/api/events/:id/checkin` | Owner | Scan a ticket at the door: `{ "code": "K7Q2M9XH4P" }` |
| GET | `/api/events/:id/stats` | Owner | Sold, held, available, revenue and check-ins per ticket type |
| POST | `/webhooks/paystack` | Paystack | Payment confirmations (signature checked) |

Errors always look like `{ "error": { "code": "sold_out", "message": "Only 2 Regular tickets are left.", "details": { "available": 2 } } }`.

## Tests

```bash
npm test
```

23 integration tests against a throwaway in-memory MongoDB and a fake Paystack, including **100 simultaneous buyers for 10 seats** (exactly 10 succeed), hold expiry, late payments, refund retries, duplicate and forged webhooks, one-time check-in and stats.

## Run with Docker

```bash
cp .env.example .env      # fill in your keys
docker compose up --build # the API and a MongoDB, together
```

The image installs production dependencies only, runs as a non-root user and has a health check.

## Production details

- **Request logging:** structured JSON logs (pino). Every request gets an id, returned in the `X-Request-Id` header and in 500 error bodies, so a bug report can be matched to its log line. Authorization headers and webhook signatures are never logged.
- **Fails fast:** the server refuses to start, with a clear message, if a required setting is missing from `.env`.
- **Code quality:** ESLint (`npm run lint`).
- **Graceful shutdown:** on SIGTERM it stops background jobs, finishes open requests and closes the database connection.

## Deploy on Render

**New → Blueprint** on Render, pick this repo, and fill in `MONGODB_URI`, `PUBLIC_BASE_URL` and `PAYSTACK_SECRET_KEY`. `render.yaml` generates `JWT_SECRET` and sets the health check.

## Project structure

```
src/
  app.js                Express app; raw-body Paystack webhook route
  server.js             Starts the server, the expired-hold sweeper and refund retries
  routes.js             Endpoints and validation
  services/orders.js    Seat holds, confirmation, ticket issuing, late payments, check-in
  services/paystack.js  Paystack client and signature check
  models/index.js       Organizer, Event, TicketTier, Order, Ticket, WebhookEvent
test/                   Integration tests
```

## Author

Built by **Wemida Emmanuel Omoniyi**, backend developer (Node.js, Express, MongoDB).

- Case study: https://wemida-emmanuel.vercel.app/projects/tickethub
- Portfolio: https://wemida-emmanuel.vercel.app
- GitHub: https://github.com/emmanuelwemida-beep
- Email: darewemida@gmail.com

## License

MIT © Wemida Emmanuel Omoniyi
