# Setup

## 1. Database

1. Create a Supabase project.
2. Run `supabase/migrations/0001_schema.sql` in the SQL editor. It creates the `accommodation` schema (22 tables, functions, row-level security), default settings, the `room-photos` storage bucket and, when `pg_cron` is available, a per-minute job that expires unpaid booking holds. Without `pg_cron`, schedule `select accommodation.expire_stale_holds()` every minute yourself.
3. In Supabase, Settings > API > Exposed schemas, add `accommodation`.

## 2. Build and deploy

```bash
SUPABASE_URL=... SUPABASE_ANON_KEY=... npm run build
```

`dist/` is the deployable site. The build refuses a service-role key. On Cloudflare Pages use build command `npm run build` and output directory `dist`. Variables for Pages and the Functions:

| Variable | Purpose |
|---|---|
| `SUPABASE_URL`, `SUPABASE_ANON_KEY` | public client settings |
| `SUPABASE_SERVICE_ROLE_KEY` | server-only, used by the payment functions |
| `APP_URL` | public site URL used for payment return links |
| `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` | Stripe |
| `EWAY_SWEEP_KEY` | shared secret for the eWAY sweep endpoint |

Square, PayPal, eWAY and manual payment credentials are entered by an admin in Settings > Payments and stored in the database.

## 3. First administrator

Create a user in Supabase Auth, then add them as an admin member:

```sql
insert into accommodation.members (user_id, is_admin) values ('<auth user id>', true);
```

Admins create further accounts and invites in Settings. With `require_approval` on, a paid booking waits for admin approval.

## 4. Auth and webhooks

- Add your site URL to the Supabase Auth redirect allow-list; enable the Google provider for Google sign-in.
- Point each gateway's webhook at the matching function: `/api/stripe-webhook`, `/api/square-webhook`, `/api/paypal-webhook`.

## 5. Going live

Turn off `allow_mock_payment` (simulated payment) before accepting real guests.

## Demo mode

If `SUPABASE_URL` or `SUPABASE_ANON_KEY` is empty at build time, the site runs on `demo-client.js`, a localStorage-backed stand-in for the Supabase client with seeded sample data. Demo sign-ins: `admin` / `admin1234`, `alex` / `demo1234`. Set both variables and rebuild to use a real project. To reset demo data, clear the site's local storage.
