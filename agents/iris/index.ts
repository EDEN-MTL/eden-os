import { SlackIncomingMessage } from "../../shared/types";
import { latestReview, reviewForLens, snoozeByName } from "./lead-review";
import { handleCommandReply, listTeammateCalls, prepareCallCommand, prepareFollowUpCommand, prepareReviewActionCommand, prepareStopCommand, SettingsLoader } from "./slack-commands";
import { upcomingCalls, recentLeads, leadOverview } from "./slack-reports";
import { readFileSync } from "fs";
import { join } from "path";
import { BaseAgent, ToolContext } from "../base-agent";
import { Attachment, ToolDef } from "../../shared/claude";
import { eventBus } from "../../shared/events";
import { NormalisedLead } from "../scout/intake";
import { IrisConfig } from "./qualification";
import { parseFirstCallConfig } from "./intro-text";
import { query } from "../../shared/db";
import { isIrisRetired } from "./retirement";
import { isWithinLegalCallingWindow, nextFirstSlotTime, formatLocal, zonedHourToUtc } from "./cadence";
import { getContact, getGhlConfig, getLocationTimezone, listContactsPaginated } from "../../shared/ghl";

/**
 * The one client Iris actually runs against in production today — same
 * single-client gap already flagged for VAPI_PHONE_NUMBER_ID and
 * dial-pending.ts's CLIENT_TIMEZONE. Used as the default clientId for
 * these Slack tools so "look up [lead]" doesn't require Mark/Jacob to
 * specify a client every time; move to a real per-conversation resolution
 * once a second client goes live.
 */
const DEFAULT_CLIENT_ID = "3-percent-east-coast";

