# BetterMe — Product & Data Storage Plan

Developer: Yuvraj Gupta · GitHub: https://github.com/yuvi31dotin · LinkedIn: https://www.linkedin.com/in/yuvraj3101/ · Instagram: https://www.instagram.com/yuv.i.31/

## The idea

BetterMe is a personal command-center app: daily tasks with allocated time, habit tracking, "what are you doing right now?" check-ins, money channels, notes, a long-term roadmap and a profile with streaks and a heat map.

Commercial model: **Bring Your Own AI.** Users connect BetterMe to the AI agent they already use (ChatGPT, Claude, Gemini, Muse, Kimi, or any MCP-capable agent). Their agent reads their BetterMe data and answers questions like "how much of today's tasks are done?" — the developer runs no AI infrastructure and pays no AI API bills.

## Data storage — the decision

An AI agent is not a database: agent memory is partial and unreliable, so user data is **never** stored "inside" an agent. The agent connects to the data; it does not hold it.

- **v1 (this repo, now): Local-first.** All app data lives in the user's own browser storage (localStorage) on their device. Nothing is uploaded anywhere. Export JSON / Import JSON buttons let the user back up and move their data — the user owns the only copy.
- **v2: Accounts + optional sync.** The service stores only what it must: account login (email + securely hashed password, or Google sign-in), subscription/license status, and app settings. Life data (tasks, habits, money) syncs only if the user opts in, encrypted in transit, and stays exportable and deletable by the user at any time.
- **v3: AI connector (MCP).** BetterMe exposes the user's own data to their chosen AI agent through an MCP connector, authorized by the user. The agent can read (and, with permission, log) their data. The developer stores no copy of the life data the agent reads.

This split is the business: near-zero storage liability and near-zero running cost for the developer, full data ownership for the user.

## Money path (no Play Store)

1. Free PWA distributed from this repo via GitHub Pages — installable on phone and laptop, no store fees.
2. Support: UPI / Razorpay support link inside the app (About section).
3. Pro tier (later): cloud sync + AI connector + advanced stats, sold via a payment page with license activation.
4. Ads only if traffic ever justifies them — not a v1 concern.

## Roadmap

- [x] v1 standalone PWA in this repo
- [ ] Enable GitHub Pages and share the first link
- [ ] v2 accounts + opt-in sync
- [ ] v3 MCP connector for bring-your-own-AI
