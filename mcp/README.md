# Soundwalk MCP server

A local [MCP](https://modelcontextprotocol.io) server that lets Claude manage the band admin through the site's existing `/api` endpoints. It runs on your machine over stdio and logs in with a normal admin account, so the backend is unchanged.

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

## Configuration

| Variable | Purpose |
| --- | --- |
| `SOUNDWALK_BASE_URL` | Defaults to `https://soundwalk.uk`. Use `http://localhost:3000` (or wherever `vercel dev` runs) to test against local data |
| `SOUNDWALK_USERNAME` / `SOUNDWALK_PASSWORD` | Admin login. The server logs in again by itself when the token expires |
| `SOUNDWALK_TOKEN` | Optional: an existing admin JWT instead of a password |

### Claude Code

```bash
claude mcp add soundwalk \
  -e SOUNDWALK_USERNAME=... -e SOUNDWALK_PASSWORD=... \
  -- npx tsx /path/to/soundwalk2/mcp/server.ts
```

### Claude Desktop

Add this to `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "soundwalk": {
      "command": "npx",
      "args": ["tsx", "/path/to/soundwalk2/mcp/server.ts"],
      "env": {
        "SOUNDWALK_USERNAME": "...",
        "SOUNDWALK_PASSWORD": "..."
      }
    }
  }
}
```

Run `npm install` in the repo first. `npm run typecheck:mcp` type-checks the server.

## Notes

- The API only accepts requests whose `Origin` is the site or localhost, so the client sends the base URL's origin. That header is a browser CSRF guard; the admin JWT is still what authorises each call.
- Dates are UK dates (`YYYY-MM-DD`, Europe/London) and money is GBP, the same as the admin UI.
- The calendar, revenue and duration logic is imported from `src/pages/admin`, so the MCP and the admin pages give the same answers.