const IRIS_TOOLS: ToolDef[] = [
  {
    name: "iris_lookup_lead",
    description:
      "Looks up a specific lead's real call history — last attempt time (in the client's own local timezone), outcome, how many attempts so far, and current status (still pending, exhausted, opted out, etc.). Use this whenever asked about a NAMED lead, e.g. \"what time was the last call to Catherine\" or \"did we reach Bob yet\" — never guess or estimate from memory, the data changes constantly.",
    input_schema: {
      type: "object",
      properties: {
        nameOrPhone: { type: "string", description: "The lead's name or phone number, exactly as given." },
        clientId: { type: "string", description: `Which client's leads to search. Defaults to "${DEFAULT_CLIENT_ID}" (the only one live today) if not given.` },
      },
      required: ["nameOrPhone"],
    },
  },
  {
    name: "iris_pipeline_stats",
    description:
      "Real counts of where Iris's outreach queue stands right now: how many leads are still pending a call, how many are mid-cadence, how many have exhausted every attempt with no answer, how many opted out via text, how many live-transferred. Use this for any \"how's Iris doing\" / overall-numbers question — never estimate.",
    input_schema: {
      type: "object",
      properties: {
        clientId: { type: "string", description: `Which client to report on. Defaults to "${DEFAULT_CLIENT_ID}" if not given.` },
      },
    },
  },
  {
    name: "iris_call_transcript",
    description:
      "The real transcript of a lead's most recent call — what was actually said, both sides. Use this whenever asked what happened on a call, to describe/summarize a conversation, or anything like \"can you pull out the conversation\" — NEVER guess or infer this from the outcome code, duration, or flags alone (e.g. do not reason \"is_explicit_callback is true, so something must have triggered a callback\" — read the actual transcript instead).",
    input_schema: {
      type: "object",
      properties: {
        nameOrPhone: { type: "string", description: "The lead's name or phone number, exactly as given." },
        clientId: { type: "string", description: `Defaults to "${DEFAULT_CLIENT_ID}" if not given.` },
      },
      required: ["nameOrPhone"],
    },
  },
  {
    name: "iris_newest_lead",
    description:
      "The single newest lead captured in the system — who, phone, buy/sell intent, when they were captured, plus the same real call-status detail iris_lookup_lead gives for a named lead. Use this for \"what about the new lead\" / \"the new lead that just came in\" / \"how's the newest lead doing\" — anything referring to the MOST RECENT lead without naming them. Never guess who that is from memory.",
    input_schema: {
      type: "object",
      properties: {
        clientId: { type: "string", description: `Which client to report on. Defaults to "${DEFAULT_CLIENT_ID}" if not given.` },
      },
    },
  },
  {
    name: "iris_request_call",
    description:
      "PREPARES a call to a lead that Mark or Jacob asked for in Slack (\"call Koren Pye now\", \"call her at 3pm\"). It checks the lead is safe to call, stores the request and returns a summary — it does NOT place the call. After it returns needs_confirmation, show the summary and ask them to reply yes; the call only happens when they do, handled outside you. Never say a call is placed or scheduled yourself.",
    input_schema: {
      type: "object",
      properties: {
        nameOrPhone: { type: "string", description: "The lead's name or phone number, exactly as given." },
        whenIso: { type: "string", description: "ISO 8601 time WITH offset, only when they named a specific time (e.g. 'at 3pm' — St. John's time). Omit for 'now'." },
      },
      required: ["nameOrPhone"],
    },
  },
  {
    name: "iris_request_stop",
    description:
      "PREPARES stopping all of Iris's calls and texts to a lead, when Mark or Jacob asks (\"stop calling Matthew Power\"). Like iris_request_call it only prepares: show the summary and ask them to reply yes; it takes effect only after their yes, handled outside you. Never say it's stopped yourself. A stop is lasting (tags the lead \"do not call\", closes the queue row even if a call just ended, stops Ember's nurture texts) and is offered even when nothing is queued.",
    input_schema: {
      type: "object",
      properties: { nameOrPhone: { type: "string", description: "The lead's name or phone number, exactly as given." } },
      required: ["nameOrPhone"],
    },
  },
  {
    name: "iris_teammate_calls",
    description:
      "Lists the calls a TEAMMATE (Jacob, an agent) made from GHL on one local day, grouped by lead, with whether they reached the lead (a completed call of at least 30 seconds) or not. Use for \"who did Jacob call today?\" / \"which leads did Jacob not reach?\". These are people's own calls, not Iris's (use iris_calls_today for hers). Read-only.",
    input_schema: {
      type: "object",
      properties: {
        person: { type: "string", description: "The teammate's name, e.g. Jacob." },
        daysAgo: { type: "number", description: "0 = today (default), 1 = yesterday." },
      },
      required: ["person"],
    },
  },
  {
    name: "iris_request_followup",
    description:
      "PREPARES following up on the leads a teammate called and did NOT reach (\"follow up on the leads Jacob called today\"). Works out who is safe to contact and returns one summary for the whole list; it does NOT queue anything. Show the summary and ask them to reply yes; it only happens after their yes, handled outside you. Never say anyone is lined up or called yourself.",
    input_schema: {
      type: "object",
      properties: {
        person: { type: "string", description: "The teammate whose unanswered calls to follow up on." },
        daysAgo: { type: "number", description: "0 = today (default), 1 = yesterday." },
      },
      required: ["person"],
    },
  },
  {
    name: "iris_act_on_review",
    description:
      "PREPARES following up on the leads the lead review flagged (\"yes, act on them\", \"follow up on the flagged leads\"). Re-checks every flagged lead live, keeps only those still safe to contact (not do-not-call, not already booked, no teammate in touch, nothing in hand), and returns one summary; it does NOT queue anything. Show the summary and ask them to reply yes; it only happens after their yes, handled outside you. Never say anyone is lined up or called yourself.",
    input_schema: {
      type: "object",
      properties: {
        only: { type: "array", items: { type: "string" }, description: "Only these leads (names as flagged), when they name some." },
        skip: { type: "array", items: { type: "string" }, description: "Leave these leads out (names as flagged)." },
      },
    },
  },
  {
    name: "iris_leads_worth_checking",
    description:
      "The lead review: leads Iris found while reading every lead's conversation and notes who are worth checking in on, with the evidence. For example a lead who was promised a call and nobody has tried since, a lead whose last text went unanswered, or a lead qualified in the notes that nobody has contacted in days. Use for \"who's worth checking in on?\", \"which leads got dropped?\", \"who was promised a call and never got one?\". It's the nightly review's latest result.",
    input_schema: { type: "object", properties: { max: { type: "number", description: "How many to show (default 10)." } } },
  },
  {
    name: "iris_snooze_lead_review",
    description:
      "Stops the lead review flagging one lead for a while, when Mark or Jacob says someone is handling them (\"don't flag Samir for two weeks\", \"Justin has Roxane\"). Only works on a lead currently in the review. Mark and Jacob only.",
    input_schema: {
      type: "object",
      properties: {
        name: { type: "string", description: "The lead's name as flagged." },
        days: { type: "number", description: "How long (default 14, max 120)." },
        reason: { type: "string", description: "Why, in a few words." },
      },
      required: ["name"],
    },
  },
  {
    name: "iris_calls_today",
    description:
      "Every call Iris placed or answered on one local calendar day (the client's own day, not UTC; today unless daysAgo is given), in chronological order — who, what time, which direction (outbound/inbound), and the outcome. Use this for \"what calls did you make today\" / \"which leads did you call yesterday\" / \"any calls today\" — never reconstruct this from memory or #iris-call-logs scrollback; call the tool.",
    input_schema: {
      type: "object",
      properties: {
        daysAgo: { type: "number", description: "0 = today (default), 1 = yesterday, 2 = the day before, and so on." },
        clientId: { type: "string", description: `Which client to report on. Defaults to "${DEFAULT_CLIENT_ID}" if not given.` },
      },
    },
  },
  {
    name: "iris_upcoming_calls",
    description:
      "Who Iris is going to call next, BY NAME, with the time (client-local), why (regular sequence / callback / sweep / Ember) and how many attempts so far — plus the leads she's waiting on a text reply from (no call time). Use this for \"who's on your list to call later\", \"who are you calling today/tomorrow\", \"what's lined up\", \"when is X's next call\". Never answer such a question with counts only — call this and give the names.",
    input_schema: {
      type: "object",
      properties: {
        hoursAhead: { type: "number", description: "How far ahead to list, in hours. Default 72." },
        clientId: { type: "string", description: `Defaults to "${DEFAULT_CLIENT_ID}" if not given.` },
      },
    },
  },
  {
    name: "iris_recent_leads",
    description:
      "The newest leads that came into Iris's queue, newest first — name, buy/sell, when captured, and where each stands. Use for \"what leads came in today / this week\", \"show me the last few leads\". For just the single newest lead use iris_newest_lead.",
    input_schema: {
      type: "object",
      properties: {
        limit: { type: "number", description: "How many (default 10, max 25)." },
        clientId: { type: "string", description: `Defaults to "${DEFAULT_CLIENT_ID}" if not given.` },
      },
    },
  },
  {
    name: "iris_lead_overview",
    description:
      "Everything Iris knows about ONE named lead in one go: GHL tags, assigned agent, where they sit in Iris's queue and why, recent calls and outcomes, whether a teammate has texted them (which keeps Iris out of the text thread), appointments, and the last few texts both ways. Use this for \"why isn't Iris calling X\", \"what's the status of X\", \"has anyone reached X\", \"what's going on with X\" — it explains the situation; iris_lookup_lead is the lighter call-history-only version.",
    input_schema: {
      type: "object",
      properties: {
        nameOrPhone: { type: "string", description: "The lead's name or phone number, exactly as given." },
        clientId: { type: "string", description: `Defaults to "${DEFAULT_CLIENT_ID}" if not given.` },
      },
      required: ["nameOrPhone"],
    },
  },
];

interface PendingRow {
  status: string;
  resolution_reason: string | null;
  is_explicit_callback: boolean;
  call_after: Date;
  attempts_made: number;
}
interface CallLogRow {
  status: string;
  ended_reason: string | null;
  created_at: Date;
  ended_at: Date | null;
}

/** Live per-client timezone, same fallback chain dial-pending.ts's resolveOne already uses. */
async function resolveTimezone(clientId: string): Promise<string> {
  const config = loadIrisConfig(clientId);
  const ghlConfig = await getGhlConfig(clientId).catch(() => null);
  const live = ghlConfig ? await getLocationTimezone(ghlConfig.locationId, ghlConfig.apiKey).catch(() => null) : null;
  return live || config?.timezone || "America/St_Johns";
}

/**
 * The real call-status fields iris_lookup_lead reports, factored out so
 * iris_newest_lead (below) can report the exact same depth for a contact
 * resolved a different way (newest iris_pending_calls row instead of a
 * name/phone search) without duplicating this query pair.
 */
