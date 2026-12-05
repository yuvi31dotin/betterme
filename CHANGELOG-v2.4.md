# BetterMe v2.4 — Changelog

Released as a manual upload over v2.3 (same repo, same Azure Web App, same
MongoDB). Upload the files, wait for the GitHub Actions deploy to go green,
hard-refresh once (the service worker cache is now `betterme-v2.4`).

## New

- **Usernames (server + app).** Sign-up now requires a unique `username`
  (3–20 chars, lowercase letters/digits/`_`/`.`, starting with a letter) and
  a `phone` (10–15 digits). A unique index enforces one owner per username;
  duplicates get `409 {"error":"username_taken"}`. **Usernames are
  permanent** — no endpoint changes them. Google sign-in: accounts without
  a username get `{needsUsername:true}` + a 15-minute setup token, finished
  via `POST /api/auth/claim-username`. New endpoints: `GET
  /api/users/check?u=` (public availability), `GET /api/users/search?q=`
  (JWT; returns `@username` + display name only). Profile shows your
  `@username` and a Find people search.
- **Muse chat (server + app).** `POST /api/chat` (JWT). Without
  `ANTHROPIC_API_KEY` on the server it replies `501 chat_not_configured`
  and the app shows "Chat isn't switched on yet — the app owner needs to
  add the AI key." With a key, it answers with a compact summary of the
  user's own state as context (model: `AI_MODEL` env or
  `claude-haiku-4-5-20251001`, no new dependencies). The Muse tab keeps
  the last 30 messages in state; the one-tap computed answers are unchanged.
- **Blank start.** `defaultState()` is empty — no sample blocks, habits,
  roadmap, channels, notes, trips or flaws, and no pre-filled goal. Every
  empty surface has a friendly empty state with an add action, and Today
  shows a dismissible "Get started" checklist (Set your goal / Add your
  first block / Add your first habit, auto-ticking). Migration only *adds*
  the new fields (`chat`, `notesBoard`, money shape) to existing states —
  nobody's data is wiped or re-seeded.
- **Indian banks with real logos.** Channel creation is a picker: Cash, 28
  Indian banks (State Bank of India, HDFC, ICICI, Axis, Kotak Mahindra,
  Punjab National Bank, Bank of Baroda, Canara, Union Bank of India, Bank
  of India, IDBI, YES BANK, IndusInd, Federal, RBL, Bandhan, AU Small
  Finance, Ujjivan Small Finance, Indian Bank, Central Bank of India, Bank
  of Maharashtra, Punjab & Sind, UCO, Indian Overseas, J&K, Paytm Payments,
  Airtel Payments, Jio Payments) and a custom name. Logos load from
  Clearbit by bank domain; if the image fails (including fully offline) a
  monogram tile with the bank's initials shows instead.
- **Money CRUD + expense notes.** Transactions can be edited and deleted;
  channels can be renamed inline and deleted (with a confirm that warns
  their entries go too). The transaction form gains an optional Note field
  ("Add a note", directly under the category) that saves on the entry and
  shows in the list.
- **Notes board.** Notes tab toggles Tree | Board. The board is a
  2000×1400 dotted-grid canvas in a scrollable viewport: "Add block"
  creates a card, drag it by its header (positions persist in
  `state.notesBoard`), click to edit title/body, per-block delete. Notes
  can also carry one photo each (downscaled to 1200px, stored in state).
- **Stats comparison.** Period A vs Period B (This week / Last week / This
  month / Last month / Custom dates): tasks given, done, completion %,
  habit logs, tracked minutes, money in, money out — side by side with
  ▲/▼ deltas (money-out deltas are inverted: less spent is up).
- **Habit graph toggle.** Per habit: Heat | Bars. Bars = days done per
  week for the last 8 Mon–Sun weeks, inline SVG, 0–7 scale. The choice is
  saved per habit.
- **Heat map labels.** Profile heat map gains month labels on top and
  Mon/Wed/Fri labels on the left; cell colour is green intensity by the
  day's completion ratio (none/0% = faint neutral, partial = light/medium
  green, 100% = deepest green). Still tap-to-open in Calendar.

## Changed

- **Layout.** The empty side corridors are gone: phone is full-bleed with
  consistent padding; desktop (≥1024px) uses a 1240px shell and the grids
  actually fill it (Stats donuts go three-across, the compare table is
  full width).
- **Editable text everywhere.** Goal (existing), schedule block titles and
  sub-lines on Today (plus a "+ sub-line" affordance), template blocks,
  habit names, flaw names, roadmap phase titles and milestone titles,
  money channel names, trip names and note titles — tap the text or the
  pencil, edit inline, Enter/blur saves through the normal state + sync.
- **Branding.** New generated logo (`public/assets/logo.png`) replaces the
  old SVG in the header, drawer, login screen, About and favicon; new
  owner photo and a tightly-cropped support QR in About.
- **Server.** JSON body limit raised 2mb → 8mb (states now carry note/goal
  photos). MCP server version reports 2.4.0; tools unchanged.

## Owner setup notes

- Chat stays OFF until `ANTHROPIC_API_KEY` is set in Azure → Web App →
  Settings → Environment variables (optionally `AI_MODEL`). Nothing else
  changes.
- Google sign-in still needs `GOOGLE_CLIENT_ID` (unchanged from v2.1).
- Existing accounts created before v2.4 have no username: email/password
  users keep working as-is; a Google user without a username is asked to
  claim one on next sign-in.
- Clearbit logos need internet the first time; the monogram fallback
  covers offline use permanently.
