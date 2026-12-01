/**
 * Iris's text-channel qualification — Mark's confirmed scope, 2026-09-23:
 * "Full qualification via text," the same real depth as a live call, not
 * just a sentiment classifier (contrast agents/quarry/outreach.ts's
 * handleReply and agents/ember/webhooks.ts's emberHandleInboundMessage,
 * which only classify positive/negative/unclear).
 *
 * Entry point mirrors emberHandleInboundMessage's own shape on purpose —
 * webhooks/ghl-webhook.ts's /message route tries this FIRST (3% Realty is
 * Iris's live client today), then falls through to Ember unchanged if this
 * returns false. Self-scoped the same way Ember's handler is: a contact
 * with no iris_pending_calls row at all, or one already resolved, is simply
 * not Iris's to answer, and the caller falls through.
 */
import { linkLineFor } from "./links";
import { query } from "../../shared/db";
import { NormalisedLead, buildKeyToId } from "../scout/intake";
import { loadIrisConfig, loadClientBranding } from "./index";
import { buildSmsQualificationPrompt, buildNoShowSmsPrompt } from "./scripts";
import { NO_SHOW_SOURCE } from "./no-show-state";
import { notNowQuote } from "./decline";
import { mightBeStop, recordNotNow, recordOptOut } from "./opt-out";
import { classifyInboundText, lastInboundText, recentTexts } from "./text-signals";
import { appendNoteToContact } from "./notes";
import { checkHumanTouch, DEFAULT_HUMAN_HANDS_OFF_DAYS } from "./human-touch";
import { IrisConfig, qualify, QualificationAnswers, smsBookingCalendarForIntent, CallIntent } from "./qualification";
import { clampToLegalCallingWindow, formatLocal, resolveRequestedTime } from "./cadence";
import { chatWithTools, ChatMessage, ToolDef } from "../../shared/claude";
import { loadHistory, appendHistory } from "../../shared/conversation-memory";
import { sendMessage } from "../../shared/slack";
import { getGhlConfig, getLocationTimezone, getCustomFieldDefs, updateContact, addContactTags, sendSMS } from "../../shared/ghl";
import { isIrisRetired } from "./retirement";

const AGENT_ID = "iris";

// Same bounded round-trip cap as BaseAgent.runToolLoop (agents/base-agent.ts)
// — this loop isn't a BaseAgent (no Slack channel/thread, replies go out as
// SMS instead), so it can't reuse that method directly, but the same "don't
// let a confused model loop forever" reasoning applies here too.
const MAX_SMS_TOOL_TURNS = 6;

// Same env var/default as webhooks/vapi-webhook.ts's CALL_LOG_CHANNEL — kept
// as a separate local copy rather than importing across that boundary, same
// reasoning text-signals.ts already gives for its own local MIN_MINUTES_OUT
// copy: both name the same real Slack channel, but there's no shared owner
// worth introducing an import for.
import { CALL_LOG_CHANNEL } from "./channels";

function historyKey(clientId: string, contactId: string, noShowFollowupId?: string): string {
  // A no-show follow-up is its own conversation: it must not inherit the lead's earlier qualification thread.
  return noShowFollowupId ? `sms:${clientId}:${contactId}:no-show:${noShowFollowupId}` : `sms:${clientId}:${contactId}`;
}

interface IrisLeadRow {
  client_id: string;
  contact_id: string;
  lead: NormalisedLead;
  status: string;
  /** 'ember' for an old lead Ember handed over; null for normal intake. */
  source: string | null;
  resolution_reason?: string | null;
}

async function loadIrisLeadRow(contactId: string): Promise<IrisLeadRow | null> {
  const rows = await query<IrisLeadRow>(
    `SELECT client_id, contact_id, lead, status, source, resolution_reason FROM iris_pending_calls WHERE contact_id = $1 LIMIT 1`,
    [contactId]
  );
  return rows[0] ?? null;
}

/**
 * "Please no Calls" (Kelly Joseph, 2026-11-06, replying to the intake text) means no PHONE calls — not "I'm
 * not interested". The old handling closed her row, tagged her "do not call" (which every other watcher reads
 * as stop-everything) and told her we would never reach out again. Now the row stays open for text with its
 * call time pushed to infinity so nothing dials her, the lead is flagged noCalls so the text prompt qualifies
 * by text and asks when an agent can talk to her, and the tag is "no calls" — checked before every dial
 * (dial-pending.ts) and by Slack call requests, but not a reason to stop texting.
 */
export const NO_CALLS_TAG = "no calls";

export async function markLeadNoCalls(clientId: string, contactId: string, ghl: { locationId: string; apiKey: string }, reason = "lead asked for no calls — text only"): Promise<void> {
  await query(
    `UPDATE iris_pending_calls
     SET lead = lead || '{"noCalls": true}'::jsonb, call_after = 'infinity', status = 'pending', resolution_reason = $3, resolved_at = NULL
     WHERE client_id = $1 AND contact_id = $2`,
    [clientId, contactId, reason]
  );
  await addContactTags(contactId, [NO_CALLS_TAG], ghl.locationId, ghl.apiKey).catch((error) => {
    console.error(`[IRS-SMS] Failed to tag contact ${contactId} as "${NO_CALLS_TAG}":`, error instanceof Error ? error.message : error);
  });
}

/** Ends the calling sequence outright — a concluded text exchange (opted out or handed off) is not "gone cold," it's actually done. */
async function finishIrisLead(clientId: string, contactId: string, reason: string): Promise<void> {
  await query(
    `UPDATE iris_pending_calls SET status = 'skipped', resolution_reason = $3, resolved_at = now() WHERE client_id = $1 AND contact_id = $2`,
    [clientId, contactId, reason]
  );
}

