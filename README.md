# CAdock backend

Node.js, Express, TypeScript, Prisma, PostgreSQL (Supabase), Socket.IO. API base path `/api/v1`.

## Run locally

```
npm ci
cp .env.example .env        # fill SESSION_SECRET, MASTER_KEY, PAN_HMAC_KEY and DATABASE_URL
npm run db:deploy           # apply migrations
npm run db:seed             # optional sample firm
npm run dev                 # http://localhost:4000
```

`npm test`, `npm run lint` and `npm run typecheck` as usual.

## Deploy on Render

1. New Blueprint from this repo (reads `render.yaml`), or a Web Service with build command
   `npm ci --include=dev && npm run build` and start command `npm run start`.
2. Set the environment variables listed in `render.yaml`. In production the server refuses to start
   without `RESEND_API_KEY` and all five `S3_` values, and `PLATFORM_TOTP` cannot be off.
   - `FRONTEND_ORIGIN`: the Vercel address, no trailing slash. Several sites can be listed with commas, e.g. `https://cadock.vercel.app,http://localhost:3000`; the first one is used in links inside emails.
   - `API_PUBLIC_URL`: this service's own address.
   - `DATABASE_URL`: Supabase pooler URL with `?pgbouncer=true&connection_limit=10`.
   - `DIRECT_URL`: Supabase direct URL (only for migrations).
   - `SESSION_SECRET` (32+ characters), `MASTER_KEY` and `PAN_HMAC_KEY` (32 random bytes in base64).
     Do not change `MASTER_KEY` or `PAN_HMAC_KEY` after data exists: encrypted fields would be lost.
3. Migrations are not run on deploy. Run `npm run db:deploy` from a machine with `DIRECT_URL` set
   whenever a migration is added.

The free Render plan sleeps after 15 minutes without traffic; the first request afterwards takes
about a minute.
