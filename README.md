# BetterMe v2.4 — Life OS with accounts + cloud sync

A personal command center: daily tasks with allocated time, habits, "what are you doing right now?" check-ins, money channels, branching notes, a 731-day roadmap, and a profile with streaks and a heat map.

**New in v2.4** (see `CHANGELOG-v2.4.md` for the full list):

- **Blank start** — new accounts and fresh installs start completely empty (no sample data anywhere), with friendly empty states and a dismissible "Get started" checklist on Today. Existing users' data is never touched.
- **Usernames** — every account has a unique, permanent `@username` plus a phone number, chosen at sign-up (email/password or a one-time claim step on first Google sign-in). Usernames can never be changed. Profile shows your `@username` and a "Find people" search (username + display name only).
- **Editable everything** — tap any label (goal, block titles, habit names, roadmap phases and milestones, channel names, trip names, note titles) or its pencil to edit it in place.
- **Indian banks with logos** — money channels are created from a picker of 28 Indian banks + Cash + custom name; each bank shows its real logo (Clearbit) with an offline monogram fallback. Channels and transactions have full add/edit/delete, and every transaction can carry an optional note.
- **Notes board** — Notes gains a Board view: a large pannable canvas of draggable blocks (positions saved), alongside the tree. Notes can also carry one photo each.
- **Stats comparison** — compare any two periods (This/Last week, This/Last month, or custom dates) across tasks, habits, tracked time and money, with deltas.
- **Habit graphs** — each habit toggles between its heat strip and an 8-week bars chart; the Profile heat map gains month/weekday labels and true completion-ratio greens.
- **Muse chat** — the Muse tab gains a real chat (last 30 messages kept) backed by `POST /api/chat`. It activates only when the app owner sets `ANTHROPIC_API_KEY` on the server; until then it shows a "not switched on" notice and the one-tap computed answers keep working.
- **Layout** — no more empty side corridors: full-bleed on phone, a 1240px shell with filling grids on desktop. New generated logo everywhere.

**New in v2.1** (see `CHANGELOG-v2.1.md` for the full list):

- **Clock suite** — live clock, stopwatch with laps, focus timer (sessions are saved to your record), and simple alarms. Alarms ring only while the app is open on the device — a web app cannot ring in the background.
- **Calendar** — month and week views over your day records; tap any day to see its tasks. Past days are read-only.
- **Stats** — donut charts for task completion (last 28 days) and check-in activity share, drawn from your own data with inline SVG (no chart library, works offline), plus the key numbers.
- **Proper slide-to-remove** — task rows now follow your finger: drag right to complete, left to mark Removed (removed tasks still count as "given" in reports and the heat map). Buttons remain as a fallback.
- **Assistant tab** — one-tap answers computed from your own data ("How is my day?", "Am I over-allocated?", "Habit streaks?", "Money this week?", "Week in review?") plus a copyable text briefing you can paste anywhere. No AI service, no API key, nothing leaves the app.
- **Glass finish** — subtle frosted-glass cards and navigation (with a solid fallback where `backdrop-filter` is unsupported).
- **Google sign-in** — optional; appears only when the owner configures it (see "Owner setup: Google sign-in" below). Email/password always works.
- **MCP agent connector** — connect your own AI agent to your own data (see "Connect your AI agent (MCP)" below).

**v2 adds real accounts and sync.** v1 kept everything in one browser. v2 keeps the same local-first behaviour (the app works fully offline, no account needed) and adds an optional account: log in and your whole app state syncs to MongoDB, so phone and laptop always show the same data.