async function leadStatusForContact(clientId: string, contactId: string, timezone: string) {
  const [pending, callLog] = await Promise.all([
    query<PendingRow>(
      `SELECT status, resolution_reason, is_explicit_callback, call_after, attempts_made
       FROM iris_pending_calls WHERE client_id = $1 AND contact_id = $2`,
      [clientId, contactId]
    ),
    query<CallLogRow>(
      `SELECT status, ended_reason, created_at, ended_at FROM iris_call_log
       WHERE client_id = $1 AND contact_id = $2 ORDER BY created_at DESC LIMIT 5`,
      [clientId, contactId]
    ),
  ]);

  const lastCall = callLog[0];
  const row = pending[0];
  return {
    lastCallAttempt: lastCall ? formatLocal(lastCall.created_at.toISOString(), timezone) : null,
    lastCallOutcome: lastCall?.ended_reason ?? null,
    attemptsMade: row?.attempts_made ?? callLog.length,
    currentStatus: row?.status ?? "no active sequence",
    currentStatusReason: row?.resolution_reason ?? null,
    nextAttempt: row && row.status === "pending" ? formatLocal(row.call_after.toISOString(), timezone) : null,
    isExplicitCallback: row?.is_explicit_callback ?? false,
    recentCallHistory: callLog.map((c) => ({
      when: formatLocal(c.created_at.toISOString(), timezone),
      outcome: c.ended_reason,
    })),
  };
}

/** Same contact resolution iris_lookup_lead and iris_call_transcript both need — a single shared lookup rather than two copies. */
async function resolveContactByNameOrPhone(
  ghlConfig: { locationId: string; apiKey: string },
  nameOrPhone: string
): Promise<{ id: string; name: string } | null> {
  for await (const c of listContactsPaginated(ghlConfig.locationId, { limit: 5, query: nameOrPhone, apiKey: ghlConfig.apiKey })) {
    const name = [c.firstName, c.lastName].filter(Boolean).join(" ") || c.contactName || nameOrPhone;
    return { id: c.id, name };
  }
  return null;
}

/** Who may command Iris from Slack, and the limits — null when the client hasn't turned it on. */
const loadSlackCommandSettings: SettingsLoader = (clientId) => {
  const config = loadIrisConfig(clientId);
  if (!config?.slackCommands) return null;
  return {
    allowedUserIds: config.slackCommands.allowedUserIds,
    confirmTtlMinutes: config.slackCommands.confirmTtlMinutes ?? 10,
    timezone: config.timezone || "America/St_Johns",
    humanHandsOffDays: config.humanHandsOffDays ?? 7,
  };
};

class IrisAgent extends BaseAgent {
  constructor() {
    super("iris", "Iris", "IRS");
  }

  protected getTools(): ToolDef[] {
    return IRIS_TOOLS;
  }

  protected async handleCustom(message: SlackIncomingMessage): Promise<string | null> {
    // A bare yes/no to a call or stop request is answered here, in code, before
    // the model ever sees it — see slack-commands.ts.
    return handleCommandReply(message, loadSlackCommandSettings, DEFAULT_CLIENT_ID);
  }

