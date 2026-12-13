# Soundwalk MCP server

Lets Claude manage the band admin: gigs, availability, money, songs and set lists. It runs inside the site at **`https://soundwalk.uk/api/mcp`**, so it works from the Claude app (web and phone) and from Claude Code. You sign in with your normal Soundwalk admin account.

## Connect it

**Claude app (web, desktop, iPhone/Android):** in claude.ai go to Settings → Connectors → Add custom connector. Name it `Soundwalk`, enter the URL `https://soundwalk.uk/api/mcp` and click Add, then Connect. A Soundwalk sign-in page opens. Log in and click Allow. Connectors you add on the web also show up in the mobile app.

**Claude Code:**

```bash
claude mcp add --transport http soundwalk https://soundwalk.uk/api/mcp
```

Then run `/mcp` in Claude Code, choose `soundwalk` and authenticate. The same sign-in page opens in your browser.

Each band member signs in with their own admin account. Sign-ins last 30 days and renew themselves while they're in use. To cut everyone off at once, rotate `JWT_SECRET`, which also logs everyone out of the admin site.

## Tools

| Tool | What it does |
| --- | --- |
| `list_gigs` | Gigs (including private) with fees and splits, filtered by date range or venue |
| `get_gig` | One gig with all fields and internal notes |
| `check_availability` | For each day in a range: booked gigs plus events on the band's Google calendars |
| `create_gig` | Books a gig (adds a Google Calendar event and sends a "gig booked" push). Refuses on a clash unless `allowClash` is set |
| `update_gig` | Changes only the fields you pass (and updates the calendar event) |
| `cancel_gig` | Deletes a gig and sends a "gig cancelled" push. The venue name has to be repeated as a check |
| `revenue_summary` | Same totals as the admin Revenue page, monthly/quarterly/yearly/all |
| `payslip` | One member's gigs, shares, total and cash total for a month |
| `search_songs` / `get_song` | Song library search; `get_song` includes lyrics |
| `list_setlists` / `save_setlist` | Saved set lists with running times; create or overwrite one from song ids |

## How it works

- `api/mcp.ts` is one Vercel function that serves both the MCP endpoint (stateless Streamable HTTP) and a small OAuth 2.1 server. `vercel.json` rewrites `/.well-known/oauth-*` and `/api/oauth/*` to it.
- OAuth: dynamic client registration (stateless, with redirect URIs limited to Claude's callback and localhost for Claude Code), PKCE S256, single-use codes, rotating refresh tokens. Used codes and refresh tokens are recorded in the `oauth_used_tokens` collection, which has a TTL index.
- OAuth tokens are signed with a key derived from `JWT_SECRET`, not `JWT_SECRET` itself, so the site API never accepts them as admin tokens.
- The tools call the site's own `/api` endpoints with a 10-minute admin token for the signed-in user. This means the MCP follows the same rules as the admin pages, including calendar sync and push notifications.
- To stay within the Hobby plan's limit of 12 functions, `/api/media-asset` is now served by the media function, through a rewrite. Its URL hasn't changed.
- Optional env vars: `MCP_BASE_URL` pins the public base URL; it's otherwise taken from the request host. `MCP_API_BASE_URL` sets where the tools call `/api`.

## Local stdio version (optional)

`mcp/server.ts` runs the same tools over stdio against any deployment, logging in with a username and password:

```bash
claude mcp add soundwalk-local \
  -e SOUNDWALK_BASE_URL=http://localhost:3000 \
  -e SOUNDWALK_USERNAME=... -e SOUNDWALK_PASSWORD=... \
  -- npx tsx /path/to/soundwalk2/mcp/server.ts
```

`npm run typecheck:mcp` type-checks it.
