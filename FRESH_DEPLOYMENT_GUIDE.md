# Smart Scraper — Fresh Deployment Guide

## Environment Variables (Complete List)

You need to set **all** of these. Here's every single one:

### Required — App Won't Start Without These

```bash
# ---- Database ----
# MySQL connection string. If deploying on Railway, add a MySQL plugin
# and Railway auto-generates this. Otherwise, use your own MySQL instance.
DATABASE_URL=mysql://user:password@host:3306/database_name

# ---- Claude AI (powers all extraction) ----
# Get from: https://console.anthropic.com/ → API Keys → Create Key
# This is your primary LLM — all scraping extraction uses Claude Sonnet
ANTHROPIC_API_KEY=sk-ant-api03-xxxxxxxxxxxxxxxxxxxx

# ---- Jina AI Reader (fast web fetching) ----
# Get from: https://jina.ai/reader/ → sign up → API key
# Free tier: 1M tokens/month. Converts websites to clean markdown.
JINA_API_KEY=jina_xxxxxxxxxxxxxxxxxxxx
```

### Required for Auth/Storage (from your Manus platform)

```bash
# ---- OAuth Authentication ----
# These come from your Manus project dashboard
VITE_APP_ID=your-manus-app-id
JWT_SECRET=any-random-string-for-signing-cookies
OAUTH_SERVER_URL=https://api.manus.im
OWNER_OPEN_ID=your-manus-openid

# ---- File Storage ----
# Used for uploading/downloading Excel files (legacy VC enrichment)
BUILT_IN_FORGE_API_URL=https://api.manus.im
BUILT_IN_FORGE_API_KEY=your-manus-forge-api-key
```

### Optional

```bash
# ---- OpenAI (fallback only — not used if ANTHROPIC_API_KEY is set) ----
OPENAI_API_KEY=sk-...

# ---- Logging ----
# debug | info | warn | error (default: info)
LOG_LEVEL=info

# ---- Server ----
NODE_ENV=production
PORT=3000
```

---

## Deployment Option 1: Railway (Recommended)

### Step 1: Create Railway Project

1. Go to https://railway.app and sign in with GitHub
2. Click **"New Project"**
3. Select **"Deploy from GitHub repo"**
4. Pick your repo

### Step 2: Add MySQL Database

1. In your Railway project, click **"+ New"** → **"Database"** → **"MySQL"**
2. Railway will create a MySQL instance and auto-set `DATABASE_URL`
3. Click on the MySQL service → **"Connect"** tab → copy the `DATABASE_URL`

### Step 3: Set Environment Variables

In Railway, click your app service → **"Variables"** tab → add ALL of these:

| Variable | Value | Where to Get It |
|----------|-------|-----------------|
| `DATABASE_URL` | Auto-set by Railway MySQL plugin | Railway MySQL service → Connect |
| `ANTHROPIC_API_KEY` | `sk-ant-api03-...` | console.anthropic.com → API Keys |
| `JINA_API_KEY` | `jina_...` | jina.ai/reader → Dashboard |
| `VITE_APP_ID` | Your app ID | Manus Dashboard |
| `JWT_SECRET` | Any random string (e.g. `mysecret123`) | You create this |
| `OAUTH_SERVER_URL` | `https://api.manus.im` | Fixed |
| `OWNER_OPEN_ID` | Your Manus openID | Manus Dashboard |
| `BUILT_IN_FORGE_API_URL` | `https://api.manus.im` | Fixed |
| `BUILT_IN_FORGE_API_KEY` | Your forge key | Manus Dashboard → Settings → Secrets |
| `NODE_ENV` | `production` | Fixed |
| `LOG_LEVEL` | `info` | Fixed |

### Step 4: Run Database Migration

After your first deploy, open the Railway terminal (service → **"Shell"**) and run:

```bash
npx tsx -e "
const mysql = require('mysql2/promise');
const fs = require('fs');
const conn = await mysql.createConnection(process.env.DATABASE_URL);
const sql = fs.readFileSync('drizzle/0014_smart_scraper.sql', 'utf-8');
for (const stmt of sql.split(';').filter(s => s.trim())) {
  try { await conn.execute(stmt); } catch(e) { console.log('Skip:', e.message); }
}
console.log('Migration done');
conn.end();
"
```

Or use Drizzle:
```bash
pnpm db:push
```

### Step 5: Deploy

Railway auto-deploys on push. Your project needs 2 services:

1. **Web Server** — runs `pnpm start` (serves the frontend + API)
2. **Worker** — runs the Dockerfile.railway (background processing)

For the web server, set the start command to:
```
pnpm build && pnpm start
```

### Step 6: Access

Your app will be at: `https://your-app.railway.app/scraper`

---

## Deployment Option 2: VPS / Local

### Step 1: Clone and Install

```bash
git clone https://github.com/your-repo/vc-enrichment.git
cd vc-enrichment
pnpm install
```

### Step 2: Create .env File

```bash
cp .env.example .env
# Edit .env with your actual values (see variable list above)
nano .env
```

### Step 3: Set Up MySQL

```bash
# Option A: Local MySQL
mysql -u root -p -e "CREATE DATABASE smartscraper;"

# Option B: Docker
docker run -d --name mysql -p 3306:3306 \
  -e MYSQL_ROOT_PASSWORD=password \
  -e MYSQL_DATABASE=smartscraper \
  mysql:8.0

# Set DATABASE_URL in .env:
# DATABASE_URL=mysql://root:password@localhost:3306/smartscraper
```

### Step 4: Run Migration

```bash
# Run the SQL migration
mysql -u root -p smartscraper < drizzle/0014_smart_scraper.sql

# Or use Drizzle
pnpm db:push
```

### Step 5: Start

```bash
# Terminal 1: Web server (serves frontend + API)
pnpm dev

# Terminal 2: Background worker (processes scraping jobs)
pnpm worker
```

Or with PM2:
```bash
mkdir -p logs
pm2 start ecosystem.config.cjs
pm2 logs
```

### Step 6: Access

Open http://localhost:3000/scraper

---

## Getting Your API Keys

### Anthropic (Claude) API Key
1. Go to https://console.anthropic.com/
2. Sign up / log in
3. Go to **API Keys** in the left sidebar
4. Click **"Create Key"**
5. Copy the key (starts with `sk-ant-api03-`)
6. Pricing: ~$3/M input tokens, $15/M output tokens
7. For 100 URLs: estimated cost ~$0.50-$2.00

### Jina AI Reader Key
1. Go to https://jina.ai/reader/
2. Sign up (free)
3. Go to your dashboard
4. Copy your API key (starts with `jina_`)
5. Free tier: 1M tokens/month (enough for ~500 URLs/month)
6. Paid: $0.02 per 1K tokens

---

## Verifying It Works

### 1. Check the web server
```
http://localhost:3000/        → Landing page
http://localhost:3000/scraper → Smart scraper (new!)
http://localhost:3000/dashboard → Legacy VC enrichment
```

### 2. Check the worker
Look for these log lines:
```
[Worker] Worker started (PID: 12345)
[Worker] Database pool initialized (connectionLimit: 10)
```

### 3. Test a scrape
1. Go to /scraper
2. Type: "I want to extract team members and emails"
3. When it asks for URLs, paste: `anthropic.com`
4. Watch results appear in real-time

### 4. Common Issues

**"Database unavailable"**
→ Check DATABASE_URL is correct and MySQL is running

**"Claude API error (401)"**
→ Check ANTHROPIC_API_KEY is correct

**"Jina: JINA_API_KEY not set"**  
→ Add JINA_API_KEY to your environment

**Worker not picking up jobs**
→ Make sure worker is running (`pnpm worker` or check PM2 status)