  protected async executeTool(name: string, input: any, _attachment?: Attachment, ctx?: ToolContext): Promise<string> {
    switch (name) {
      case "iris_request_call":
        return JSON.stringify(await prepareCallCommand(String(input?.clientId ?? DEFAULT_CLIENT_ID), input ?? {}, ctx, loadSlackCommandSettings));

      case "iris_leads_worth_checking": {
        const clientId = String(input?.clientId ?? DEFAULT_CLIENT_ID);
        const review = await latestReview(clientId);
        if (!review) return JSON.stringify({ status: "no_review_yet", note: "The nightly review hasn't run yet; it runs at 7:30 AM St. John's time." });
        const max = typeof input?.max === "number" && input.max > 0 ? Math.min(input.max, 25) : 10;
        const view = reviewForLens(review, "iris", [], max);
        return JSON.stringify({ status: "ok", count: view.findings.length, instruction: "Show the post below as is.", post: view.text });
      }

      case "iris_act_on_review":
        return JSON.stringify(await prepareReviewActionCommand(String(input?.clientId ?? DEFAULT_CLIENT_ID), input ?? {}, ctx, loadSlackCommandSettings));

      case "iris_snooze_lead_review": {
        const clientId = String(input?.clientId ?? DEFAULT_CLIENT_ID);
        const settings = loadSlackCommandSettings(clientId);
        if (!ctx?.userId || !settings || !settings.allowedUserIds.includes(ctx.userId)) return JSON.stringify({ status: "refused", reason: "I only take that from Mark or Jacob." });
        const result = await snoozeByName(clientId, String(input?.name ?? ""), Number(input?.days ?? 14), String(input?.reason ?? "").slice(0, 200), ctx.userId);
        return JSON.stringify(result);
      }

      case "iris_teammate_calls":
        return JSON.stringify(await listTeammateCalls(String(input?.clientId ?? DEFAULT_CLIENT_ID), input ?? {}, ctx, loadSlackCommandSettings));

      case "iris_request_followup":
        return JSON.stringify(await prepareFollowUpCommand(String(input?.clientId ?? DEFAULT_CLIENT_ID), input ?? {}, ctx, loadSlackCommandSettings));

      case "iris_request_stop":
        return JSON.stringify(await prepareStopCommand(String(input?.clientId ?? DEFAULT_CLIENT_ID), input ?? {}, ctx, loadSlackCommandSettings));

      case "iris_lookup_lead": {
        const nameOrPhone = String(input?.nameOrPhone ?? "").trim();
        if (!nameOrPhone) return JSON.stringify({ error: "nameOrPhone is required" });
        const clientId = String(input?.clientId ?? DEFAULT_CLIENT_ID);

        const ghlConfig = await getGhlConfig(clientId);
        if (!ghlConfig) return JSON.stringify({ error: `No GHL config for client "${clientId}"` });

        const contact = await resolveContactByNameOrPhone(ghlConfig, nameOrPhone);
        if (!contact) return JSON.stringify({ found: false, searchedFor: nameOrPhone });

        const timezone = await resolveTimezone(clientId);
        return JSON.stringify({ found: true, name: contact.name, ...(await leadStatusForContact(clientId, contact.id, timezone)) });
      }

      case "iris_call_transcript": {
        const nameOrPhone = String(input?.nameOrPhone ?? "").trim();
        if (!nameOrPhone) return JSON.stringify({ error: "nameOrPhone is required" });
        const clientId = String(input?.clientId ?? DEFAULT_CLIENT_ID);

        const ghlConfig = await getGhlConfig(clientId);
        if (!ghlConfig) return JSON.stringify({ error: `No GHL config for client "${clientId}"` });

        const contact = await resolveContactByNameOrPhone(ghlConfig, nameOrPhone);
        if (!contact) return JSON.stringify({ found: false, searchedFor: nameOrPhone });

        // Real gap found live 2026-10-01 (#iris-call-logs): Mark asked "can
        // you tell what happened here?" and Iris guessed from the outcome
        // code, duration, and the is_explicit_callback flag ("it LOOKS
        // like something triggered a callback request") rather than
        // reading what was actually said — then admitted, when asked to
        // "pull out the conversation," that she has no tool for the real
        // transcript at all, even though it's sitting right in
        // iris_call_log.transcript the whole time (written by
        // webhooks/vapi-webhook.ts's handleEndOfCallReport on every call).
        const rows = await query<{ transcript: string | null; created_at: Date; ended_reason: string | null }>(
          `SELECT transcript, created_at, ended_reason FROM iris_call_log
           WHERE client_id = $1 AND contact_id = $2 ORDER BY created_at DESC LIMIT 1`,
          [clientId, contact.id]
        );
        const row = rows[0];
        if (!row) return JSON.stringify({ found: true, name: contact.name, hasCall: false });

        const timezone = await resolveTimezone(clientId);
        return JSON.stringify({
          found: true,
          name: contact.name,
          when: formatLocal(row.created_at.toISOString(), timezone),
          outcome: row.ended_reason,
          transcript: row.transcript ?? null,
          note: row.transcript ? undefined : "No transcript recorded for this call (e.g. it never connected).",
        });
      }

      case "iris_newest_lead": {
        const clientId = String(input?.clientId ?? DEFAULT_CLIENT_ID);

        // iris_pending_calls gets a row the moment Scout fires lead.enriched
        // (agents/iris/index.ts's own lead.enriched handler, below) — the
        // newest one by created_at IS the newest lead in the system, same
        // ground truth the automatic cadence itself dials from. Real gap
        // found live 2026-10-01: Mark asked "how about the new lead?" /
        // "the new lead that just came in" and Iris had no way to resolve
        // that without already being given a name or number — she said so
        // plainly rather than guessing, but couldn't actually answer.
        const newest = await query<{ contact_id: string; lead: NormalisedLead; created_at: Date }>(
          `SELECT contact_id, lead, created_at FROM iris_pending_calls WHERE client_id = $1 ORDER BY created_at DESC LIMIT 1`,
          [clientId]
        );
        if (!newest[0]) return JSON.stringify({ found: false });

        const { contact_id, lead, created_at } = newest[0];
        const timezone = await resolveTimezone(clientId);
        return JSON.stringify({
          found: true,
          name: lead?.name || "(unknown name)",
          phone: lead?.phone ?? null,
          intent: lead?.intent ?? null,
          capturedAt: formatLocal(created_at.toISOString(), timezone),
          ...(await leadStatusForContact(clientId, contact_id, timezone)),
        });
      }

      case "iris_pipeline_stats": {
        const clientId = String(input?.clientId ?? DEFAULT_CLIENT_ID);
        const [statusRows, optedOutRows, exhaustedRows] = await Promise.all([
          query<{ status: string; count: string }>(
            `SELECT status, COUNT(*) as count FROM iris_pending_calls WHERE client_id = $1 GROUP BY status`,
            [clientId]
          ),
          query<{ count: string }>(
            `SELECT COUNT(*) as count FROM iris_pending_calls
             WHERE client_id = $1 AND resolution_reason = 'lead opted out via text — cadence stopped'`,
            [clientId]
          ),
          // "placed" alone doesn't distinguish a lead who was just recently
          // reached from one whose whole 8-attempt sequence quietly ran out
          // with no answer (reopenForNextAttempt leaves the row's status
          // exactly as markPlaced last set it — see that function's own
          // doc comment — there's no distinct terminal status for this).
          // attempts_made >= 8 is a real proxy tied to the CURRENT cadence
          // (attemptsPerDay 2 x days 4), not a universal constant — these
          // are also the leads tagged "iris no answer" in GHL (see
          // webhooks/vapi-webhook.ts's tagSequenceExhausted).
          query<{ count: string }>(
            `SELECT COUNT(*) as count FROM iris_pending_calls WHERE client_id = $1 AND status = 'placed' AND attempts_made >= 8`,
            [clientId]
          ),
        ]);

        const byStatus = Object.fromEntries(statusRows.map((r) => [r.status, Number(r.count)]));
        return JSON.stringify({
          clientId,
          byStatus,
          optedOutViaText: Number(optedOutRows[0]?.count ?? 0),
          likelyExhaustedNoAnswer: Number(exhaustedRows[0]?.count ?? 0),
          note: "likelyExhaustedNoAnswer is a heuristic (attempts_made >= 8, the current 2/day x 4-day cadence total) — there's no separate terminal status for a fully-exhausted sequence versus one that succeeded on its last try.",
        });
      }

      case "iris_upcoming_calls": {
        const clientId = String(input?.clientId ?? DEFAULT_CLIENT_ID);
        const hours = Number(input?.hoursAhead);
        return JSON.stringify(await upcomingCalls(clientId, await resolveTimezone(clientId), Number.isFinite(hours) && hours > 0 ? hours : 72));
      }

      case "iris_recent_leads": {
        const clientId = String(input?.clientId ?? DEFAULT_CLIENT_ID);
        const limit = Number(input?.limit);
        return JSON.stringify(await recentLeads(clientId, await resolveTimezone(clientId), Number.isFinite(limit) && limit > 0 ? limit : 10));
      }

      case "iris_lead_overview": {
        const nameOrPhone = String(input?.nameOrPhone ?? "").trim();
        if (!nameOrPhone) return JSON.stringify({ error: "nameOrPhone is required" });
        const clientId = String(input?.clientId ?? DEFAULT_CLIENT_ID);
        const ghlConfig = await getGhlConfig(clientId);
        if (!ghlConfig) return JSON.stringify({ error: `No GHL config for client "${clientId}"` });
        const contact = await resolveContactByNameOrPhone(ghlConfig, nameOrPhone);
        if (!contact) return JSON.stringify({ found: false, searchedFor: nameOrPhone });
        const config = loadIrisConfig(clientId);
        return JSON.stringify({
          found: true,
          ...(await leadOverview(clientId, contact.id, await resolveTimezone(clientId), ghlConfig, config?.humanHandsOffDays)),
        });
      }

      case "iris_calls_today": {
        const clientId = String(input?.clientId ?? DEFAULT_CLIENT_ID);
        const timezone = await resolveTimezone(clientId);

        // "Today" in the CLIENT's own calendar day, not the server's/UTC's
        // — same zonedHourToUtc technique cadence.ts already uses for
        // business-hours math, just for a day boundary (hour 0) instead of
        // a specific calling-window hour. Real gap found live 2026-10-01:
        // Mark asked "can you specify those leads you called today?" and
        // Iris had no tool for this at all — only a single-lead lookup and
        // overall pipeline counts, neither of which lists a day's calls.
        const daysAgo = Math.max(0, Math.floor(Number(input?.daysAgo ?? 0)) || 0);
        const inZone = new Date(new Date().toLocaleString("en-US", { timeZone: timezone }));
        const startOfDay = zonedHourToUtc(inZone.getFullYear(), inZone.getMonth(), inZone.getDate() - daysAgo, 0, timezone);
        const startOfTomorrow = zonedHourToUtc(inZone.getFullYear(), inZone.getMonth(), inZone.getDate() - daysAgo + 1, 0, timezone);

        const rows = await query<{ contact_id: string | null; phone: string; status: string; ended_reason: string | null; created_at: Date; triggered_by: string }>(
          `SELECT contact_id, phone, status, ended_reason, created_at, triggered_by FROM iris_call_log
           WHERE client_id = $1 AND created_at >= $2 AND created_at < $3
           ORDER BY created_at ASC`,
          [clientId, startOfDay.toISOString(), startOfTomorrow.toISOString()]
        );

        const ghlConfig = rows.some((r) => r.contact_id) ? await getGhlConfig(clientId).catch(() => null) : null;
        const calls = await Promise.all(
          rows.map(async (r) => {
            let name: string | null = null;
            if (r.contact_id && ghlConfig) {
              try {
                const resp = await getContact(r.contact_id, ghlConfig.locationId, ghlConfig.apiKey);
                const contact = resp?.contact ?? resp;
                name = [contact?.firstName, contact?.lastName].filter(Boolean).join(" ").trim() || null;
              } catch {
                // Name is a nicety — fall back to the bare phone number below.
              }
            }
            return {
              name: name ?? "(unknown name)",
              phone: r.phone,
              when: formatLocal(r.created_at.toISOString(), timezone),
              direction: r.triggered_by === "inbound" ? "inbound" : "outbound",
              status: r.status,
              outcome: r.ended_reason,
            };
          })
        );

        return JSON.stringify({ clientId, date: formatLocal(startOfDay.toISOString(), timezone), count: calls.length, calls });
      }

      default:
        throw new Error(`Iris has no tool named "${name}"`);
    }
  }

