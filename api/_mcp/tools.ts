import { DateTime } from "luxon";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { SoundwalkApiClient } from "./apiClient.js";
import { buildDiaryEvents, eventsOnDay, CALENDAR_ZONE } from "../../src/pages/admin/calendar.js";
import { buildRevenueSummary } from "../../src/pages/admin/revenue.js";
import type {
  Gig,
  GoogleCalendarFeed,
  SavedSetList,
  Singer,
  Song,
} from "../../src/pages/admin/types.js";

// Mirrors src/pages/admin/songs.ts (that module touches window, so the API can't import it).
const SINGERS: Singer[] = ["Ross", "Keith", "Barry"];

function parseDurationToSeconds(value?: string) {
  if (!value?.trim()) return 0;
  const parts = value.split(":").map((p) => Number(p.trim())).filter(Number.isFinite);
  if (parts.length === 1) return parts[0];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) {
    const [h, m, s] = parts;
    // "3:45:00" is how some durations were stored for 3m45s.
    return s === 0 && h < 15 ? h * 60 + m : h * 3600 + m * 60 + s;
  }
  return 0;
}

function formatDuration(totalSeconds: number) {
  const safe = Math.max(0, Math.round(totalSeconds));
  const h = Math.floor(safe / 3600);
  const m = Math.floor((safe % 3600) / 60);
  const s = String(safe % 60).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}

const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD")
  .describe("Date as YYYY-MM-DD (UK date)");
const time24 = z
  .string()
  .regex(/^\d{2}:\d{2}$/, "Use HH:mm")
  .describe("Start time as 24h HH:mm, UK time");
const member = z.enum(SINGERS as [Singer, ...Singer[]]);

function json(value: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }] };
}

function fail(message: string): CallToolResult {
  return { content: [{ type: "text", text: message }], isError: true };
}

function ukDate(value: string) {
  // Mongo stores instants; the UK booking date is what the band means by "date".
  return DateTime.fromISO(value, { zone: CALENDAR_ZONE }).toISODate()!;
}

function normalizeGig(gig: Gig): Gig {
  return { ...gig, _id: gig._id?.toString(), date: ukDate(gig.date) };
}

function money(value: unknown) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function memberShare(gig: Gig, who: Singer) {
  return money(
    who === "Ross"
      ? gig.paymentSplitRoss
      : who === "Keith"
        ? gig.paymentSplitKeith
        : gig.paymentSplitBarry,
  );
}

const gigFields = {
  venue: z.string().min(1).describe("Venue name"),
  date: isoDate,
  startTime: time24.optional(),
  description: z.string().optional().describe("Public description shown on the website"),
  fee: z.number().nonnegative().optional().describe("Total fee in GBP"),
  paymentMethod: z.enum(["Cash", "Bank Transfer", ""]).optional(),
  paymentSplit: z
    .enum(["Even", "Customise"])
    .optional()
    .describe("Even splits the fee three ways; Customise uses the per-member amounts"),
  paymentSplitRoss: z.number().nonnegative().optional(),
  paymentSplitKeith: z.number().nonnegative().optional(),
  paymentSplitBarry: z.number().nonnegative().optional(),
  privateEvent: z.boolean().optional().describe("Private events are hidden from the public site"),
  postersNeeded: z.boolean().optional(),
  internalNotes: z
    .string()
    .optional()
    .describe("Band-only notes; also used as the Google Calendar event description"),
};

