# BetterMe v2.1 — Changelog

Released as a drop-in upgrade over v2.0. Same server, same database shape,
same sync format — existing accounts and data keep working untouched.
New state fields (`alarms`, `focusSessions`, `agentToken`) are added
automatically the first time the new app opens.

## Added

### Life OS features (ported into the standalone app)

- **Clock tab** — live local clock (with Delhi time alongside), stopwatch
  with laps, and a focus timer (10/15/25/45/60 min presets). A completed
  focus session asks for an optional note and is saved into your state.
  Alarms: add time + label; they ring (banner + vibration where supported)
  only while the app is open — this limitation is stated in the UI.
- **Calendar tab** — month grid and week view over your recorded days
  (tasks done/total per day). Tapping a day shows that day's tasks and
  habits read-only; past days cannot be edited from here.
- **Stats tab** — two inline-SVG donut charts computed from your own state:
  task completion over the last 28 days (removed tasks count as given) and
  check-in activity share by tracked minutes — plus a numeric summary
  (tasks all-time, focus time, money in/out, notes, roadmap progress).
  No external chart library; works fully offline.
- **Assistant tab** — one-tap questions answered from your real state:
  "How is my day?", "Am I over-allocated?", "Habit streaks?",
  "Money this week?", "Week in review?" — plus a copyable plain-text
  briefing. No external AI calls and no API keys anywhere.
- **Glass finish** — cards and the bottom nav use subtle frosted glass
  (`backdrop-filter`) over a soft monochrome gradient, with a solid-colour
  fallback on browsers without support.

### Proper slide-to-remove

- Task rows now use pointer events and **follow the finger/cursor** while
  dragging (mouse included). Drag right past 80px = complete; drag left
  past 80px = mark Removed, with green/red action reveals underneath.
- Removed tasks leave the list but stay counted as "given" in the Daily
  Report, stats and heat map — unchanged rules, better gesture.
- The existing buttons (check, Start, ✕) remain as a fallback, and
  working/orange + start stamp and complete/green + finish stamp behave
  exactly as before.

### Google sign-in

- `GET /api/config` returns `{ googleClientId }` for the frontend.
- `POST /api/auth/google` verifies Google ID tokens **server-side** using
  only Node's built-in `crypto`: JWKS fetched from
  `https://www.googleapis.com/oauth2/v3/certs` (cached 1h), RS256
  signature check, plus `aud` (= `GOOGLE_CLIENT_ID`), `iss` and `exp`
  validation. **No new dependencies.**
- Find-or-create user by Google `sub`/email; issues the same 30-day JWT
  session as password login. Existing email accounts are linked by email.
- If `GOOGLE_CLIENT_ID` is unset: the endpoint returns `501` and the
  frontend hides the Google button. Email/password auth is unchanged.
- Owner setup steps are in `README.md` ("Owner setup: Google sign-in").

### MCP agent connector ("bring your own AI")

- `POST /api/agent-token` (JWT login required) mints a per-user agent
  token; only its SHA-256 hash is stored. `DELETE /api/agent-token`
  revokes it. Generating a new token replaces the old one.
- `POST /mcp` — a minimal MCP server (JSON-RPC: `initialize`,
  `tools/list`, `tools/call`, `ping`; single and batched messages),
  authenticated with `Authorization: Bearer <agent-token>`:
  - `get_state` — the user's full synced state JSON.
  - `get_summary` — latest day's tasks with statuses, habit streaks,
    money totals by channel, goal text.
  - `update_tasks` — strictly validated status updates (`working` /
    `done` / `removed`) for the latest recorded day, matched by title.
- Profile gains a **"Connect your AI agent"** section: generate/revoke,
  the `/mcp` endpoint URL, and a ready-to-paste MCP client config.
- The agent connects to the user's data on the user's own server account;
  BetterMe stores no agent data.
- Caveat: this is the plain JSON-RPC POST transport — no SSE/streaming,
  no server-initiated messages. Documented in `README.md`.

## Changed

- Bottom navigation now has 11 tabs (added Calendar, Clock, Stats,
  Assistant); it scrolls horizontally on narrow screens, as before.
- Service worker cache bumped to `betterme-v2.1` and it now explicitly
  bypasses `/mcp` as well as `/api/` (neither is ever cached).
- `/api/me` and `/api/export` no longer return the agent-token hash
  (projection hardened).
- `package.json` version → 2.1.0. Dependencies unchanged.

## Notes / limitations

- Focus-timer and stopwatch state are in-memory: reloading the page
  resets a running timer (completed focus sessions are saved, as before
  for all other data).
- MCP `update_tasks` stamps start/finish minutes in server time (UTC);
  the app re-stamps locally the next time the task is touched on a device.
- Google sign-in requires the owner to set `GOOGLE_CLIENT_ID` in Azure
  (see README); until then the app behaves exactly like v2.0.