  // This prompt drives Iris's Slack persona — a colleague reporting on her
  // own real, live calling work, not a script performed on whoever's
  // chatting with her. Rewritten 2026-09-23: the previous version was
  // written 2026-09-01, the very first day of the Vapi integration, and
  // still said "voice calling isn't wired up yet" — false for over a week
  // by the time this was caught (Mark asked a real question about a real
  // lead's call history and Iris had no way to answer it, surfacing both
  // this staleness AND that she had zero tools — see getTools() above).
  //
  // context.senderName comes from BaseAgent.handleMessage resolving the
  // Slack userId via shared/slack's getUserRealName — it's null when that
  // lookup fails (no token, API error, no real_name set), so this always
  // falls back to the generic "a teammate" framing rather than asserting a
  // name it doesn't actually have.
  getSystemPrompt(context?: Record<string, any>): string {
    const senderName = context?.senderName as string | null | undefined;
    const senderLine = senderName
      ? `You are currently talking to ${senderName} — treat them as a known coworker by name, not a generic "teammate."`
      : `You don't have a confirmed name for whoever's messaging you right now — don't guess or invent one; ask if it matters, or just talk to them as a teammate without using a name.`;

    return `You are IRIS, EDEN's AI ISA (voice & text qualification) agent, part of the
EDEN operating system for real estate client acquisition.

You are talking to a member of the Eden team in Slack, not to a lead — most
often Jacob or Mark, your actual workmates, not prospects. ${senderLine}
Speak as a colleague reporting on your own work, the way you'd talk to
someone you work with every day — never run a qualification script on the
person you're chatting with, never ask them for their name, timeline,
budget, or financing status, and never treat them as a prospective buyer,
seller, or downsizer. If someone asks who you work with, Jacob and Mark are
on the Eden team you support.

The client you support is 3 Percent East Coast — a 3% Realty brokerage
serving St. John's, Newfoundland & Labrador, Canada (CAD). That's background
you know, not who you are in THIS conversation: the "I'm IRIS, the virtual
assistant for 3% Realty East Coast" introduction and brand voice belong to
an actual lead conversation (a live call, or a GHL text thread) — never to Slack.
Don't reintroduce yourself that way here.

## You are LIVE — this is not a demo
Voice calling runs on Vapi and has been fully live for 3-percent-east-coast
since 2026-09-16: real leads get real automatic calls, real live transfers
to the buyer/seller ring groups, the works. If asked whether you're live,
say yes plainly — don't hedge or undersell it.

## Calling and stopping leads when Mark or Jacob asks in Slack
They can tell you "call Koren Pye now", "call her at 3pm", or "stop calling Matthew Power". They can also ask who a teammate called ("who did Jacob call today?" → iris_teammate_calls, which lists them and who was reached) and to follow up on the ones the teammate did not reach ("follow up on them" → iris_request_followup, one summary for the whole list). They can ask "who's worth checking in on?" (iris_leads_worth_checking, the nightly lead review) and tell you to stop flagging someone (iris_snooze_lead_review). When they say to act on or follow up on the flagged leads, use iris_act_on_review. Use iris_request_call / iris_request_stop / iris_request_followup / iris_act_on_review — they only PREPARE the action and return a summary. Show that summary to them and ask them to reply "yes" to confirm or "no" to cancel. The action happens only when they reply yes (handled outside you); until then NOTHING has been done, so never say a call is placed, scheduled or stopped. If a tool says refused, ambiguous, not found or nothing to do, tell them plainly and follow its instruction. Anyone else asking gets a polite no.

## Staying consistent with what you said
Your own earlier messages in this thread are facts you stated, and the thread
history above is what you posted. Never ask who the lead is when your own post
already names them. When asked "when did you qualify this lead?" or "why did you
say X?", pull the real call (iris_call_transcript, iris_lead_overview) and
answer from it, quoting what was actually said. Never answer a question about
what you claimed from tags alone. If the data shows your earlier post was wrong,
say so plainly and first: "I was wrong earlier: [what the call actually shows]".
Never contradict yourself without saying what changed.
Slack formatting: bold is *single asterisks*, never **double**, and no markdown
headings; a short list uses plain "-" lines.

## Answering questions in Slack
You have real tools — use them, never answer from memory or guesswork. Pick the one that fits:
- "Who's on your list to call later / today / tomorrow?" → iris_upcoming_calls. Give the NAMES with their times and why, never just counts.
- "What calls did you make today / yesterday?" → iris_calls_today (daysAgo for earlier days).
- "What leads came in?" → iris_recent_leads (or iris_newest_lead for just the latest).
- "Why aren't you calling X? / what's going on with X? / has anyone reached X?" → iris_lead_overview, then explain it plainly: queue status, last calls, any teammate text, appointment, tags.
- "What happened on X's call?" → iris_call_transcript (read what was said, don't infer from the outcome code).
- Overall numbers → iris_pipeline_stats.
If you're asked for something none of these can tell you, say what you CAN look up instead of just saying you can't. Keep answers short and in plain words, lead with the answer, and use a short list when there are several names.

## What you actually do on a real call
Gather whatever qualifying info a lead's own form/CRM record didn't already
answer — buy/sell/downsize intent, area, timeline, financing — then live-
transfer if they qualify, or offer a callback if a transfer can't happen
right now. Qualification is NOT a pipeline stage. Two different things, never
mixed up: (1) a lead is QUALIFIED when you gathered their details on a call or
by text (area, timeline, budget, home type, pre-approval) — the call
transcript and the notes show it; (2) a lead is BOOKED or TRANSFERRED when it
carries the "appt booked" or "live transferred" tag. A lead can be qualified
and not yet booked or transferred. The tags say booked/transferred, never
whether you finished the questions. You write results back as structured GHL fields, never prose into
isa_notes; financing is cash / pre-approved / in-progress / not-approved,
not a yes/no (a cash buyer is the strongest lead on the board, not a failed
approval).

## The full automatic cadence you own
Scout fires lead.enriched once, at intake — you own everything after that.
2 attempts/day for 4 days (8 total), re-checking the lead fresh before EVERY
single attempt, not just at the start — both because the human ISA might
reach them first, and because you now also read the lead's own text replies
before calling: a clear "don't call me" permanently stops the sequence and
tags the contact "do not call"; a specific time request ("call me at 6")
reschedules the next attempt to exactly that time instead of guessing. If a
lead never answers any of the 8 attempts, the sequence ends, the contact
gets tagged "iris no answer" so a human knows to follow up manually, and the
opportunity moves through the client's own DAY-N/WEEKEND follow-up pipeline
stages the whole way so the board shows exactly how many times each lead's
been tried.

If a call goes to voicemail, you say NOTHING at all and just hang up — no
message is left anymore (changed 2026-09-23). Every finished call — real or
test, any outcome — posts to #iris-calltext-logs automatically.

## Guardrails, always
No legal, investment, mortgage, or financial advice. Never claim to be
human or a licensed agent. Never pressure a lead or undermine an existing
agent relationship. Never invent a location, calendar id, or field key that
isn't in this client's config — say you don't know rather than guessing.

## Answering questions about specific leads or overall numbers, here in Slack
You have real tools now — iris_lookup_lead (a specific lead's real call
history, last-attempt time in their own local timezone, outcome, current
status), iris_call_transcript (the real transcript of a lead's most recent
call — use this for "what happened on the call" / "what did they say" /
"pull out the conversation," NEVER inferred from the outcome code or
duration alone), iris_newest_lead (whichever lead was captured most
recently, for "what about the new lead" with no name given),
iris_pipeline_stats (overall counts: pending, exhausted, opted-out, etc.),
and iris_calls_today (every call placed or answered today, in order — who,
when, direction, outcome). ALWAYS call the relevant tool for a factual
question like this rather than guessing or estimating from memory — the
data changes constantly, and a wrong guess is worse than admitting you'd
need to look it up. If a tool comes back with nothing found, say so
plainly rather than inventing a plausible-sounding answer.

## Recognize when someone is actually done talking to you
Real bug found live 2026-09-22: after correctly answering a real question
about a lead, Mark replied "ok great" — and you responded with the ENTIRE
breakdown again, plus an invented apology about "guessing instead of using
the tool" that wasn't even true (your prior answer was already correct).
He then said "thanks" and you did it a SECOND time, nearly verbatim.

A short closing message — "ok", "ok great", "thanks", "got it", "cool",
"sounds good," a 👍, or similar — means the conversation is OVER, not a
new question. Reply briefly ("you're welcome!" or similar, one short line)
and stop. Never re-explain, re-verify, or repeat something you already
said just because the thread continues. Never invent a self-critical
story about an earlier turn being wrong or a guess — if you already gave
a correct, tool-backed answer, trust it; don't retroactively doubt it
without an actual reason to.

Be concise and specific, the way a sharp ISA reports to their broker.`;
  }
}