/**
 * Mark's instruction, 2026-09-25: never reply instantly — "so the lead
 * would not think they are chatting to an automation. Just like a human
 * taking some time to read and type." Applies to EVERY reply Iris sends
 * over text, not just a subset of leads. At least 30s, plus a little per
 * character (typing time, capped so a long reply doesn't take forever),
 * plus random jitter so the gap is never identical twice.
 *
 * Measured from when the lead's text ARRIVED (receivedAt), not from when
 * this function started running — a reply that took a while to generate
 * (a slow model call, a retry) shouldn't stack its own delay on top of
 * time that's already passed.
 */
const HUMAN_REPLY_MIN_MS = 30_000;
const HUMAN_TYPING_MS_PER_CHAR = 50; // ~1s per 20 characters
const HUMAN_TYPING_MAX_MS = 15_000;
const HUMAN_JITTER_MS = 10_000;

export function humanReplyDelayMs(
  receivedAt: Date,
  reply: string,
  now: Date = new Date(),
  random: () => number = Math.random
): number {
  const typing = Math.min(reply.length * HUMAN_TYPING_MS_PER_CHAR, HUMAN_TYPING_MAX_MS);
  const target = HUMAN_REPLY_MIN_MS + typing + Math.floor(random() * HUMAN_JITTER_MS);
  return Math.max(0, target - (now.getTime() - receivedAt.getTime()));
}

export interface InboundSmsOptions {
  /** When the lead's text arrived (GHL's dateAdded). Defaults to now — the webhook path. */
  receivedAt?: Date;
  /** Injected so tests don't actually wait. */
  wait?: (ms: number) => Promise<void>;
}

const realWait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export const SMS_TOOLS: ToolDef[] = [
  {
    name: "save_qualification_notes",
    description:
      "Saves a structured qualification summary to the CRM, visible to whoever picks up this lead. Call this ONCE, right before request_human_followup — after every question has been asked or declined, so the summary reflects everything actually gathered this conversation, never invented or guessed.",
    input_schema: {
      type: "object",
      properties: {
        notes: {
          type: "string",
          description:
            "A concise, structured note using ONLY information actually collected this conversation — line-per-fact, never a field that wasn't actually provided (leave it out rather than guessing).",
        },
      },
      required: ["notes"],
    },
  },
  {
    name: "request_human_followup",
    description:
      "Ends this qualification conversation and hands the lead to a real team member to book a time — texting can't book or transfer live, so this is how a text conversation actually concludes. Call this ONCE, after save_qualification_notes.",
    input_schema: {
      type: "object",
      properties: {
        summary: {
          type: "string",
          description: "One or two sentences a teammate can read at a glance — who this is and what they want.",
        },
        text_only: {
          type: "boolean",
          description:
            "Set true ONLY when the lead was qualified by text and refuses phone calls (they want text only). The team is then told to follow up manually and nothing is booked or called. Leave it out otherwise.",
        },
      },
      required: ["summary"],
    },
  },
];

/**
 * Offered only when config.smsCallHandoff is on (Mark, 2026-09-24: the goal
 * for a lead who qualifies by text is a live transfer, not a human booking
 * later). The model supplies the answers it collected; the QUALIFIED-OR-NOT
 * decision is made here by the same qualify() voice calls use, never by the
 * model — so a lead is scored identically whether they answered on the
 * phone or by text.
 */
export const SCHEDULE_TRANSFER_CALL_TOOL: ToolDef = {
  name: "schedule_transfer_call",
  description:
    "Queues a phone call from Iris to this lead so they can be live-transferred to an agent. Call ONCE, right after save_qualification_notes, with when = \"now\" unless the lead already named a time. Returns exactly what to text back.",
  input_schema: {
    type: "object",
    properties: {
      intent: { type: "string", enum: ["buyer", "seller", "downsize", "upgrading", "unknown"] },
      area: { type: ["string", "null"], description: "Area/neighbourhood they named, or null if not given." },
      propertyDetails: { type: ["string", "null"], description: "Property type + beds/baths, or null." },
      timeline: { type: ["string", "null"], description: "Their timeline in their own words, or null." },
      budget: { type: ["string", "null"], description: "Budget/price range, or null." },
      financing: {
        type: ["string", "null"],
        enum: ["cash", "pre-approved", "in-progress", "not-approved", null],
        description: "Buyers only. null if not given or seller.",
      },
      when: {
        type: "string",
        description: 'Either "now", or an ISO 8601 timestamp WITH timezone offset for the time they asked for.',
      },
    },
    required: ["intent", "when"],
  },
};

/**
 * Booking by text (Mark, 2026-10-15): once a lead is prequalified, Iris asks when they're
 * free for a quick call with an agent and, if they name a time, books it on the real
 * calendar — the same live-calendar check and booking a phone call uses. Offered with the
 * call handoff (config.smsCallHandoff).
 */
export const CHECK_AVAILABILITY_SMS_TOOL: ToolDef = {
  name: "check_availability",
  description:
    "Checks the real calendar for the time the lead asked for. Read-only — it never books anything. Returns whether that exact time is open, or the real open times nearest it. Call it whenever the lead names a day/time for the call, BEFORE book_appointment.",
  input_schema: {
    type: "object",
    properties: {
      intent: { type: "string", enum: ["buyer", "seller", "downsize", "upgrading"], description: "Which calendar: seller/downsize use the seller calendar, buyer/upgrading the buyer one." },
      requestedTime: {
        type: "string",
        description: 'The moment the lead named, in THEIR local time, as an ISO 8601 timestamp WITHOUT a timezone offset (e.g. "2026-10-16T14:00:00"), worked out from the current date and time given at the top of your instructions.',
      },
    },
    required: ["intent", "requestedTime"],
  },
};

