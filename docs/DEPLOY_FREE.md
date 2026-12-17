# Free-tier deployment (live demo)

Runs the whole app for $0 on free tiers, with real sign-in. The production
design (Terraform on GCP: Cloud Run, Cloud SQL, Memorystore) stays in
[`infra/terraform`](../infra/terraform/README.md); this is the hosted demo.

| Piece | Host | Notes |
|---|---|---|
| Web (`apps/web`) | Cloudflare Pages | Static build, never sleeps |
| API + pipeline (`apps/api`) | Render free web service | `WORKER_MODE=embedded`: the worker runs in the API process, so no Redis and no separate worker. Sleeps after 15 min without traffic (the uptime ping below keeps it awake) |
| ML (`services/ml`) | Hugging Face Space (Docker, CPU basic) | Sleeps after ~48 h without traffic |
| Database | Neon free Postgres | Neon's TimescaleDB is the Apache build (no retention policies or continuous aggregates); the migration detects that and keeps plain tables |
| Sign-in | Auth0 free | Email/password and Google |
| Images | GitHub Container Registry | Free for public repos |
| CI/CD | GitHub Actions: [`ci.yml`](../.github/workflows/ci.yml) → [`deploy-free.yml`](../.github/workflows/deploy-free.yml) | Free for public repos |
| Errors / traces | Sentry free, Grafana Cloud free (optional) | Already wired through `SENTRY_DSN` and `OTEL_EXPORTER_OTLP_*` |
| Uptime | UptimeRobot free | Also keeps Render and the Space awake |

None of these need a payment method. Free-tier limits change; check each
provider's pricing page when you sign up.

Cloud data is the built-in demo cloud (`CLOUD_MODE=demo`): every new
organization gets a simulated GCP project with sample resources, so there are
no real cloud credentials anywhere.

## Pipeline

On every push to `main`, after CI passes, [`deploy.yml`](../.github/workflows/deploy.yml)
calls `deploy-free.yml` when the repository variable `FREE_DEPLOY` is `true`:

1. **api**: build `docker/node.Dockerfile` → push `ghcr.io/<owner>/tesseract-api:<sha>` →
   run migrations and table grants on Neon from that image → call Render's deploy hook with the image.
2. **ml**: copy `services/ml` into the Space repo and push; the Space rebuilds its Dockerfile.
3. **web**: `vite build` with the API URL and Auth0 settings → `wrangler pages deploy`.

Each job skips its deploy step until its secrets exist, so you can set things
up in order and re-run the workflow (Actions → Deploy → Run workflow).

## Setup, in order

Pick names first; the examples use these:

| | Example |
|---|---|
| Pages project | `tesseract` → `https://tesseract.pages.dev` |
| Render service | `tesseract-api` → `https://tesseract-api.onrender.com` |
| Space | `parthpungle/tesseract-ml` → `https://parthpungle-tesseract-ml.hf.space` |
| Auth0 API identifier | `https://tesseract-api` |

Render and Pages may add a suffix if the name is taken; use the URL they show.

### 1. Turn the pipeline on and publish the API image

GitHub → repository **Settings → Secrets and variables → Actions → Variables**:
add `FREE_DEPLOY` = `true`. Push to `main` (or run the Deploy workflow).
The api job pushes `ghcr.io/parthpungle/tesseract-api`; the other steps skip.

Then on GitHub → your profile → **Packages → tesseract-api → Package settings →
Change visibility → Public**, so Render can pull it without credentials.

### 2. Neon (database)