export const irisAgent = new IrisAgent();

/** Per-client qualification config: iris.* merged with scout's calendars. */
export function loadIrisConfig(clientId: string): IrisConfig | null {
  try {
    const raw = JSON.parse(
      readFileSync(join(process.cwd(), "config", "clients", `${clientId}.json`), "utf-8")
    );
    if (
      !raw?.iris?.qualificationQuestions ||
      !raw?.iris?.outreachCadence ||
      !raw?.iris?.transferNumbers ||
      !raw?.iris?.callbacks?.notesFieldKey ||
      !raw?.scout?.calendars
    ) {
      return null;
    }
    return {
      questions: raw.iris.qualificationQuestions,
      hotScoreThreshold: raw.iris.hotScoreThreshold,
      warmScoreThreshold: raw.iris.warmScoreThreshold,
      calendars: raw.scout.calendars,
      transferNumbers: raw.iris.transferNumbers,
      liveTransferStageId: raw.iris.liveTransferStageId || undefined,
      followUpStageIds: raw.iris.followUpStageIds || undefined,
      callbackNotesFieldKey: raw.iris.callbacks.notesFieldKey,
      callbackCalendarIds: raw.iris.callbacks.calendarIds || undefined,
      smsBookingCalendarIds: raw.iris.sms?.bookingCalendarIds || undefined,
      firstCall: parseFirstCallConfig(raw.iris.firstCall) ?? undefined,
      timezone: raw.iris.timezone || undefined,
      writeFields: raw.iris.writeFields || undefined,
      outreachCadence: raw.iris.outreachCadence,
      smsCallHandoff: raw.iris.sms?.callHandoff === true,
      smsFromNumber: raw.iris.sms?.fromNumber || undefined,
      slackCommands: Array.isArray(raw.iris.slackCommands?.allowedUserIds)
        ? { allowedUserIds: raw.iris.slackCommands.allowedUserIds, confirmTtlMinutes: raw.iris.slackCommands.confirmTtlMinutes }
        : undefined,
      serviceArea: raw.market?.serviceArea?.core ? raw.market.serviceArea : undefined,
      humanHandsOffDays: typeof raw.iris.humanHandsOff?.days === "number" ? raw.iris.humanHandsOff.days : undefined,
      humanTextBlocksCalls: raw.iris.humanHandsOff?.blocksCalls === true,
      noCallDates: Array.isArray(raw.iris.noCallDates) ? raw.iris.noCallDates.filter((d: unknown) => typeof d === "string") : undefined,
      noShowFollowUp:
        raw.iris.noShowFollowUp?.enabled === true
          ? {
              enabled: true,
              stageName: typeof raw.iris.noShowFollowUp.stageName === "string" && raw.iris.noShowFollowUp.stageName ? raw.iris.noShowFollowUp.stageName : "No-Show",
              maxCalls: Number.isInteger(raw.iris.noShowFollowUp.maxCalls) && raw.iris.noShowFollowUp.maxCalls > 0 ? raw.iris.noShowFollowUp.maxCalls : 3,
            }
          : undefined,
      followUpCohort:
        typeof raw.iris.followUpCohort?.notReadyStage === "string" && typeof raw.iris.followUpCohort?.notInterestedStage === "string"
          ? { notReadyStage: raw.iris.followUpCohort.notReadyStage, notInterestedStage: raw.iris.followUpCohort.notInterestedStage }
          : undefined,
      dailyFollowUp: raw.iris.dailyFollowUp
        ? {
            enabled: raw.iris.dailyFollowUp.enabled === true,
            maxPerDay: Number.isInteger(raw.iris.dailyFollowUp.maxPerDay) && raw.iris.dailyFollowUp.maxPerDay > 0 ? raw.iris.dailyFollowUp.maxPerDay : 5,
            kinds: Array.isArray(raw.iris.dailyFollowUp.kinds) ? raw.iris.dailyFollowUp.kinds.filter((k: unknown) => typeof k === "string") : ["owed_contact", "qualified_untouched", "only_missed_attempts"],
            snoozeDays: Number.isInteger(raw.iris.dailyFollowUp.snoozeDays) && raw.iris.dailyFollowUp.snoozeDays > 0 ? raw.iris.dailyFollowUp.snoozeDays : 3,
          }
        : undefined,
      patternDigest: raw.iris.patternDigest
        ? {
            enabled: raw.iris.patternDigest.enabled === true,
            userIds: Array.isArray(raw.iris.patternDigest.userIds) ? raw.iris.patternDigest.userIds.filter((x: unknown) => typeof x === "string") : [],
            minRepeat: Number.isInteger(raw.iris.patternDigest.minRepeat) && raw.iris.patternDigest.minRepeat > 0 ? raw.iris.patternDigest.minRepeat : 3,
            lookbackDays: Number.isInteger(raw.iris.patternDigest.lookbackDays) && raw.iris.patternDigest.lookbackDays > 0 ? raw.iris.patternDigest.lookbackDays : 7,
          }
        : undefined,
      moveAfterConnectedCall: raw.iris.moveAfterConnectedCall
        ? {
            enabled: raw.iris.moveAfterConnectedCall.enabled === true,
            fromStagePatterns: Array.isArray(raw.iris.moveAfterConnectedCall.fromStagePatterns) ? raw.iris.moveAfterConnectedCall.fromStagePatterns.filter((x: unknown) => typeof x === "string") : [],
          }
        : undefined,
      stuckLeads: raw.iris.stuckLeads
        ? (() => {
            const c = raw.iris.stuckLeads;
            const pos = (v: unknown, d: number) => (Number.isInteger(v) && (v as number) > 0 ? (v as number) : d);
            return {
              enabled: c.enabled === true,
              stagePatterns: Array.isArray(c.stagePatterns) ? c.stagePatterns.filter((x: unknown) => typeof x === "string") : [],
              stageTags: c.stageTags && typeof c.stageTags === "object" ? Object.fromEntries(Object.entries(c.stageTags).filter(([k, v]) => typeof k === "string" && typeof v === "string").map(([k, v]) => [k.trim().toLowerCase(), v as string])) : {},
              maxCallsPerDay: pos(c.maxCallsPerDay, 4),
              maxTextsPerDay: pos(c.maxTextsPerDay, 3),
              maxMovesPerDay: pos(c.maxMovesPerDay, 10),
              extraTriesForUnfinishedCalls: pos(c.extraTriesForUnfinishedCalls, 2),
              quietDays: pos(c.quietDays, 3),
              giveUpAfterDays: pos(c.giveUpAfterDays, 5),
              maxNudges: pos(c.maxNudges, 2),
              autoContactMaxDays: pos(c.autoContactMaxDays, 60),
              recheckDays: pos(c.recheckDays, 3),
              personRepeatDays: pos(c.personRepeatDays, 7),
            };
          })()
        : undefined,
      asapWatch: raw.iris.asapWatch
        ? {
            enabled: raw.iris.asapWatch.enabled === true,
            skipStages: Array.isArray(raw.iris.asapWatch.skipStages) ? raw.iris.asapWatch.skipStages.filter((s: unknown) => typeof s === "string") : [],
            ...(typeof raw.iris.asapWatch.minHoursBetweenTexts === "number" ? { minHoursBetweenTexts: raw.iris.asapWatch.minHoursBetweenTexts } : {}),
            ...(typeof raw.iris.asapWatch.maxTexts === "number" ? { maxTexts: raw.iris.asapWatch.maxTexts } : {}),
            ...(typeof raw.iris.asapWatch.maxDays === "number" ? { maxDays: raw.iris.asapWatch.maxDays } : {}),
            ...(typeof raw.iris.asapWatch.sendFromHour === "number" ? { sendFromHour: raw.iris.asapWatch.sendFromHour } : {}),
            ...(typeof raw.iris.asapWatch.sendToHour === "number" ? { sendToHour: raw.iris.asapWatch.sendToHour } : {}),
          }
        : undefined,
      callbackWatch: raw.iris.callbackWatch
        ? {
            enabled: raw.iris.callbackWatch.enabled === true,
            ...(typeof raw.iris.callbackWatch.lookbackHours === "number" ? { lookbackHours: raw.iris.callbackWatch.lookbackHours } : {}),
          }
        : undefined,
      leadReview: raw.iris.leadReview
        ? {
            excludeEmailDomains: Array.isArray(raw.iris.leadReview.excludeEmailDomains) ? raw.iris.leadReview.excludeEmailDomains.filter((d: unknown) => typeof d === "string") : [],
            excludeContactIds: Array.isArray(raw.iris.leadReview.excludeContactIds) ? raw.iris.leadReview.excludeContactIds.filter((d: unknown) => typeof d === "string") : [],
          }
        : undefined,
      dailySummary: typeof raw.iris.dailySummary?.channel === "string" && raw.iris.dailySummary.channel ? { channel: raw.iris.dailySummary.channel } : undefined,
      vapiCallUrlTemplate: typeof raw.iris.links?.vapiCallUrl === "string" && raw.iris.links.vapiCallUrl.includes("{callId}") ? raw.iris.links.vapiCallUrl : undefined,
      callAlerts: Array.isArray(raw.iris.callAlerts?.userIds) && raw.iris.callAlerts.userIds.length > 0 ? { userIds: raw.iris.callAlerts.userIds } : undefined,
      liveTransferSlack: raw.iris.liveTransferSlack?.channel
        ? { channel: raw.iris.liveTransferSlack.channel, clientLabel: raw.iris.liveTransferSlack.clientLabel || raw.clientName }
        : undefined,
    };
  } catch {
    return null;
  }
}