Developer: **Yuvraj Gupta** · [GitHub](https://github.com/yuvi31dotin) · [LinkedIn](https://www.linkedin.com/in/yuvraj3101/) · [Instagram](https://www.instagram.com/yuv.i.31/) · Support (UPI): **yuvrajguptait@oksbi**

---

## How it is built

```
betterme-v2/
  package.json        <- start script + dependencies (express, mongodb, jsonwebtoken)
  .env.example        <- the only config template — real secrets NEVER go in code
  server/index.js     <- one Node process: API + serves the app
  public/             <- the PWA (same app as v1, plus login + sync)
    index.html
    manifest.webmanifest
    service-worker.js
    icons/
```

One Azure Web App runs everything: the API (`/api/...`) and the app itself.

### What the server stores (per the product plan)

- **users** collection: email, scrypt-hashed password, a unique immutable `username` (unique index), `phone`, plan (`free`/`pro`), settings, created date. Passwords are never stored in plain text. For Google accounts it also stores the Google subject ID (`googleSub`); for the MCP connector it stores only the **SHA-256 hash** of the user's agent token — never the token itself.
- **states** collection: one document per user holding their entire app state as JSON (tasks, habits, check-ins, money, notes, roadmap), with `updatedAt` and a `version` counter.
- The user can **export everything** (`GET /api/export`, or the "Export all my data" button) and **delete their cloud data or whole account** at any time from the Profile tab.

### Why whole-state sync?

The app already keeps its entire state as one JSON object on the device. Syncing that same object — one `GET /api/state`, one `PUT /api/state` — is the simplest design that cannot lose or half-save data: every save is complete, every load is consistent, and there is no per-table sync logic to get wrong. For a personal tracker (one user per account, small data) this is the right trade. If BetterMe ever needs shared/multi-editor data, the path is to split `states` into per-collection documents (tasks, habits, …) behind the same API shape — the frontend would barely change.

### API summary

| Method | Route | What it does |
|---|---|---|
| POST | `/api/auth/signup` | Create account — requires `email`, `password`, a unique `username` and a `phone`; returns a JWT (30-day session). Duplicate username → `409 {"error":"username_taken"}` |
| POST | `/api/auth/login` | Log in, returns a JWT |
| POST | `/api/auth/google` | Google sign-in: verifies a Google ID token server-side (JWKS/RS256), find-or-creates the user, returns a JWT. `501` if Google is not configured. If the account has no username yet, returns `{ needsUsername: true, setupToken }` instead |
| POST | `/api/auth/claim-username` | Finish a first Google sign-in: `{ setupToken, username, phone }` → creates/claims the account and returns a JWT |
| GET | `/api/users/check?u=` | Public username availability check → `{ available, valid }` |
| GET | `/api/users/search?q=` | (JWT auth) Find people by username → up to 10 `{ username, displayName }` |
| POST | `/api/chat` | (JWT auth) Muse-tab chat. `501 {"error":"chat_not_configured"}` until the owner sets `ANTHROPIC_API_KEY`; otherwise replies with the user's own state as context |
| GET | `/api/config` | Public config for the frontend: `{ googleClientId }` (null when Google sign-in is off) |
| POST | `/api/agent-token` | (JWT auth) Mint an MCP agent token — returned once; only its SHA-256 hash is stored |
| DELETE | `/api/agent-token` | (JWT auth) Revoke the agent token |
| POST | `/mcp` | MCP endpoint (JSON-RPC). Auth: `Authorization: Bearer <agent-token>`. Tools: `get_state`, `get_summary`, `update_tasks` |
| GET | `/api/me` | Account info (username, phone, email, plan, settings) |
| GET | `/api/state` | Pull the user's synced app state |
| PUT | `/api/state` | Push (replace) the user's app state |
| GET | `/api/export` | Download ALL user data as one JSON file |
| DELETE | `/api/account-data` | Delete synced life data (login stays) |
| DELETE | `/api/account` | Delete account + all data |
| GET | `/api/health` | `{ ok, db }` status check |

---

## Run it locally (5 minutes)

You need Node.js 18+ (Node 20+ recommended).

```bash
cd betterme-v2
npm install
cp .env.example .env      # then edit .env: fill in MONGODB_URI and JWT_SECRET
npm run dev               # reads .env automatically
```

Open http://localhost:8080 — the app loads. Without a valid `MONGODB_URI` the app still opens and works locally; only login/sync will report "database unavailable".

Generate a JWT secret with:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

---

## Deploy — step by step

You do these three parts yourself, in your own accounts. **Your MongoDB password and connection string are secrets: paste them only into Azure's settings page, never into code, GitHub, or a chat.**

### Part A — MongoDB Atlas (the database, free)

1. Go to https://cloud.mongodb.com and sign in.
2. **Create a cluster**: choose the **M0 FREE** tier, pick a region near you (e.g. Mumbai / ap-south-1 if offered), name it anything (e.g. `betterme`). Wait for it to finish creating.
3. **Create a database user**: left menu → *Database Access* → *Add New Database User* → username + a strong password (save the password in your password manager — you'll need it in the connection string). Role: *Read and write to any database*.
4. **Allow network access**: left menu → *Network Access* → *Add IP Address* → **Allow access from anywhere (0.0.0.0/0)** → Confirm.
   ⚠️ Security note: 0.0.0.0/0 means "any IP may *try* to connect" — they still need the database username + password, and Azure's app servers don't have one fixed IP you could whitelist instead, so this is the standard setting for this setup. Your protection is the strong database password. Don't share it.
5. **Get the connection string**: *Database* → your cluster → **Connect** → **Drivers** → copy the string. It looks like:
   `mongodb+srv://YOURUSER:YOURPASSWORD@betterme.xxxxx.mongodb.net/?retryWrites=true&w=majority`
   Replace `YOURPASSWORD` with the real password from step 3. Keep this string private — it's the key to the database.

### Part B — Azure Web App (the server)

1. Go to https://portal.azure.com and sign in (your student credits apply here).
2. **Create a resource → Web App**. Settings:
   - Name: something like `betterme-yuvi` (this becomes `betterme-yuvi.azurewebsites.net`)
   - Publish: **Code** · Runtime stack: **Node 20 LTS** · Operating System: **Linux**
   - Region: near you (e.g. Central India)
   - Pricing plan: the cheapest/free tier your credits allow (Free F1 or Basic B1). You can change it later.
   - Create it and wait for deployment to finish.
3. **Set the secrets**: open the Web App → *Settings → Environment variables* (older portal: *Configuration → Application settings*) → add:
   - `MONGODB_URI` = the connection string from Part A (paste it here, only here)
   - `JWT_SECRET` = a long random string (generate one with the command in "Run it locally")
   - Save. The app restarts automatically.
4. **Deploy this code** — simplest reliable route for a first deploy is the **zip deploy**:
   - On your computer, open a terminal in the `betterme-v2` folder and make a zip of everything **except** `node_modules` and `.env` (neither should ever be uploaded).
   - In the Azure portal, open your Web App → *Advanced Tools (Kudu)* → *Go* → menu *Tools → Zip Push Deploy* → drag the zip in. Azure runs `npm install` and starts the app with `npm start`.
   - (Alternative for later: connect the Web App's *Deployment Center* to your GitHub repo so every push auto-deploys.)
5. **Test**: open `https://YOUR-APP-NAME.azurewebsites.net/api/health` — you want `{"ok":true,"db":"connected"}`. Then open the app itself, go to **Profile → Account & sync**, create an account, and confirm the sync status says "synced".

### Part C — Your domain yuvi31.in (Hostinger → Azure)

Goal: `app.yuvi31.in` (recommended) or the bare `yuvi31.in` opens your Azure app, with free HTTPS.

1. In Azure: open the Web App → *Settings → Custom domains* → **Add custom domain**. Enter `app.yuvi31.in`. Azure shows you the exact DNS records to create — typically:
   - a **CNAME** record: `app` → `YOUR-APP-NAME.azurewebsites.net`
   - a **TXT** record for ownership proof: `asuid.app` → a long verification value Azure gives you
2. In **Hostinger** (hPanel → Domains → yuvi31.in → DNS / Nameservers → DNS records): add exactly those two records. DNS can take a few minutes to a few hours to propagate.
3. Back in Azure, click **Validate/Add** until the domain shows as secured. Then in the same Custom domains page, add Azure's **free managed certificate** (App Service Certificate = free option) for the domain and bind it, so the site opens on `https://` without warnings.
4. (Optional) For the bare domain `yuvi31.in` itself, Azure will ask for an **A record** + TXT instead of a CNAME — follow the values Azure shows for that name.
5. Open `https://app.yuvi31.in` on your phone → browser menu → **Add to Home Screen**. BetterMe is now an installed app on your own domain.

---

## Data & privacy promises (also the product plan)

- Local-first: no account = nothing leaves the device.
- With an account: only login info, settings, subscription status, and the synced state live on the server — always exportable, always deletable by the user.
- Bring-your-own-AI (shipped in v2.1): the user's own AI agent connects to their data over MCP with a personal token; the service never stores data "inside" an agent, and stores only a hash of the token.

---

## Owner setup: Google sign-in (optional, one-time)

Google sign-in is **off** until you configure it. Email/password login always works. To turn it on:

1. Go to the [Google Cloud Console](https://console.cloud.google.com/) and create (or pick) a project.
2. **APIs & Services → Credentials → Create credentials → OAuth 2.0 Client ID**, application type **Web application**.
3. Under **Authorized JavaScript origins**, add:
   - `https://app.yuvi31.in`
   - `http://localhost` (for local testing)
4. Create it and copy the **Client ID** (it ends in `.apps.googleusercontent.com`). The client ID is not a secret — the browser needs it. There is no client secret involved in this flow.
5. In the Azure portal: your Web App → *Settings → Environment variables* → add **`GOOGLE_CLIENT_ID`** = the Client ID → Save (the app restarts).
6. Redeploy (or just restart — the frontend reads the ID from `GET /api/config` at runtime). The "Sign in with Google" button now appears on the Profile → Account card.

How it works: the browser obtains an ID token from Google Identity Services and posts it to `POST /api/auth/google`. The server verifies the token itself — RS256 signature against Google's JWKS (`https://www.googleapis.com/oauth2/v3/certs`, cached for an hour), plus audience, issuer and expiry checks — using only Node's built-in `crypto`. No extra dependencies. If `GOOGLE_CLIENT_ID` is not set, the endpoint returns `501` and the button stays hidden.

---

## Connect your AI agent (MCP)

BetterMe ships a minimal [Model Context Protocol](https://modelcontextprotocol.io/) server so **your own** AI agent can work with **your own** data:

1. In BetterMe: **Profile → Connect your AI agent → Generate token**. Copy the token immediately — it is shown once (it is also kept in your app state on your own devices so you can re-copy the config from this phone/browser; the server stores only a hash).
2. Paste the ready-made config snippet into your MCP client. It looks like:

   ```json
   {
     "mcpServers": {
       "betterme": {
         "url": "https://app.yuvi31.in/mcp",
         "headers": { "Authorization": "Bearer bm_..." }
       }
     }
   }
   ```

3. Your agent can now call three tools:
   - `get_state` — your full synced state JSON.
   - `get_summary` — a digest: latest day's tasks with statuses, habit streaks, money totals by channel, your goal.
   - `update_tasks` — set task statuses (`working` / `done` / `removed`) on your latest recorded day, matched by title. `removed` only flags a task — it stays counted as given, exactly like swiping it away in the app.
4. **Revoke** any time from the same Profile section; connected agents stop working immediately.

Privacy shape: the agent connects to your data **on your account on this server** — BetterMe stores no agent data and learns nothing about your agent. Keep the token secret: anyone holding it can read your state and update your tasks.

**Transport caveat (honest note):** `/mcp` implements the request/response JSON-RPC-over-POST form of MCP (`initialize`, `tools/list`, `tools/call`, `ping`, single messages and batches). It does **not** implement the SSE/streaming half of the streamable-HTTP transport, server-initiated messages, or OAuth-based MCP auth (it uses the bearer token above). Clients that require streaming or server-sent events may not be compatible.

---

## Licence / support

Built by Yuvraj Gupta. If BetterMe helps you, you can support development via UPI: **yuvrajguptait@oksbi**.
