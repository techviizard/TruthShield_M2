# TruthShield by CyArt

**Information-integrity & deepfake-detection console.** A Next.js app for analysts to detect deepfakes, analyze images/video/audio, fact-check claims, track disinformation campaigns, and manage investigations - backed by real analysis engines, a provider-agnostic AI layer, and a Prisma database.

> **New here?** Read the full engineering handover in [`handover/`](handover/README.md) - it documents every component, its logic, and its roadmap.

---

## Tech stack

- **Next.js 16** (App Router) + **React 19** + **TypeScript**
- **Tailwind CSS v4** + **HeroUI v3** UI
- **Prisma** ORM + **SQLite** (swappable to Postgres)
- **Provider-agnostic AI** - OpenAI, Anthropic, Kimi, Qwen, or any local/OpenAI-compatible model
- **npm** for package management

## Prerequisites

- **Node.js 20+** and **npm** (this project uses npm, not Bun).
- An API key for the AI provider of your choice (or a local model via Ollama / LM Studio).
- Accounts and API keys for **Sightengine** and **Tavily** (see Step 3).

---

## Setup

### Step 1 - Install dependencies

```bash
npm install
```

This also runs `prisma generate` automatically.

### Step 2 - Create your environment file

```bash
cp .env.example .env.local        # Windows: copy .env.example .env.local
```

All values below go into **`.env.local`**, except the database line in Step 5, which goes in `.env`. Never commit these files, and never share them.
After any change to it, restart the app.

### Step 3 - Add the 3 services

TruthShield uses three external services. Add the keys for each one in `.env.local`.

#### 3.1 AI provider (your choice)

Pick any one provider and set these variables:

```env
# openai | anthropic | kimi | qwen | ollama | lmstudio | custom
AI_PROVIDER=
AI_API_KEY=
# Optional for the built-in providers, required for "custom"
AI_BASE_URL=
AI_MODEL=
AI_VISION_MODEL=
```

- `AI_MODEL` is used for text analysis, fact-check and translation.
- `AI_VISION_MODEL` is used for OCR and image/video analysis, so it **must be a model that can read images**.
- Local models (`ollama`, `lmstudio`) need no real API key. Example:

  ```env
  AI_PROVIDER=ollama
  AI_MODEL=llama3.1
  AI_VISION_MODEL=llava
  ```

- For text-only models, set `AI_VISION_ENABLED=false`.

#### 3.2 Sightengine (AI-generated image & video detection)