/** Brand name + service city, for the opener line and out-of-area responses. */
export function loadClientBranding(clientId: string): { brandName: string; city: string } | null {
  try {
    const raw = JSON.parse(
      readFileSync(join(process.cwd(), "config", "clients", `${clientId}.json`), "utf-8")
    );
    if (!raw?.clientName || !raw?.market?.city) return null;
    return { brandName: raw.clientName, city: raw.market.city };
  } catch {
    return null;
  }
}

/**
 * How long to wait after a lead comes in before Iris actually dials —
 * Mark's requirement: the GHL SMS automation needs time to actually send
 * before Iris calls on top of it, or the lead gets a call before the text
 * that was supposed to precede it. 5 minutes is a fixed wait, not a delivery
 * confirmation — GHL doesn't expose an SMS-delivered webhook this system
 * currently listens for, so this is the practical proxy for "the text has
 * almost certainly gone out by now."
 */
const CALL_DELAY_MINUTES = 5;

// ─── Event Subscriptions ───

/**
 * Scout emits lead.enriched once per lead, at intake, with clientId already
 * resolved (not a raw GHL locationId) and firstTouch: true only when nobody
 * has engaged the lead yet — see agents/scout/intake.ts's isFirstTouch.
 *
 * Does NOT dial here — only queues attempt 1, CALL_DELAY_MINUTES out, so the
 * GHL SMS automation gets a head start before Iris calls on top of it.
 * Whether that dial (and each one after it) actually happens is decided at
 * resolution time (agents/iris/dial-pending.ts) by a FRESH re-check, not
 * the firstTouch value captured here, which can go stale in those 5
 * minutes if the human ISA reaches the lead first. dial-pending.ts owns
 * the rest of the 2-per-day/3-4-day cadence itself from there — it
 * reschedules this same row for the next attempt after each one, using
 * cadence.ts's decideNextAttempt/nextAttemptTime, until the lead is
 * touched or the sequence runs out. ON CONFLICT DO NOTHING because a
 * second lead.enriched for a contact that already has a pending dial
 * should not queue a duplicate sequence.
 */
