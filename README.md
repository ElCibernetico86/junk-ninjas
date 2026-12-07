# Junk Ninjas — Dallas Junk Removal

Vite + React landing page with instant online booking, backed by Vercel
serverless functions, Supabase (bookings + photo storage), Stripe Checkout,
Resend email notifications, and optional Google Calendar availability.

## Run locally

1. `npm install`
2. Copy `.env.example` to `.env` and fill in the values (see comments in the file).
3. `npm run dev` — frontend only. The `/api/*` functions run on Vercel
   (`vercel dev` runs them locally if you have the Vercel CLI).

## Checks

- `npm run lint` — TypeScript check (`tsc --noEmit`)
- `npm run build` — production build to `dist/`

## Database migrations

Run these in the Supabase SQL editor (in order) before deploying:

1. `supabase-payment-status.sql`
2. `supabase-sms-consent.sql`

## Deploy notes

- Set every variable from `.env.example` in Vercel Project Settings.
  `SITE_URL` is required for Stripe checkout redirects.
- Production domain is `https://junkninjasdfw.com` (set in `index.html`,
  `public/sitemap.xml`, and `public/robots.txt`). Point `SITE_URL` at the
  same domain.
- Pricing lives in `api/bookings.ts` (`ITEM_PRICES` / `ADD_ON_PRICES`) and
  must be kept in sync with the display prices in `src/App.tsx`
  (`QUICK_ITEMS` / `VOLUME_PILES`). The server prices are authoritative.