Create an account at [sightengine.com](https://sightengine.com) and copy your API user and secret:

```env
SIGHTENGINE_API_USER=
SIGHTENGINE_API_SECRET=
```

#### 3.3 Tavily (live web search - Fact Check)

Create an account at [tavily.com](https://tavily.com) and copy your API key:

```env
SEARCH_PROVIDER=tavily
SEARCH_API_KEY=
SEARCH_MAX_RESULTS=10
```

Tavily powers live sources for **Fact Check** and **Reverse Search**. Without it, Fact Check can only answer
from the AI model's own knowledge, which may be out of date for recent events.

### Step 4 - Add the login details

The login page is protected by an administrator account that you set **manually** in `.env.local`:

```env
ADMIN_EMAIL=you@example.com
ADMIN_PASSWORD=
AUTH_SECRET=
```

| Variable | Rule |
|----------|------|
| `ADMIN_EMAIL` | The email used to sign in |
| `ADMIN_PASSWORD` | A strong, unique password of **at least 16 characters** |
| `AUTH_SECRET` | A random secret of **at least 32 characters**, used to sign sessions |

Generate `AUTH_SECRET` with either One command:

```bash
node -e "console.log(require('crypto').randomBytes(48).toString('base64'))"

openssl rand -base64 48
```

If any of these are missing or too short, sign-in is disabled and the login page shows
"Sign-in is currently unavailable."

### Step 5 - Set up the database

TruthShield uses **Prisma**. SQLite is the default and needs no extra software.

> **Important:** the Prisma command line (`npm run db:push`) reads `DATABASE_URL` from a plain **`.env`**
> file, **not** from `.env.local`. So the database line goes in `.env`.

**Option A - SQLite (default)**

**5.1 Make sure the `db` folder exists**

SQLite can create the database file itself, but not a missing parent folder. If the folder is missing, the app
fails with: `Error code 14: Unable to open the database file`.

```bash
mkdir prisma/db          # Windows: mkdir prisma\db
```

**5.2 Create a plain `.env` file with just the database line**

In the project root (next to `package.json`), create a file named `.env` containing only:

```env
DATABASE_URL="file:./db/custom.db"
```

Or from the terminal: `echo DATABASE_URL="file:./db/custom.db" > .env`
(on Windows, use Command Prompt or a text editor; Windows PowerShell can save the file in the wrong encoding).

**5.3 Create the tables**

```bash
npm run db:push
```

This creates the SQLite file and all tables from `prisma/schema.prisma`.

**Option B - PostgreSQL (recommended for production)**

1. Create an empty database, for example `truthshield`.
2. Open `prisma/schema.prisma` and change the datasource provider from `sqlite` to `postgresql`.
3. Put the connection string in `.env` (same plain file as above):

   ```env
   DATABASE_URL="postgresql://USER:PASSWORD@HOST:5432/truthshield"
   ```

4. Create the tables:

   ```bash
   npm run db:push
   ```

   Once you are on Postgres you can use `npm run db:migrate` to manage migrations.

Useful database commands:

```bash
npm run db:push       # apply schema.prisma to the database
npm run db:generate   # regenerate the Prisma client
npm run db:migrate    # create a migration (Postgres)
npm run db:reset      # wipe and recreate the database (deletes all data)
```

### Step 6 - Run the app

```bash
npm run dev
```

Open [http://localhost:3000](http://localhost:3000) and sign in with the `ADMIN_EMAIL` and `ADMIN_PASSWORD` from Step 4.

---

## Configuration

**All application settings live in one file: [`src/config/app.config.ts`](src/config/app.config.ts).**
It resolves every setting from environment variables with sensible defaults and is the
only module that reads `process.env`. It covers:

- third-party API credentials (web-search providers)
- AI service credentials, provider presets and model selection
- environment-specific settings (app URL, port, database, log level)
- operational parameters (upload limits, page sizes, dashboard refresh/poll intervals, clustering thresholds)
- feature flags

Two exports: `appConfig` (full, server-only - contains secrets) and `publicConfig` /
`GET /api/config` (secret-free subset consumed by client components).

`GET /api` reports whether each integration is actually wired (database reachable, AI key present,
search enabled) - use it as a deployment smoke check.

Summary of the main variables:

| Variable | Purpose |
|----------|---------|
| `DATABASE_URL` | Prisma DB connection (SQLite file by default). Set in `.env` |
| `AI_PROVIDER` | `openai` \| `anthropic` \| `kimi` \| `qwen` \| `ollama` \| `lmstudio` \| `custom` |
| `AI_API_KEY` | Key for the selected provider (not needed for local models) |
| `AI_BASE_URL` | Endpoint override (required for `custom`) |
| `AI_MODEL` / `AI_VISION_MODEL` | Text model / image-capable model |
| `SIGHTENGINE_API_USER` / `SIGHTENGINE_API_SECRET` | AI-generated image detection |
| `SEARCH_PROVIDER` / `SEARCH_API_KEY` | Web search (`tavily`) for Fact Check and Reverse Search |
| `ADMIN_EMAIL` / `ADMIN_PASSWORD` / `AUTH_SECRET` | Login credentials and session secret |
| `MAX_*_UPLOAD_MB`, `*_PAGE_SIZE`, `DASHBOARD_*` | Limits, page sizes and dashboard refresh behaviour |
| `FEATURE_*` | Feature flags (community reports, watchlist scanning, audit log, workflows) |

**Switching AI providers requires no code changes** - just change `.env.local`. See [handover/00-architecture/08-ai-provider-layer.md](handover/00-architecture/08-ai-provider-layer.md).

## OCR Scanner

- Extracts, analyzes and translates text from images.
- **Languages:** English, Hindi (Devanagari), Tamil, Marathi, Telugu, Kannada, Malayalam, Bengali, Gujarati, Urdu.
- **Accepted files:** PNG, JPG, JPEG, WebP, TIFF - **maximum 20 MB**. Other file types are rejected with an error message.
- **Engine:** the image is read by `AI_VISION_MODEL`. If the AI service is unavailable, the scanner falls back to the built-in Tesseract engine.
- Choosing Hindi or Marathi in the language dropdown always overrides automatic detection (both use the Devanagari script).

## Development workflow

```bash
npm run dev          # start dev server at http://localhost:3000
npm run lint         # eslint
npm run typecheck    # tsc --noEmit (see Known issues below)
```

## Build & deployment

```bash
npm run build        # next build + postbuild (assembles .next/standalone)
npm start            # node .next/standalone/server.js  (production)
```

The app uses Next.js `output: "standalone"`. `npm run build` runs a cross-platform `postbuild` step ([scripts/postbuild.mjs](scripts/postbuild.mjs)) that copies static assets + `public/` into the standalone bundle. Deploy the `.next/standalone` folder (or containerize it) and provide the same environment variables. Detailed notes: [handover/00-architecture/07-build-run-deploy.md](handover/00-architecture/07-build-run-deploy.md).

## Project structure

```
src/
  app/            Next.js App Router - page.tsx (shell) + api/ route handlers
  components/     UI: tabs/ (28 feature tabs), ui/ (primitives)
  lib/
    ai/           provider-agnostic AI layer (config + adapters + helpers)
    engines/      analysis engines (forensics, OCR, TF-IDF, DSP, ...)
    store.ts      Zustand global state
    db.ts         Prisma client
  config/         app.config.ts (single source of truth) + source-domains registry
prisma/           schema.prisma (19 models)
handover/         full engineering documentation (start here)
scripts/          build/ops scripts
```

## Known issues

The production build passes, but `next.config.ts` currently sets `typescript.ignoreBuildErrors: true`. A few pre-existing type errors remain - see [handover/04-operations/03-known-issues.md](handover/04-operations/03-known-issues.md). Fixing them and flipping that flag off is the recommended first hardening step.

## Documentation

- [`handover/`](handover/README.md) - architecture, per-component docs, engines, APIs, tabs, operations, and the enterprise roadmap.
- [`handover/04-operations/05-security.md`](handover/04-operations/05-security.md) - **read before deploying**.

## Contact

CyArt - [inquiry@cyart.io](mailto:inquiry@cyart.io)

## License

Proprietary © CyArt. Internal handover - add a license before external distribution.
