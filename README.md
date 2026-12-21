# Accommodation Management System

A hotel and short-stay operations dashboard with a guest booking site: room turnaround tracking, room types and pricing, a booking lifecycle with online payment, front-desk tools and KPIs.

## Features

**Staff and admin app (`/`)**
- Floor map with live room status and a timeline of occupancy.
- Turnaround task board (cleaning, linen, minibar, facility check) with reassignment and audit trail.
- Room types with photos, capacity and pricing; room occupancy and availability.
- Bookings: search, approve or decline, assign room, check in and out, cancel and refund, delete.
- Front-desk "Today" page for arrivals and departures; "My tasks" for housekeeping staff.
- KPI dashboard (sellable rooms, turnaround time, re-inspection rate).
- Notifications and demo mode with sample rooms and tasks.
- Roles: admin and staff, with per-page access; admin-managed accounts, invites, username sign-up with approval, Google sign-in.
- Settings: brand, login theme, payments, approval rules, cancellation cutoff, check-out time, auto-translation.
- Multi-language interface.

**Guest site (`/book/`)**
- Browse room types, search by dates and guests, book with a 15-minute hold.
- Pay online by card (Stripe, Square, eWAY), PayPal, or manually by bank transfer, PayID or at the property; a simulated payment is available for demos.
- My bookings: pay a held booking, view status, cancel and request a refund.
- Own guest accounts (Google sign-in), separate from staff sign-in; 11 languages.

## Stack

| Layer | Technology |
|---|---|
| Front end | Static HTML/JS, no framework or bundler (`index.html`, `book/index.html`) |
| Backend | Supabase: Postgres (own `accommodation` schema), Auth, Storage, Row Level Security, `pg_cron`, Vault |
| Payments | Cloudflare Pages Functions for Stripe, Square, eWAY, PayPal and manual checkout, webhooks and refunds |
| Hosting | Cloudflare Pages |
| Build | Node 20+ (`scripts/build.mjs` writes `dist/` and `env.js`) |

## Quick start

**Demo mode (no database).** Without Supabase settings the build runs entirely in the browser with sample rooms, room types, tasks and bookings stored in `localStorage`:

```bash
npm run build
npx serve dist
```

Staff app: sign in as `admin` / `admin1234` (admin) or `alex` / `demo1234` (staff). Guest site (`/book/`): "Sign in" signs in as a demo guest and payment is simulated. Bookings made on the guest site appear in the staff Bookings page. Payment gateways and Google sign-in are unavailable in demo mode.

**With Supabase:**

```bash
SUPABASE_URL=https://<ref>.supabase.co SUPABASE_ANON_KEY=<anon key> npm run build
npx serve dist
```

Apply `supabase/migrations/0001_schema.sql` first and expose the `accommodation` schema. See [docs/SETUP.md](docs/SETUP.md).

## Layout

```
index.html            staff and admin app
book/                 guest booking site
supabaseClient.js     staff app data layer (window.AppSupabase)
demo-client.js        browser-only stand-in for Supabase, used when no project is configured
lang/                 language packs for the staff app
functions/            Cloudflare Pages Functions (payments, webhooks, refunds)
supabase/migrations/  database schema
scripts/build.mjs     builds dist/
```
