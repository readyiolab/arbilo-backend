# Backend Migrations & Safe Production Rollout

## Safe Production Upgrade Order (Zero Data Loss)

### Step 1: Back up the production MySQL database
```bash
mysqldump -u YOUR_DB_USER -p db_arbilo > backup_arbilo_$(date +%F_%H%M).sql
```

### Step 2: Run the idempotent MySQL migration BEFORE restarting the API
Either use the built-in Node runner (uses `.env` credentials):
```bash
cd backend
npm run migrate:dry-run   # preview changes safely without touching DB
npm run migrate           # apply missing columns, tables, legacy backfill & indexes
```
Or run the SQL file directly in MySQL / phpMyAdmin:
```bash
mysql -u YOUR_DB_USER -p db_arbilo < migrations/002_safe_prod_migration.sql
```

What `002_safe_prod_migration.sql` / `npm run migrate` safely does:
- Adds missing `tbl_users` (`google_id`, `is_free_user`, `session_token`, subscription columns) and `tbl_login_activity` (`login_time`, `logout_time`, `login_date`) columns **only if missing**.
- Makes `tbl_users.password` nullable **only if currently `NOT NULL`** (required for Google OAuth signups).
- Creates `tbl_support_tickets` and `tbl_feedback` if missing, and **backfills existing rows** from legacy `support_tickets` / `feedback` tables if `tbl_*` is empty.
- Adds all performance indexes idempotently (checks `information_schema` so no `#1061` duplicate key or `#1072` missing column errors occur).

### Step 3: Deploy & Restart Backend
```bash
cd backend
npm install --omit=dev
# Restart via PM2 (zero-downtime reload) or Docker:
pm2 reload all --update-env   # or: docker compose up -d --build backend
# Verify health:
curl -s http://127.0.0.1:5000/api/health
```

### Step 4: Deploy Frontend Production Bundle
```bash
cd frontend
npm install
npm run build
# Upload/sync frontend/dist/* to your web root (Nginx / CDN / Spaces)
```

### Step 5: Smoke Verification on Production
1. `GET /api/health` returns `{"status":"ok","db":"connected",...}`
2. Log in via email/password or Google -> Dashboard loads signals immediately without manual page refresh.
3. Verify `ArbiTrack`, `ArbiPair`, `Spot Futures`, and `Funding Rates` load cached data and clicking **Plan** opens the Trade Simulator.
4. Verify Admin Dashboard -> `Total Users`, `Users` search/pagination, `Blog` drafts, and `Support` ticket status selector.

### Instant Rollback (if ever needed)
- Backend/Frontend: redeploy previous git commit / previous `dist/` build.
- Database: `mysql -u YOUR_DB_USER -p db_arbilo < backup_arbilo_YYYY-MM-DD_HHMM.sql` (all schema changes in `002_safe_prod_migration.sql` are additive, so old code also stays compatible with the new columns/indexes).