export function registerTools(server: McpServer, api: SoundwalkApiClient) {
  async function fetchGigs() {
    const gigs = await api.request<Gig[]>("GET", "/api/gigs");
    return gigs.map(normalizeGig);
  }

  async function fetchGig(id: string) {
    const gig = (await fetchGigs()).find((g) => g._id === id);
    if (!gig) throw new Error(`No gig with id ${id}`);
    return gig;
  }

  async function fetchSongs() {
    return api.request<Song[]>("GET", "/api/songs");
  }

  async function availability(from: string, to: string) {
    const start = DateTime.fromISO(from, { zone: CALENDAR_ZONE }).startOf("day");
    const end = DateTime.fromISO(to, { zone: CALENDAR_ZONE }).endOf("day");
    if (!start.isValid || !end.isValid || end < start) throw new Error("Invalid date range");
    if (end.diff(start, "days").days > 62) throw new Error("Range too long (max 62 days)");

    const [gigs, feed] = await Promise.all([
      fetchGigs(),
      api.request<GoogleCalendarFeed>("GET", "/api/google-events", {
        query: { timeMin: start.toISO()!, timeMax: end.toISO()! },
      }),
    ]);
    const events = buildDiaryEvents(gigs, Array.isArray(feed) ? feed : feed.items);
    const days = [];
    for (let day = start; day <= end; day = day.plus({ days: 1 })) {
      const onDay = eventsOnDay(events, day);
      days.push({
        date: day.toISODate(),
        weekday: day.toFormat("cccc"),
        free: onDay.length === 0,
        gigs: onDay
          .filter((e) => e.gig)
          .map((e) => ({ id: e.gig!._id, venue: e.gig!.venue, startTime: e.gig!.startTime ?? null })),
        calendarEvents: onDay
          .filter((e) => !e.gig)
          .map((e) => ({
            title: e.title,
            allDay: e.allDay,
            start: e.allDay ? undefined : e.start.toFormat("HH:mm"),
            end: e.allDay ? undefined : e.end.toFormat("HH:mm"),
          })),
      });
    }
    const diagnostics = Array.isArray(feed) ? null : feed.diagnostics;
    const problems = [
      ...(diagnostics?.sources ?? []).filter((s) => !s.ok).map((s) => s.calendarId),
      diagnostics?.fetchError,
    ].filter(Boolean);
    return {
      days,
      warning: problems.length
        ? `Some band calendars could not be read (${problems.join("; ")}), so availability may be incomplete.`
        : undefined,
    };
  }

  // ---------- Gigs ----------

  server.registerTool(
    "list_gigs",
    {
      title: "List gigs",
      description:
        "List the band's gigs (including private ones) with fees and splits. Filter by UK date range and/or venue text.",
      inputSchema: {
        from: isoDate.optional().describe("Earliest date, inclusive. Defaults to today."),
        to: isoDate.optional().describe("Latest date, inclusive"),
        venue: z.string().optional().describe("Case-insensitive venue substring"),
        includePast: z.boolean().optional().describe("Ignore the default 'from today' filter"),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ from, to, venue, includePast }) => {
      const today = DateTime.now().setZone(CALENDAR_ZONE).toISODate()!;
      const lower = from ?? (includePast ? undefined : today);
      const gigs = (await fetchGigs()).filter(
        (g) =>
          (!lower || g.date >= lower) &&
          (!to || g.date <= to) &&
          (!venue || g.venue.toLowerCase().includes(venue.toLowerCase())),
      );
      return json({ count: gigs.length, gigs });
    },
  );

  server.registerTool(
    "get_gig",
    {
      title: "Get gig",
      description: "Get one gig by id, with all fields including internal notes.",
      inputSchema: { id: z.string() },
      annotations: { readOnlyHint: true },
    },
    async ({ id }) => json(await fetchGig(id)),
  );

  server.registerTool(
    "check_availability",
    {
      title: "Check availability",
      description:
        "Check which days the band is free. Combines booked gigs with events on the band members' Google calendars (absences, holidays). A day is free when nothing is on it.",
      inputSchema: {
        from: isoDate,
        to: isoDate.optional().describe("End of range, inclusive. Defaults to 'from'. Max 62 days."),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ from, to }) => json(await availability(from, to ?? from)),
  );

  server.registerTool(
    "create_gig",
    {
      title: "Book a gig",
      description:
        "Create a gig. This also adds it to the band Google Calendar and sends a 'gig booked' push notification to the band. Refuses if the day is not free unless allowClash is true.",
      inputSchema: {
        ...gigFields,
        allowClash: z
          .boolean()
          .optional()
          .describe("Book even if the day already has a gig or calendar event"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async ({ allowClash, ...gig }) => {
      let warning: string | undefined;
      if (!allowClash) {
        const result = await availability(gig.date, gig.date);
        warning = result.warning;
        if (!result.days[0].free) {
          return fail(
            `Not booked: ${gig.date} is not free.\n${JSON.stringify(result.days[0], null, 2)}\nAsk the user, then retry with allowClash: true if they still want it.`,
          );
        }
      }
      const saved = await api.request<Gig>("POST", "/api/gigs", {
        body: { ...gig, paymentSplit: gig.paymentSplit ?? "Even", fee: gig.fee ?? 0 },
      });
      return json({ booked: normalizeGig(saved), warning });
    },
  );

  server.registerTool(
    "update_gig",
    {
      title: "Update gig",
      description:
        "Change fields on an existing gig. Only the fields you pass are changed. Also updates the Google Calendar event.",
      inputSchema: {
        id: z.string(),
        ...Object.fromEntries(
          Object.entries(gigFields).map(([key, schema]) => [key, schema.optional()]),
        ) as { [K in keyof typeof gigFields]: z.ZodOptional<(typeof gigFields)[K]> },
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    async ({ id, ...changes }) => {
      // The API's PUT replaces every field, so merge with the current gig first.
      const current = await fetchGig(id);
      const defined = Object.fromEntries(
        Object.entries(changes).filter(([, v]) => v !== undefined),
      );
      const saved = await api.request<Gig>("PUT", "/api/gigs", {
        body: { ...current, ...defined, _id: id },
      });
      return json({ updated: normalizeGig(saved) });
    },
  );

  server.registerTool(
    "cancel_gig",
    {
      title: "Cancel gig",
      description:
        "Permanently delete a gig, remove its Google Calendar event and send a 'gig cancelled' push notification to the band. Always confirm with the user first.",
      inputSchema: {
        id: z.string(),
        confirmVenue: z
          .string()
          .describe("The gig's venue name, repeated as a safety check"),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    async ({ id, confirmVenue }) => {
      const gig = await fetchGig(id);
      if (gig.venue.trim().toLowerCase() !== confirmVenue.trim().toLowerCase()) {
        return fail(`Not cancelled: gig ${id} is at "${gig.venue}", not "${confirmVenue}".`);
      }
      await api.request("DELETE", "/api/gigs", { query: { id } });
      return json({ cancelled: gig });
    },
  );

  // ---------- Money ----------

  server.registerTool(
    "revenue_summary",
    {
      title: "Revenue summary",
      description:
        "Total gig fees over a date range, bucketed monthly, quarterly, yearly or all-time. Same numbers as the admin Revenue page.",
      inputSchema: {
        from: isoDate.optional(),
        to: isoDate.optional(),
        granularity: z.enum(["monthly", "quarterly", "yearly", "all"]).default("monthly"),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ from, to, granularity }) =>
      json(
        buildRevenueSummary({
          gigs: await fetchGigs(),
          granularity,
          revenueStart: from ?? "",
          revenueEnd: to ?? "",
        }),
      ),
  );

  server.registerTool(
    "payslip",
    {
      title: "Member payslip",
      description:
        "One band member's pay for a calendar month: each gig with their share, the total, and how much was paid in cash.",
      inputSchema: {
        member,
        month: z.string().regex(/^\d{4}-\d{2}$/, "Use YYYY-MM"),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ member: who, month }) => {
      const gigs = (await fetchGigs()).filter((g) => g.date.startsWith(month));
      const lines = gigs.map((g) => ({
        date: g.date,
        venue: g.venue,
        paymentMethod: g.paymentMethod || null,
        share: memberShare(g, who),
      }));
      const total = lines.reduce((s, l) => s + l.share, 0);
      const cash = lines.filter((l) => l.paymentMethod === "Cash").reduce((s, l) => s + l.share, 0);
      return json({ member: who, month, gigs: lines, total, cashTotal: cash });
    },
  );

  // ---------- Songs ----------

  server.registerTool(
    "search_songs",
    {
      title: "Search songs",
      description:
        "Search the band's song library (without lyrics). Filter by text in title/artist, singer and backing track.",
      inputSchema: {
        query: z.string().optional(),
        singer: member.optional(),
        backingTrack: z.boolean().optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ query, singer, backingTrack }) => {
      const q = query?.toLowerCase();
      const songs = (await fetchSongs())
        .filter(
          (s) =>
            (!q || `${s.title} ${s.artist}`.toLowerCase().includes(q)) &&
            (!singer || (s.singers ?? []).includes(singer)) &&
            (backingTrack === undefined || !!s.backingTrack === backingTrack),
        )
        .map(({ lyrics, ...rest }) => ({ ...rest, hasLyrics: !!lyrics?.trim() }));
      return json({ count: songs.length, songs });
    },
  );

  server.registerTool(
    "get_song",
    {
      title: "Get song",
      description: "Get one song by id, including lyrics.",
      inputSchema: { id: z.string() },
      annotations: { readOnlyHint: true },
    },
    async ({ id }) => {
      const song = (await fetchSongs()).find((s) => s._id === id);
      return song ? json(song) : fail(`No song with id ${id}`);
    },
  );

  // ---------- Set lists ----------

  async function resolveSetList(setlist: SavedSetList, songs: Song[]) {
    const byId = new Map(songs.map((s) => [s._id, s]));
    let totalSeconds = 0;
    const sets = setlist.sets.map((set) => {
      let setSeconds = 0;
      const entries = set.entries.map((entry) => {
        const song = byId.get(entry.songId);
        const seconds = parseDurationToSeconds(song?.duration);
        setSeconds += seconds;
        return song
          ? { songId: song._id, title: song.title, artist: song.artist, duration: song.duration, singers: song.singers ?? [], backingTrack: !!song.backingTrack }
          : { songId: entry.songId, missing: true };
      });
      totalSeconds += setSeconds;
      return { name: set.name, length: formatDuration(setSeconds), songs: entries };
    });
    return { _id: setlist._id, title: setlist.title, totalLength: formatDuration(totalSeconds), sets, updatedAt: setlist.updatedAt };
  }

  server.registerTool(
    "list_setlists",
    {
      title: "List set lists",
      description: "List saved set lists with their sets, song titles and running times.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => {
      const [setlists, songs] = await Promise.all([
        api.request<SavedSetList[]>("GET", "/api/setlists"),
        fetchSongs(),
      ]);
      return json(await Promise.all(setlists.map((s) => resolveSetList(s, songs))));
    },
  );

  server.registerTool(
    "save_setlist",
    {
      title: "Save set list",
      description:
        "Create a set list, or replace an existing one when id is given. Each set is a name and an ordered list of song ids (from search_songs).",
      inputSchema: {
        id: z.string().optional().describe("Existing set list id to overwrite"),
        title: z.string().min(1),
        sets: z
          .array(z.object({ name: z.string(), songIds: z.array(z.string()).min(1) }))
          .min(1),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async ({ id, title, sets }) => {
      const songs = await fetchSongs();
      const known = new Set(songs.map((s) => s._id));
      const unknown = sets.flatMap((s) => s.songIds).filter((sid) => !known.has(sid));
      if (unknown.length) return fail(`Unknown song ids: ${unknown.join(", ")}`);

      const stamp = Date.now();
      const body = {
        ...(id ? { _id: id } : {}),
        title,
        sets: sets.map((set, i) => ({
          id: `set-${stamp}-${i}`,
          name: set.name,
          entries: set.songIds.map((songId, j) => ({ id: `entry-${stamp}-${i}-${j}`, songId })),
        })),
      };
      const saved = await api.request<SavedSetList>(id ? "PUT" : "POST", "/api/setlists", { body });
      return json(await resolveSetList(saved, songs));
    },
  );
}
