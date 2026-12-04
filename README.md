# BetterMe v2 — Life OS with accounts + cloud sync

A personal command center: daily tasks with allocated time, habits, "what are you doing right now?" check-ins, money channels (SBI / Bank of Baroda / Indian Bank), branching notes, a 731-day roadmap, and a profile with streaks and a heat map.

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

- **users** collection: email, scrypt-hashed password, plan (`free`/`pro`), settings, created date. Passwords are never stored in plain text.
- **states** collection: one document per user holding their entire app state as JSON (tasks, habits, check-ins, money, notes, roadmap), with `updatedAt` and a `version` counter.
- The user can **export everything** (`GET /api/export`, or the "Export all my data" button) and **delete their cloud data or whole account** at any time from the Profile tab.

### Why whole-state sync?

The app already keeps its entire state as one JSON object on the device. Syncing that same object — one `GET /api/state`, one `PUT /api/state` — is the simplest design that cannot lose or half-save data: every save is complete, every load is consistent, and there is no per-table sync logic to get wrong. For a personal tracker (one user per account, small data) this is the right trade. If BetterMe ever needs shared/multi-editor data, the path is to split `states` into per-collection documents (tasks, habits, …) behind the same API shape — the frontend would barely change.

### API summary

| Method | Route | What it does |
|---|---|---|
| POST | `/api/auth/signup` | Create account, returns a JWT (30-day session) |
| POST | `/api/auth/login` | Log in, returns a JWT |
| GET | `/api/me` | Account info (email, plan, settings) |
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
- v3 (planned): bring-your-own-AI via an MCP connector — the user's own AI agent connects to their data; the service never stores data "inside" an agent.

## Licence / support

Built by Yuvraj Gupta. If BetterMe helps you, you can support development via UPI: **yuvrajguptait@oksbi**.