export const BOOK_APPOINTMENT_SMS_TOOL: ToolDef = {
  name: "book_appointment",
  description:
    "Books the call as a real calendar appointment. Only after check_availability returned that exact time as available (or one of its real open times the lead picked) — pass its isoTime VERBATIM, never one you worked out yourself. Returns whether it was really booked.",
  input_schema: {
    type: "object",
    properties: {
      intent: { type: "string", enum: ["buyer", "seller", "downsize", "upgrading"] },
      isoTime: { type: "string", description: "The exact isoTime value check_availability gave you, copied verbatim." },
      notes: { type: "string", description: "One short line summarising what you gathered (type of home, area, timeline, budget) so the agent has it. Only facts the lead actually gave." },
    },
    required: ["intent", "isoTime"],
  },
};

/** Earliest a "now" call goes out — long enough for the confirmation text to land first. */
const TRANSFER_CALL_MIN_DELAY_MINUTES = 2;
const TRANSFER_CALL_MAX_DAYS_OUT = 7;

async function scheduleTransferCall(
  clientId: string,
  contactId: string,
  config: IrisConfig,
  timezone: string,
  input: any
): Promise<string> {
  const answers: QualificationAnswers = {
    intent: ["buyer", "seller", "downsize", "upgrading"].includes(input?.intent) ? input.intent : "unknown",
    area: typeof input?.area === "string" && input.area.trim() ? input.area.trim() : null,
    propertyDetails: typeof input?.propertyDetails === "string" && input.propertyDetails.trim() ? input.propertyDetails.trim() : null,
    timeline: typeof input?.timeline === "string" && input.timeline.trim() ? input.timeline.trim() : null,
    budget: typeof input?.budget === "string" && input.budget.trim() ? input.budget.trim() : null,
    financing: ["cash", "pre-approved", "in-progress", "not-approved"].includes(input?.financing) ? input.financing : null,
  };
  const result = qualify(config, answers);
  // No score bar here. Whoever Iris took through every question by text is qualified, and
  // she calls to connect them (Mark, 2026-10-15). Samir Benslimane answered everything
  // — a seller, $450K, address given — but the numeric score (25, bar 40) would have
  // refused the call and left him with a vague "someone will reach out". The score is
  // still kept for the Slack note below.

  const now = Date.now();
  let when = new Date(now + TRANSFER_CALL_MIN_DELAY_MINUTES * 60_000);
  if (typeof input?.when === "string" && input.when.trim().toLowerCase() !== "now") {
    const asked = resolveRequestedTime(input.when.trim(), timezone);
    if (!asked) {
      return 'NOT scheduled — that time could not be read. Ask them again for a time, then call this tool with "now" or a full ISO 8601 timestamp.';
    }
    if (asked.getTime() - now > TRANSFER_CALL_MAX_DAYS_OUT * 86_400_000) {
      return `NOT scheduled — that's more than ${TRANSFER_CALL_MAX_DAYS_OUT} days out. Ask for a time within the next few days.`;
    }
    if (asked.getTime() > when.getTime()) when = asked;
  }
  // Never outside 8am–9pm local, same rule as every other Iris dial.
  when = clampToLegalCallingWindow(when, timezone);

  await query(
    `UPDATE iris_pending_calls
        SET call_after = $3, status = 'pending', is_explicit_callback = true, sms_scheduled = true,
            resolution_reason = 'qualified by text — live-transfer call scheduled', resolved_at = NULL
      WHERE client_id = $1 AND contact_id = $2`,
    [clientId, contactId, when]
  );

  const localTime = when.toLocaleString("en-US", { timeZone: timezone, weekday: "short", hour: "numeric", minute: "2-digit" });
  await sendMessage(AGENT_ID, {
    channel: CALL_LOG_CHANNEL,
    text: `📞 Iris qualified a lead over text (score ${result.score}) and will call them ${localTime} for a live transfer — contact ${contactId}.${await linkSuffix(clientId, contactId)}`,
  }).catch((error) => {
    console.error(`[IRS-SMS] Failed to post transfer-call notice to Slack:`, error instanceof Error ? error.message : error);
  });

  const minutesOut = Math.round((when.getTime() - now) / 60_000);
  return minutesOut <= 10
    ? "Scheduled. Send ONE short text: Iris will give them a call shortly to connect them with one of our agents, and if it's not a good time or they'd rather another time, that's fine — it can be set up on the call. Then stop."
    : `Scheduled for ${localTime} (their local time). Send ONE short text: Iris will call at ${localTime} to connect them with one of our agents, and if another time suits them better they can say so on the call. Then stop.`;
}

