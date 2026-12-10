# Database Environment Safety

This project uses Drizzle ORM to interface with a PostgreSQL database. To prevent development and staging activities from impacting the live production database, we have implemented strict environment separation.

## Environment Variables

| Variable | Description |
| :--- | :--- |
| `DATABASE_URL` | Used in **production** environment. Points to the live production database. |
| `DEVELOPMENT_DATABASE_URL` | Used in **development** environment. Points to a local or staging database. |
| `ALLOW_SAME_DATABASE` | If `true`, allows development and production to use the same database. **DANGEROUS**. |

## How It Works

The application detects the `NODE_ENV`. If `NODE_ENV` is not `production`, the application is restricted from connecting to the production `DATABASE_URL`.

- **Development**: The application will only use `DEVELOPMENT_DATABASE_URL`. If this is not set, the application will throw an error to prevent accidental connection to an unspecified or production database.
- **Production**: The application expects `DATABASE_URL` to be configured.

## Safety Guardrails

- **Environment Detection**: `src/db/index.ts` includes a guardrail that blocks connections if `NODE_ENV` is not `production` but a production URL is detected or configured.
- **Blocking**: Any attempt to use the production URL in a non-production environment will result in a clear error: `Blocked: development environment attempted to use production database.`

## How to Run Safely

### Local Development
1. Ensure your `.env` file contains `DEVELOPMENT_DATABASE_URL`.
2. Do NOT add `DATABASE_URL` to your local `.env` file.
3. Use the provided safe scripts in `package.json`.

The production database has no public port, so development always uses a local database. One-time setup on macOS:

```bash
brew services start postgresql@17
createdb localpages_dev
```

Then put `DEVELOPMENT_DATABASE_URL="postgresql://<your-mac-username>@localhost:5432/localpages_dev"` in `.env.local` (no `DATABASE_URL`, no `ALLOW_SAME_DATABASE`), and run:

```bash
npm run db:dev:migrate && npm run db:dev:seed
```

The DB scripts load `.env.local` themselves (`src/db/load-env.ts`).

### Scripts
- **Safe Development**: Use `npm run db:dev:migrate` or `npm run db:dev:seed`.
- **Production**: Use `npm run db:prod:migrate` (requires explicit caution). See "Migrations" below for where to run it.

## Migrations

Schema changes ship as SQL files in `drizzle/`, listed in `drizzle/meta/_journal.json`. Each database records what it has run in `drizzle.__drizzle_migrations`, and `drizzle-kit migrate` runs only journal entries newer than the latest one recorded there.

- `0000_baseline.sql` is the full schema. It is what a brand-new database starts from.
- `0001`–`0007` are written so they can run again safely. On a fresh database they do nothing after the baseline.
- Production already records `0000`–`0006` as applied. They were applied by hand before tracking existed.

### Making a schema change
1. Edit `src/db/schema.ts`.
2. Run `npx drizzle-kit generate --config=src/db/drizzle.config.ts --name=<short_name>`. Review the new SQL file, then commit it together with the updated `drizzle/meta/` files.
3. Apply it to your development database with `npm run db:dev:migrate`.
4. After the change is deployed, apply it to production (below).

Do not use `drizzle-kit push` against production. It changes the schema without recording a migration.

### Applying migrations to production
The production database has no public port, so it is only reachable from the deployed app. In Dokploy, open LocalPages.ph → LocalPages-app → **Open Terminal** and run:

```bash
cd /app && npm run db:prod:migrate
```

Answer `y` at the prompt. The container already has `NODE_ENV=production` and `DATABASE_URL`.

### Existing databases created with `drizzle-kit push`
A database built with `push` has the full schema but no migration history, so `migrate` would fail on the baseline. Record the baseline once, then run `migrate`. The later files are safe to re-run.

```sql
CREATE SCHEMA IF NOT EXISTS drizzle;
CREATE TABLE IF NOT EXISTS drizzle.__drizzle_migrations (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at bigint);
INSERT INTO drizzle.__drizzle_migrations (hash, created_at)
SELECT 'f3158eed9546a63ba80d8dac8c2be17292d60674318cbab0a8fdf255f3415dc6', 1783771127000
WHERE NOT EXISTS (SELECT 1 FROM drizzle.__drizzle_migrations);
```

## Deployment

In production environments, ensure `DATABASE_URL` is set to the production database and `NODE_ENV` is set to `production`.