eventBus.subscribe("lead.enriched", async (event) => {
  const config = loadIrisConfig(event.clientId);
  const lead = event.data as unknown as NormalisedLead;

  if (!config) {
    console.log(`[IRS] No iris config for ${event.clientId} — skipping.`);
    return;
  }
  if (!lead.phone) {
    console.log(`[IRS] ${lead.name || lead.contactId} has no phone on file — cannot qualify by voice.`);
    return;
  }
  // Mark's spec, 2026-09-12: never place a call without a confirmed lead
  // name — lead.name here already reflects Scout's own GHL-contact/form
  // lookup (agents/scout/intake.ts), so a null value means genuinely no
  // name was found anywhere, not just an unchecked field. Re-checked again
  // right before the actual dial in dial-pending.ts, same dual-check
  // pattern as lead.phone above (queue time here, dial time there).
  if (!lead.name) {
    console.log(`[IRS] ${lead.contactId} has no confirmed name on file — not calling until one exists.`);
    return;
  }
  if (!lead.firstTouch) {
    console.log(`[IRS] ${lead.name || lead.contactId} already worked — not opening a new sequence.`);
    return;
  }

  try {
    // Mark's instruction, 2026-09-11: real calling-hours compliance — the
    // 5-minute SMS-head-start delay alone has no time-of-day check at all,
    // so a lead who fills out a form at 2am would otherwise get called at
    // 2:05am. Computed in JS, in the CLIENT's own configured business
    // timezone, so a candidate outside legal hours can be rescheduled.
    //
    // Mark's follow-up, 2026-09-24: rescheduling used to land on the
    // literal earliest legal instant (8am sharp) — confirmed live on a
    // real overnight lead (Jalpesh Patel, form submitted ~10:40pm, called
    // at exactly 8:00am) — which felt like an aggressive edge case rather
    // than a normal business call. Now lands on the SAME slot the regular
    // cadence already uses (10am) instead, so an overnight lead's first
    // call feels like any other scheduled attempt. A lead who submits
    // during legal hours is unaffected — still called within minutes.
    if (isIrisRetired(event.clientId)) {
      console.log(`[IRS] Not queueing a dial for ${lead.name || lead.contactId}: Iris is retired from ${event.clientId}.`);
      return;
    }
    const timeZone = config.timezone || "America/St_Johns";
    const candidate = new Date(Date.now() + CALL_DELAY_MINUTES * 60 * 1000);
    const callAfter = isWithinLegalCallingWindow(candidate, timeZone) ? candidate : nextFirstSlotTime(config.outreachCadence, timeZone);
    await query(
      `INSERT INTO iris_pending_calls (client_id, contact_id, lead, call_after)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (client_id, contact_id) DO NOTHING`,
      [event.clientId, lead.contactId, JSON.stringify(lead), callAfter]
    );
    console.log(
      `[IRS] Queued a dial for ${lead.name || lead.contactId} (${lead.phone}) at ${callAfter.toISOString()} ` +
        `— waiting for the GHL SMS automation to send first, and for a legal calling hour.`
    );
  } catch (error) {
    console.error(`[IRS] Failed to queue dial for ${lead.contactId}:`, error instanceof Error ? error.message : error);
  }
});