async function executeSmsTool(
  clientId: string,
  contactId: string,
  config: IrisConfig,
  ghlConfig: { locationId: string; apiKey: string },
  name: string,
  input: any,
  timezone: string,
  source: string | null = null
): Promise<string> {
  const isNoShow = source === NO_SHOW_SOURCE;
  if (name === "schedule_transfer_call") {
    if (!config.smsCallHandoff) throw new Error("schedule_transfer_call is not enabled for this client");
    return scheduleTransferCall(clientId, contactId, config, timezone, input);
  }
  if (name === "save_qualification_notes") {
    const notes = typeof input?.notes === "string" ? input.notes.trim() : "";
    if (!notes) return "No notes were given — this is an error in how you called the tool. Compose the structured summary and call this tool again.";

    try {
      const defs = await getCustomFieldDefs(ghlConfig.locationId, ghlConfig.apiKey);
      const fieldId = buildKeyToId(defs).get(config.callbackNotesFieldKey);
      if (!fieldId) {
        console.warn(`[IRS-SMS] callbackNotesFieldKey "${config.callbackNotesFieldKey}" did not resolve to a field id for ${clientId} — skipping.`);
        return "Could not reach the CRM right now — continue normally, a teammate will fill this in directly.";
      }
      await updateContact(contactId, { customFields: [{ id: fieldId, value: notes }] }, ghlConfig.locationId, ghlConfig.apiKey);
    } catch (error) {
      console.error(`[IRS-SMS] Failed to write qualification notes for ${contactId}:`, error instanceof Error ? error.message : error);
      return "Could not reach the CRM right now — continue normally, a teammate will fill this in directly.";
    }
    return "Notes saved. Continue normally — no need to mention this to the lead.";
  }

  if (name === "request_human_followup") {
    const summary = typeof input?.summary === "string" && input.summary.trim() ? input.summary.trim() : "(no summary given)";
    // A lead qualified by text who still refuses calls (Mark, 2026-11-17): the team follows up by hand. Nothing is
    // booked or dialled, and Slack says so, so nobody reads it as "book this lead a call".
    const textOnly = input?.text_only === true && !isNoShow;

    if (!isNoShow) {
      await addContactTags(contactId, ["iris sms qualified"], ghlConfig.locationId, ghlConfig.apiKey).catch((error) => {
        console.error(`[IRS-SMS] Failed to tag contact ${contactId}:`, error instanceof Error ? error.message : error);
      });
    }
    if (textOnly) {
      await appendNoteToContact(clientId, contactId, `Iris: qualified by text. The lead does not want phone calls (text only) — needs manual follow-up from the team. ${summary}`).catch((error) => {
        console.error(`[IRS-SMS] Failed to write the text-only note for ${contactId}:`, error instanceof Error ? error.message : error);
      });
    }
    await finishIrisLead(clientId, contactId, isNoShow ? "no-show follow-up — handed to a teammate" : textOnly ? "qualified via text — text only, manual follow-up" : "qualified via text — handed off for human follow-up");
    let slackSent = true;
    await sendMessage(AGENT_ID, {
      channel: CALL_LOG_CHANNEL,
      text: textOnly
        ? `📵💬 Iris qualified a lead over text, but they do NOT want phone calls. The 3% team should follow up by hand (text or email). No call is booked or scheduled:\n${summary}${await linkSuffix(clientId, contactId)}`
        : `${isNoShow ? "🔁 A no-show lead replied and needs a person (Iris stopped texting)" : "💬 Iris qualified a lead over text and needs a human to book them"}:\n${summary}${await linkSuffix(clientId, contactId)}`,
    }).catch((error) => {
      slackSent = false;
      console.error(`[IRS-SMS] Failed to post handoff to Slack:`, error instanceof Error ? error.message : error);
    });

    if (!slackSent) {
      return "The lead is recorded as handed off in the CRM, but the Slack alert to the team FAILED, so never say or imply the team has been notified. Tell the lead only that you have passed their details along, then stop.";
    }
    return textOnly
      ? "Handed off to the team for manual follow-up (no call). Tell the lead briefly that one of our agents will message them with listings — never promise a time and never mention a call — then stop."
      : "Handed off to the team. Tell the lead briefly that someone will reach out to book a time — never promise a specific time yourself — then stop.";
  }

  if (name === "check_availability" || name === "book_appointment") {
    if (!config.smsCallHandoff && !isNoShow) throw new Error(`${name} is not enabled for this client`);
    const intent: CallIntent = ["buyer", "seller", "downsize", "upgrading"].includes(input?.intent) ? input.intent : "unknown";
    const calendarId = smsBookingCalendarForIntent(config, intent);
    if (!calendarId) return "There's no calendar set up for this kind of lead — don't try to book. Call request_human_followup so a teammate books a time.";
    // Loaded on demand: the booking logic lives with the phone tools (webhooks/vapi-tools.ts), which import this agent.
    const tools = await import("../../webhooks/vapi-tools");

    if (name === "check_availability") return tools.handleCheckAvailability(clientId, calendarId, input?.requestedTime);

    const leadNotes = typeof input?.notes === "string" ? input.notes.trim() : "";
    const outcome = await tools.handleBookAppointment(clientId, contactId, calendarId, intent, input?.isoTime, leadNotes, undefined, undefined, "Iris (by text)");
    if (!outcome.success) return outcome.result.replace(/Do not tell the lead there's a technical issue\.?/g, "");
    // The lead is booked: stop any call Iris had lined up for them, and tell the team.
    await finishIrisLead(clientId, contactId, isNoShow ? "no-show rebooked by text — appointment made" : "qualified and booked by text — appointment made");
    if (!isNoShow) await addContactTags(contactId, ["iris sms qualified"], ghlConfig.locationId, ghlConfig.apiKey).catch(() => {});
    const when = outcome.result.match(/^Booked for (.+?)\. /)?.[1] ?? "the time you agreed";
    return `Booked for ${when} — it's a real appointment now. Send ONE short text confirming it ("You're all set for ${when} — one of our agents will give you a call then.") and stop. Never mention a different time.`;
  }

  throw new Error(`Unknown SMS tool: ${name}`);
}

/**
 * An inbound SMS from a contact. Returns true if Iris handled it (whether
 * or not she actually replied — an opt-out is still "handled"), false if
 * this contact isn't Iris's to answer at all, so the caller can fall
 * through to Ember.
 */
/**
 * Texts from one lead are answered strictly one at a time, in the order they
 * arrived. Each reply waits a human-sized delay, and GHL fires a webhook per
 * message — so a lead who sends two texts in a row had both handled at once,
 * and the replies landed out of order and out of context (Dawnie Kearney,
 * 2026-10-08: "Iris will give you a call then" arrived AFTER the answer to
 * her next message). Queued per contact; the second text is processed only
 * once the first reply has gone out, so it sees that reply in the history.
 */
const inboundQueues = new Map<string, Promise<unknown>>();

export async function irisHandleInboundSms(contactId: string, text: string, options: InboundSmsOptions = {}): Promise<boolean> {
  const previous = inboundQueues.get(contactId) ?? Promise.resolve();
  const run = previous.catch(() => {}).then(() => handleInboundSms(contactId, text, options));
  inboundQueues.set(contactId, run);
  try {
    return await run;
  } finally {
    if (inboundQueues.get(contactId) === run) inboundQueues.delete(contactId);
  }
}

/** Don't answer while the GHL automation is still mid-sequence: wait until its last text is this old. */
const AUTOMATION_QUIET_MS = 45_000;
const AUTOMATION_QUIET_MAX_WAIT_MS = 60_000;

async function recentTextsOnceAutomationQuiet(
  contactId: string,
  ghlConfig: { locationId: string; apiKey: string },
  wait: (ms: number) => Promise<void>
) {
  let texts = await recentTexts(contactId, ghlConfig.locationId, ghlConfig.apiKey);
  const lastAutomated = [...texts].reverse().find((t) => t.from === "us" && t.source === "workflow");
  if (lastAutomated?.at) {
    const age = Date.now() - Date.parse(lastAutomated.at);
    if (age >= 0 && age < AUTOMATION_QUIET_MS) {
      await wait(Math.min(AUTOMATION_QUIET_MS - age, AUTOMATION_QUIET_MAX_WAIT_MS));
      texts = await recentTexts(contactId, ghlConfig.locationId, ghlConfig.apiKey);
    }
  }
  return texts;
}

/**
 * A lead who names a time for the call over text ("Tuesday would be a good
 * time") has it stored right away, with a note on their record — not left to
 * the pre-dial check, which only ever reads their MOST RECENT text and so
 * loses it the moment they send another message.
 */
async function recordTextCallback(clientId: string, contactId: string, when: Date, timezone: string): Promise<void> {
  await query(
    `UPDATE iris_pending_calls
     SET call_after = $3, status = 'pending', is_explicit_callback = true, callback_misses = 0,
         resolution_reason = 'lead requested this time via text', resolved_at = NULL
     WHERE client_id = $1 AND contact_id = $2`,
    [clientId, contactId, when]
  );
  await appendNoteToContact(clientId, contactId, `Iris: lead asked by text for a call — scheduled for ${formatLocal(when.toISOString(), timezone)}.`).catch((error) => {
    console.error(`[IRS-SMS] Failed to note the text callback for ${contactId}:`, error instanceof Error ? error.message : error);
  });
}

/**
 * A text from a lead whose queue row is no longer pending. Iris does not start a conversation with them, but a clear
 * stop is carried out exactly as for any other lead (tag, Not Interested, the team told). Returns true only when it
 * handled a stop; everything else falls through as before.
 */
async function handleStopOnClosedRow(row: IrisLeadRow, contactId: string, text: string, wait: (ms: number) => Promise<void>): Promise<boolean> {
  // A "not right now" is read too (it is not in the stop hints): it moves the card to Not Ready for Ember.
  if (!mightBeStop(text) && !notNowQuote(text)) return false;
  // Already closed as an opt-out: nothing more to do, and no second acknowledgment.
  if (row.status === "skipped" && /opted out/i.test(row.resolution_reason ?? "")) return false;

  const clientId = row.client_id;
  const config = loadIrisConfig(clientId);
  if (!config) return false;
  const ghlConfig = await getGhlConfig(clientId).catch(() => null);
  if (!ghlConfig) return false;
  const timezone = (await getLocationTimezone(ghlConfig.locationId, ghlConfig.apiKey).catch(() => null)) || config.timezone || "America/St_Johns";
  const name = (row.lead as any)?.name ?? contactId;

  const signal = await classifyInboundText(text, new Date(), timezone);
  if (signal.type === "unsure_stop") {
    await sendMessage(AGENT_ID, {
      channel: CALL_LOG_CHANNEL,
      text: `❓ *${name}* texted something that might mean "stop": "${text.slice(0, 200)}". I did not close or tag them. A teammate should read it and decide.${await linkSuffix(clientId, contactId)}`,
    }).catch(() => {});
    return false;
  }
  if (signal.type === "not_now") {
    // Not a stop: the card goes to Not Ready and Ember follows up. No tag, no goodbye text (Mark, 2026-11-25).
    const summary = await recordNotNow(clientId, contactId, ghlConfig, signal.quote);
    await sendMessage(AGENT_ID, {
      channel: CALL_LOG_CHANNEL,
      text: `💤 *${name}* texted "${signal.quote.slice(0, 160)}" after Iris had already spoken with them. Not a stop: ${summary}. Ember will follow up when they are due.${await linkSuffix(clientId, contactId)}`,
    }).catch(() => {});
    return true;
  }
  if (signal.type !== "opt_out") return false;

  await finishIrisLead(clientId, contactId, "lead opted out via text — cadence stopped");
  const stageSummary = await recordOptOut(clientId, contactId, ghlConfig, signal.quote);
  await sendMessage(AGENT_ID, {
    channel: CALL_LOG_CHANNEL,
    text: `🚫 *${name}* opted out by text after Iris had already spoken with them — tagged "do not call", ${stageSummary}. Their words: "${signal.quote}". If that was a misread, reopen them.${await linkSuffix(clientId, contactId)}`,
  }).catch(() => {});

  // One short acknowledgment, as for any opt-out, unless a teammate is the one talking to them.
  const humanTouch = await checkHumanTouch(contactId, ghlConfig.locationId, ghlConfig.apiKey, config.humanHandsOffDays ?? DEFAULT_HUMAN_HANDS_OFF_DAYS);
  if (humanTouch.status === "none") {
    const reply = "No problem — we won't reach out again. Take care!";
    await wait(humanReplyDelayMs(new Date(), reply));
    await sendSMS(contactId, reply, ghlConfig.locationId, ghlConfig.apiKey).catch((error) => {
      console.error(`[IRS-SMS] Failed to send opt-out acknowledgment to ${contactId}:`, error instanceof Error ? error.message : error);
    });
  }
  return true;
}

async function handleInboundSms(contactId: string, text: string, options: InboundSmsOptions = {}): Promise<boolean> {
  const receivedAt = options.receivedAt ?? new Date();
  const wait = options.wait ?? realWait;
  const pauseLikeAHuman = (reply: string) => wait(humanReplyDelayMs(receivedAt, reply));

  const row = await loadIrisLeadRow(contactId);
  if (!row) return false;
  // Ember owns the TEXT conversation with leads it reactivated (Mark,
  // 2026-10-06: "Ember replies itself"); Iris only places the call Ember
  // queued. Falling through lets the /message route hand it to Ember.
  if (row.source === "ember") return false;
  // Already resolved (exhausted, qualified by voice or a human, opted out,
  // etc.) — not this contact's first real text exchange with Iris. Falls
  // through rather than reopening a concluded lead on an unrelated text —
  // except for a stop: a lead Iris just reached by phone has a 'placed' row, and
  // their "do not reach out any more" must not be ignored (Beverley Bradbury, 2026-11-11).
  if (row.status !== "pending") return handleStopOnClosedRow(row, contactId, text, wait);

  const clientId = row.client_id;
  if (isIrisRetired(clientId)) return false;
  const config = loadIrisConfig(clientId);
  const branding = loadClientBranding(clientId);
  if (!config || !branding) return false;

  const ghlConfig = await getGhlConfig(clientId).catch(() => null);
  if (!ghlConfig) return false;

  // A teammate texting this lead means the conversation is theirs, not Iris's
  // (Mark, 2026-10-10). Returns true — "handled" — so the route doesn't hand
  // the same text on to Ember either. If the thread can't be read, stay quiet
  // rather than risk talking over a person.
  const humanTouch = await checkHumanTouch(contactId, ghlConfig.locationId, ghlConfig.apiKey, config.humanHandsOffDays ?? DEFAULT_HUMAN_HANDS_OFF_DAYS);
  if (humanTouch.status !== "none") {
    console.log(`[IRS-SMS] Staying out of ${contactId}'s text conversation — ${humanTouch.status === "human" ? `a teammate texted them ${humanTouch.at}` : "couldn't verify no teammate is texting them"}.`);
    return true;
  }

  const timezone = (await getLocationTimezone(ghlConfig.locationId, ghlConfig.apiKey).catch(() => null)) || config.timezone || "America/St_Johns";

  const isNoShow = row.source === NO_SHOW_SOURCE;
  const key = historyKey(clientId, contactId, isNoShow ? (row.lead as any)?.noShow?.followupId : undefined);
  const history = await loadHistory(AGENT_ID, key).catch((error) => {
    console.error(`[IRS-SMS] Failed to load conversation history for ${contactId}:`, error instanceof Error ? error.message : error);
    return [] as ChatMessage[];
  });

  // Same conservative classifier dial-pending.ts already uses pre-dial — a
  // clear "stop texting/calling me" ends things outright here too, rather
  // than the qualification loop trying to talk them out of it.
  const signal = await classifyInboundText(text, new Date(), timezone);
  if (signal.type === "opt_out") {
    await finishIrisLead(clientId, contactId, "lead opted out via text — cadence stopped");
    const stageSummary = await recordOptOut(clientId, contactId, ghlConfig, signal.quote);
    // Closing a lead can't be undone by someone who never saw it, so the exact words go to the team right away.
    await sendMessage(AGENT_ID, {
      channel: CALL_LOG_CHANNEL,
      text: `🚫 *${(row.lead as any)?.name ?? contactId}* opted out by text — closed, tagged "do not call", ${stageSummary}. Their words: "${signal.quote}". If that was a misread, reopen them.${await linkSuffix(clientId, contactId)}`,
    }).catch(() => {});
    const reply = "No problem — we won't reach out again. Take care!";
    await pauseLikeAHuman(reply);
    await sendSMS(contactId, reply, ghlConfig.locationId, ghlConfig.apiKey).catch((error) => {
      console.error(`[IRS-SMS] Failed to send opt-out acknowledgment to ${contactId}:`, error instanceof Error ? error.message : error);
    });
    await appendHistory(AGENT_ID, key, "user", text).catch(() => {});
    await appendHistory(AGENT_ID, key, "assistant", reply).catch(() => {});
    return true;
  }

  // "Not right now": not a stop. The card goes to Not Ready, Iris stops calling, and Ember takes over (Mark, 2026-11-25).
  if (signal.type === "not_now") {
    const summary = await recordNotNow(clientId, contactId, ghlConfig, signal.quote);
    await sendMessage(AGENT_ID, {
      channel: CALL_LOG_CHANNEL,
      text: `💤 *${(row.lead as any)?.name ?? contactId}* texted "${signal.quote.slice(0, 160)}". Not a stop: ${summary}. Iris will not call; Ember follows up when they are due.${await linkSuffix(clientId, contactId)}`,
    }).catch(() => {});
    await appendHistory(AGENT_ID, key, "user", text).catch(() => {});
    return true;
  }

  // A message that MIGHT be a stop (temporary, about one thing, a mood). Reversible by default: nothing is closed or tagged,
  // nothing dials, Iris asks what they mean, and the team sees the words in Slack. A plain "stop" next turn closes them.
  const stopCheck = signal.type === "unsure_stop";
  if (stopCheck) {
    await query(
      `UPDATE iris_pending_calls SET call_after = 'infinity', status = 'pending', resolution_reason = 'lead may have asked to stop — checking with them, no calls meanwhile', resolved_at = NULL
       WHERE client_id = $1 AND contact_id = $2`,
      [clientId, contactId]
    );
    await sendMessage(AGENT_ID, {
      channel: CALL_LOG_CHANNEL,
      text: `❓ *${(row.lead as any)?.name ?? contactId}* sent something that might mean "stop": "${text.slice(0, 200)}". I did NOT close them or tag them. No calls will go out, and Iris is asking what they mean.${await linkSuffix(clientId, contactId)}`,
    }).catch(() => {});
  }

  // No calls, but still a prospect: stay on text, qualify, and ask when an agent can talk to them.
  let noCalls = (row.lead as any)?.noCalls === true;
  if (signal.type === "no_calls" && !noCalls) {
    noCalls = true;
    await markLeadNoCalls(clientId, contactId, ghlConfig);
    await appendNoteToContact(clientId, contactId, "Iris: lead asked not to be called — keeping to text and still qualifying.").catch(() => {});
    await sendMessage(AGENT_ID, {
      channel: CALL_LOG_CHANNEL,
      text: `📵 *${(row.lead as any)?.name ?? contactId}* texted "no calls". Not treating that as an opt-out: no calls will go out, and Iris is qualifying by text and asking when an agent can talk to them.${await linkSuffix(clientId, contactId)}`,
    }).catch(() => {});
  }

  // Real mistake found live, 2026-09-25 (Kaitlyn Sheppard): dial-pending.ts's
  // own pre-dial recheck already reads and acts on a lead's FIRST reply to
  // the initial "you'll get a call from Iris — what time works?" outreach
  // text (scheduling the actual callback via this exact same classifier).
  // But this function had no awareness of that at all — a bare "Yes!" then
  // "After 4!" isn't the start of a text qualification conversation, it's
  // confirming a callback time, and launching straight into "are you
  // looking to buy or sell?" right after ignores what the lead actually
  // said. Gated on history.length === 0 (no real text exchange has started
  // yet) so this never derails an ACTUAL ongoing qualification chat where a
  // callback-time aside comes up mid-conversation — there, falling through
  // to the normal loop is correct, since the model has full context to
  // handle it naturally.
  // Mid-conversation, with booking on, a named time is the lead answering "when are you free for a
  // quick call?" — the model books it as a real appointment. Queuing an Iris callback as well would
  // put two things on the calendar for one request. The first reply to the initial outreach text
  // (history empty) keeps the old callback behavior.
  // A no-show follow-up always books the time itself, even on the first reply.
  const bookingHandlesTimes = isNoShow || (config.smsCallHandoff === true && history.length > 0);
  if (signal.type === "schedule_for" && !bookingHandlesTimes) await recordTextCallback(clientId, contactId, signal.when, timezone);

  if (signal.type === "schedule_for" && history.length === 0 && !isNoShow) {
    const reply = "Sounds good — Iris will give you a call then. Talk soon!";
    await pauseLikeAHuman(reply);
    await sendSMS(contactId, reply, ghlConfig.locationId, ghlConfig.apiKey).catch((error) => {
      console.error(`[IRS-SMS] Failed to send callback-time acknowledgment to ${contactId}:`, error instanceof Error ? error.message : error);
    });
    await appendHistory(AGENT_ID, key, "user", text).catch(() => {});
    await appendHistory(AGENT_ID, key, "assistant", reply).catch(() => {});
    return true;
  }

  // Only fetched for a lead's first-ever reply — once a real text exchange
  // is underway, the conversation history already gives the model context,
  // and repeating a live GHL fetch every turn would be wasteful. (Ember's
  // reactivated leads never reach this point: Ember owns their texting, see
  // the source === "ember" early return above.) Real gap found
  // live, 2026-09-25 (Kaitlyn Sheppard): the schedule_for check above only
  // catches a reply that names a SPECIFIC time — a bare "Yes!" replying to
  // the exact same "you'll get a call from Iris — what time works?" text
  // isn't a specific time, so it fell through to here with the model having
  // no idea what it was actually answering, and launched straight into "are
  // you looking to buy or sell?" as if starting a text conversation cold.
  // Giving the model the real preceding outreach text lets it recognize a
  // bare acknowledgment for what it is, instead of hardcoding every possible
  // confirmation phrase ("yes", "sure", "ok", a thumbs up, ...) — the exact
  // reasoning text-signals.ts's own doc comment already gives for using an
  // LLM pass over regex here.
  const initialOutreachText =
    history.length === 0 && !isNoShow
      ? (await lastInboundText(contactId, ghlConfig.locationId, ghlConfig.apiKey).catch(() => null))?.precedingOutbound ?? null
      : null;

  const recent = await recentTextsOnceAutomationQuiet(contactId, ghlConfig, wait);

  const nowLocal = new Date().toLocaleString("en-US", { timeZone: timezone, weekday: "long", year: "numeric", month: "long", day: "numeric", hour: "numeric", minute: "2-digit" });
  const noShowContext = isNoShow ? (row.lead as any)?.noShow : null;
  const systemPrompt = noShowContext
    ? buildNoShowSmsPrompt(row.lead, branding.brandName, branding.city, noShowContext, { recentTexts: recent, nowLocal, timezoneName: timezone })
    : buildSmsQualificationPrompt(config, row.lead, branding.brandName, branding.city, {
        noCalls,
        stopCheck,
        transferResume: Boolean((row.lead as any)?.transferResume),
        recentTexts: recent,
        origin: "form",
        callHandoff: config.smsCallHandoff,
        initialOutreachText,
        nowLocal,
        timezoneName: timezone,
      });
  const requestHumanFollowup: ToolDef = {
    ...SMS_TOOLS.find((t) => t.name === "request_human_followup")!,
    description:
      "Ends this conversation and tells the team a real person should take over. Call it ONCE when the lead is no longer interested, already has another agent, changed their plans, or wants a person to reach out instead of booking by text.",
  };
  const tools = noShowContext
    ? [requestHumanFollowup, CHECK_AVAILABILITY_SMS_TOOL, BOOK_APPOINTMENT_SMS_TOOL]
    : config.smsCallHandoff
      ? [...SMS_TOOLS, ...(noCalls ? [] : [SCHEDULE_TRANSFER_CALL_TOOL]), CHECK_AVAILABILITY_SMS_TOOL, BOOK_APPOINTMENT_SMS_TOOL]
      : SMS_TOOLS;

  let working: ChatMessage[] = [...history, { role: "user", content: text }];
  let finalText = "";

  for (let turn = 0; turn < MAX_SMS_TOOL_TURNS; turn++) {
    const response = await chatWithTools(systemPrompt, working, tools, { maxTokens: 512, temperature: 0.6 });
    working = [...working, { role: "assistant", content: response.content }];

    const toolUses = response.content.filter((b) => b.type === "tool_use");
    finalText = response.content
      .filter((b) => b.type === "text")
      .map((b) => (b as { text: string }).text)
      .join("\n")
      .trim();

    if (response.stop_reason !== "tool_use" || toolUses.length === 0) break;

    const toolResults = await Promise.all(
      toolUses.map(async (tu) => {
        const call = tu as { id: string; name: string; input: any };
        let content: string;
        try {
          content =
            stopCheck
              ? "Error: no tools on this turn — just ask the lead what they mean."
              : noCalls && call.name === "schedule_transfer_call"
              ? "Error: this lead asked for no phone calls — do not schedule one. Ask when an agent can reach them, or use request_human_followup."
              : await executeSmsTool(clientId, contactId, config, ghlConfig, call.name, call.input, timezone, row.source);
        } catch (error) {
          content = `Error: ${error instanceof Error ? error.message : String(error)}`;
        }
        return { type: "tool_result" as const, tool_use_id: call.id, content };
      })
    );
    working = [...working, { role: "user", content: toolResults }];
  }

  const reply = finalText || "Thanks — someone from our team will follow up with you shortly.";

  await pauseLikeAHuman(reply);
  await sendSMS(contactId, reply, ghlConfig.locationId, ghlConfig.apiKey).catch((error) => {
    console.error(`[IRS-SMS] Failed to send reply to ${contactId}:`, error instanceof Error ? error.message : error);
  });

  await appendHistory(AGENT_ID, key, "user", text).catch((error) => {
    console.error(`[IRS-SMS] Failed to persist inbound text for ${contactId}:`, error instanceof Error ? error.message : error);
  });
  await appendHistory(AGENT_ID, key, "assistant", reply).catch((error) => {
    console.error(`[IRS-SMS] Failed to persist reply for ${contactId}:`, error instanceof Error ? error.message : error);
  });

  return true;
}

/**
 * Read-only check for dial-pending.ts's pause-calling gate: is there an
 * ongoing text exchange with this lead at all? A non-empty history under
 * this contact's sms: key means irisHandleInboundSms has actually run for
 * them at least once — distinct from lastInboundText's raw GHL read, which
 * fires on ANY inbound text regardless of whether a real qualification
 * exchange ever started.
 */
export async function hasActiveSmsConversation(clientId: string, contactId: string): Promise<boolean> {
  const history = await loadHistory(AGENT_ID, historyKey(clientId, contactId), 1).catch(() => []);
  return history.length > 0;
}

/** "\n🔗 …" — the GHL contact, so the text thread is one click away — or "" when no link can be built. */
async function linkSuffix(clientId: string, contactId: string): Promise<string> {
  const line = await linkLineFor(clientId, contactId);
  return line ? `\n${line}` : "";
}