1. Sign up at neon.tech, create a project (Postgres 16 or newer, region near Render's Oregon: `us-west-2`).
2. In the **SQL Editor**, create the app role. Create it with SQL, not the
   console: console roles get `BYPASSRLS`, and the grant step refuses a role
   that skips Row-Level Security.
   ```sql
   CREATE ROLE tesseract_app LOGIN PASSWORD '<long random password>';
   ```
3. Copy two **direct** (not pooled) connection strings from **Connect**:
   - owner (`neondb_owner`) → GitHub secret `NEON_OWNER_DATABASE_URL`
   - `postgresql://tesseract_app:<password>@<host>/neondb?sslmode=require` → Render's `DATABASE_URL` (step 5)

### 3. Auth0 (sign-in)

1. Sign up at auth0.com and create a tenant. Its domain looks like `dev-abc123.us.auth0.com`.
2. **Applications → APIs → Create API**: name `Tesseract API`, identifier
   `https://tesseract-api`, signing RS256. In its settings turn on **Allow Offline Access**.
3. **Applications → Create Application → Single Page Web Application** (`Tesseract Web`). In **Settings**:
   - Allowed Callback URLs: `https://tesseract.pages.dev/auth/callback, http://localhost:5173/auth/callback`
   - Allowed Logout URLs: `https://tesseract.pages.dev/sign-in, http://localhost:5173/sign-in`
   - Allowed Web Origins: `https://tesseract.pages.dev, http://localhost:5173`
   - Refresh Token Rotation: on. Save.
4. The API needs the email in the **access token**, which Auth0 doesn't add by
   default. **Actions → Library → Create Action → Build from scratch**, trigger
   *Login / Post Login*, then **Deploy**:
   ```js
   exports.onExecutePostLogin = async (event, api) => {
     api.accessToken.setCustomClaim("email", event.user.email);
     api.accessToken.setCustomClaim("email_verified", event.user.email_verified);
     if (event.user.name) api.accessToken.setCustomClaim("name", event.user.name);
   };
   ```
   **Actions → Triggers → post-login**: drag the action into the flow → **Apply**.
5. **Authentication → Social → Google** (optional, one-click sign-in for
   reviewers). Auth0's development keys are fine for a demo.
6. GitHub variables:
   - `VITE_OIDC_AUTHORITY` = `https://dev-abc123.us.auth0.com`
   - `VITE_OIDC_CLIENT_ID` = the application's Client ID
   - `VITE_OIDC_AUDIENCE` = `https://tesseract-api`

### 4. Hugging Face Space (ML service)

1. huggingface.co → **New Space**: name `tesseract-ml`, SDK **Docker** (blank
   template), hardware **CPU basic (free)**, visibility **Public**. Public is
   fine: the code is already public and every endpoint except `/health` needs the token.
2. Space **Settings → Variables and secrets**:
   - secret `ML_SERVICE_TOKEN`: random string (`openssl rand -hex 32`)
   - secret `MODEL_STORE_KEY`: `openssl rand -base64 32`
   - variable `MODEL_STORE_URL` = `/tmp/models` (the container user can only write there; models are retrained after a restart)
3. huggingface.co → **Settings → Access Tokens** → fine-grained token with write
   access to that Space → GitHub secret `HF_TOKEN`.
4. GitHub variable `HF_SPACE` = `parthpungle/tesseract-ml`.

### 5. Render (API)

1. Sign up at render.com with GitHub. **New → Blueprint**, pick this repo; it
   reads [`render.yaml`](../render.yaml) and asks for:

   | Key | Value |
   |---|---|
   | `DATABASE_URL` | Neon app-role URL (step 2) |
   | `AUTH_ISSUER` | `https://dev-abc123.us.auth0.com/` (**with** the trailing slash) |
   | `AUTH_JWKS_URL` | `https://dev-abc123.us.auth0.com/.well-known/jwks.json` |
   | `AUTH_AUDIENCE` | `https://tesseract-api` |
   | `ML_SERVICE_URL` | `https://parthpungle-tesseract-ml.hf.space` |
   | `ML_SERVICE_TOKEN` | same as the Space's |
   | `CORS_ORIGINS`, `WEB_APP_URL` | `https://tesseract.pages.dev` |
   | `PUBLIC_API_URL` | `https://tesseract-api.onrender.com` |
   | `SENTRY_DSN`, `OTEL_*` | empty, or see Monitoring |

2. Service **Settings → Deploy Hook** → copy → GitHub secret `RENDER_DEPLOY_HOOK_URL`.
3. GitHub variable `API_URL` = `https://tesseract-api.onrender.com`.

### 6. Cloudflare Pages (web)

1. Sign up at cloudflare.com. Copy the **Account ID** (Workers & Pages overview) → GitHub secret `CLOUDFLARE_ACCOUNT_ID`.
2. **My Profile → API Tokens → Create Token** → custom token with
   *Account → Cloudflare Pages → Edit* → GitHub secret `CLOUDFLARE_API_TOKEN`.
3. GitHub variable `WEB_PAGES_PROJECT` = `tesseract`. The workflow creates the project on first deploy.

### 7. Deploy and check

Run **Actions → Deploy → Run workflow**. Then:

- `https://tesseract-api.onrender.com/health` → `{"status":"ok"}`; Swagger UI at `/docs`
- `https://parthpungle-tesseract-ml.hf.space/health` → ok
- `https://tesseract.pages.dev` → Sign in → Auth0 → create an organization →
  the demo project appears and the dashboard fills in within a few minutes.

### 8. Monitoring (optional, free)

- **UptimeRobot**: HTTP monitors every 5 minutes on the API and ML `/health`
  URLs and the web URL. Alerts by email, and the pings keep Render and the Space awake.
  Render's 750 free instance-hours a month cover one always-on service.
- **Sentry**: create a Node project → its DSN in Render's `SENTRY_DSN`
  (and the Space's `SENTRY_DSN` secret for ML).
- **Grafana Cloud**: **Connections → OpenTelemetry (OTLP)** → endpoint in
  `OTEL_EXPORTER_OTLP_ENDPOINT`, the `Authorization=Basic …` header in
  `OTEL_EXPORTER_OTLP_HEADERS` (Render, and the Space for ML).

## Limits to know

- First request after Render or the Space slept takes 30–60 s. With UptimeRobot this shouldn't happen.
- Neon free storage is small (about 0.5 GB). Neon ships the Apache build of TimescaleDB, so the migration keeps plain tables and the pipeline's prune job deletes metrics older than 30 days.
- Render free has 512 MB of RAM. If the API restarts with out-of-memory errors in Render's logs, that's the limit.
- ML models live in `/tmp` and are retrained after the Space restarts.
- The GitHub `NEON_OWNER_DATABASE_URL` secret is the database owner; the API itself only ever uses the app role.
