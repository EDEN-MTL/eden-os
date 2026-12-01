/**
 * Resolves Iris's delayed dial queue — the other half of the lead.enriched
 * handler in index.ts, which only inserts a row and waits. Called on a
 * schedule (shared/scheduler), not per-webhook: nothing in this system runs
 * on its own without the scheduler driving it, same reasoning as
 * runMetaSync/runWeeklyLensReport there.
 *
 * Every row gets a FRESH firstTouch re-check against live GHL data before
 * dialing — never trusts the firstTouch value captured when the row was
 * queued, since the human ISA may have reached the lead in the meantime.
 * That's the entire reason cadence.ts takes a fresh check as an input
 * rather than caching it.
 *
 * Whether there's a NEXT attempt is decided elsewhere, once the call has
 * actually ended — see markPlaced/reopenForNextAttempt below. Mark,
 * 2026-09-06: the earlier design decided this immediately after placing
 * the call, before there was any way to know if it would be answered —
 * meaning a lead who picked up and had a real conversation still got
 * called again the next day. Only a genuinely unanswered call (voicemail,
 * no pickup, busy) reopens this row now; a real conversation always ends
 * the sequence, whatever the outcome. webhooks/vapi-webhook.ts's
 * end-of-call handler is the only place that knows which happened.
 */
import { randomUUID } from "crypto";
import { query } from "../../shared/db";
import { recheckFirstTouch, refreshLead } from "../scout";
import { NormalisedLead } from "../scout/intake";
import { loadIrisConfig, loadClientBranding } from "./index";
import { buildLeadQualificationPrompt, extractFirstName } from "./scripts";
import { placeCall, CallingDisabledError } from "./calling";
import { applyPreferredTime, decideNextAttempt, isStatedCallbackTime, nextAttemptTime, nextFirstSlotTime, nextSlotAfter, clampToLegalCallingWindow, nextOpenCallDay, timeOfDayLocal, isWithinLegalCallingWindow } from "./cadence";
import { transferNumberForIntent, callbackCalendarForIntent } from "./qualification";
import { classifyInboundText, lastInboundText, recentTexts } from "./text-signals";
import { decideIntroWait, introTextSent } from "./intro-text";
import { checkHumanTouch, assignedAgentOf, DEFAULT_HUMAN_HANDS_OFF_DAYS } from "./human-touch";
import { hasActiveSmsConversation, markLeadNoCalls, NO_CALLS_TAG } from "./sms";
import { sendMessage } from "../../shared/slack";
import { CALL_LOG_CHANNEL } from "./channels";
import { NO_SHOW_SOURCE, noShowStillApplies } from "./no-show-state";
import { recordNotNow, recordOptOut } from "./opt-out";
import { isTransferResumeRow, transferResumeExpired, whenPhrase, TransferResumeState } from "./transfer-resume";
import { getGhlConfig, getLocationTimezone, addContactTags, getContact } from "../../shared/ghl";
import { isIrisRetired } from "./retirement";

/**
 * Mark's confirmed design, 2026-09-23 (two-way SMS qualification): while a
 * lead is actively texting with Iris, pause outbound calling rather than
 * dialing on top of an active text thread. 24h is a deliberately simple,
 * generous default — a real recheck runs before every attempt anyway (this
 * same file), so the worst case of picking too long a window is calling up
 * to 24h later than strictly necessary once texting truly goes cold, not a
 * lead who never gets called at all.
 */
const SMS_ACTIVE_COLD_OFF_HOURS = 24;
/** Texts from the lead older than this are history, not an instruction — see resolveOne's text-signal check. */
const STALE_INBOUND_TEXT_DAYS = 14;

/** How soon to look again once a call is paused for active texting — not a real cadence attempt, so attempts_made is never bumped for this. */
const SMS_PAUSE_RECHECK_MINUTES = 60;
/** Mark's spec, 2026-10-01: call ~5 minutes after a clear text consent to being called, not immediately — same reasoning as scheduleTransferCall's own TRANSFER_CALL_MIN_DELAY_MINUTES (agents/iris/sms.ts). */
const CALL_CONSENT_DELAY_MINUTES = 5;

/**
 * Client timezone for cadence slot times (10am/2pm local — see
 * cadence.ts's slotHours). Hardcoded because there's exactly one client
 * using Iris today and no per-client timezone field in config yet — same
 * single-client gap already flagged for VAPI_PHONE_NUMBER_ID in
 * agents/iris/index.ts. Move this to config/clients/<id>.json alongside
 * that fix once a second client needs Iris.
 */
const CLIENT_TIMEZONE = "America/St_Johns";

interface PendingCallRow {
  id: number;
  client_id: string;
  contact_id: string;
  lead: NormalisedLead;
  attempts_made: number;
  created_at: Date;
  is_explicit_callback: boolean;
  /** 'ember' = an old lead Ember reactivated and handed over. See schema.sql. */
  source: string | null;
  /** The lead agreed to this call over text. See schema.sql. */
  sms_scheduled: boolean;
  /** A teammate asked for this call in Slack. See schema.sql. */
  human_requested?: boolean;
}

/** Ends the sequence for this row — no further attempts will be scheduled. */
async function finish(id: number, status: "placed" | "skipped" | "failed", reason: string): Promise<void> {
  await query(
    `UPDATE iris_pending_calls SET status = $2, resolution_reason = $3, resolved_at = now() WHERE id = $1`,
    [id, status, reason]
  );
}

/**
 * Records that a call was placed, WITHOUT yet deciding whether there'll be
 * another attempt — that decision moved to webhooks/vapi-webhook.ts's
 * end-of-call handler (see reopenForNextAttempt below), since only it
 * knows whether this call was actually answered. Mark, 2026-09-06: calling
 * a lead who already answered — even if the conversation didn't end in a
 * booking or transfer — is exactly the "called twice" complaint; the old
 * design decided the next attempt immediately after placing THIS one,
 * before there was any way to know if it would be answered at all.
 * attempts_made is bumped here (not later) so the webhook's cadence
 * decision, whenever it runs, sees the correct count.
 */
async function markPlaced(id: number, attemptsMade: number, vapiCallId: string): Promise<void> {
  await query(
    `UPDATE iris_pending_calls
     SET attempts_made = $2, status = 'placed', resolution_reason = $3, resolved_at = now()
     WHERE id = $1`,
    [id, attemptsMade, vapiCallId]
  );
}

/**
 * Every reopen below carries `AND status <> 'skipped'`: a row a teammate stopped in Slack (or that was closed as skipped for any
 * other reason) while its call was still ringing must stay closed. The end-of-call retry used to flip it straight back to
 * 'pending' and Iris called again.
 *
 * Reopens a row for its next scheduled attempt — called by
 * webhooks/vapi-webhook.ts's end-of-call handler once it knows the call
 * genuinely wasn't answered (voicemail, no pickup, busy, or a technical
 * failure before a real conversation). Exported rather than duplicated,
 * since this is the exact same cadence logic runDialPendingCalls used to
 * apply eagerly. Returns false (row left in its terminal "placed" state)
 * when the cadence says the sequence is exhausted.
 */
export async function reopenForNextAttempt(
  id: number,
  clientId: string,
  attemptsMade: number,
  createdAt: Date
): Promise<boolean> {
  const config = loadIrisConfig(clientId);
  if (!config) return false;

  const decision = decideNextAttempt(config.outreachCadence, attemptsMade, { firstTouch: true });
  if (decision !== "attempt") return false;

  const timeZone = config.timezone || CLIENT_TIMEZONE;

  // Day 1 is the day of the FIRST CALL, not the day the lead arrived. Cody Kennie
  // (2026-10-18) came in at 11:47 PM Saturday, so "day 1" was Saturday — and when his
  // first call went out Sunday at 10am, Saturday's 2pm slot and Sunday's 10am slot had
  // both already passed, so attempts 2 and 3 fired five minutes apart, back to back.
  const first = await query<{ first_call: Date | null }>(
    `SELECT min(l.created_at) AS first_call
     FROM iris_call_log l JOIN iris_pending_calls p ON p.contact_id = l.contact_id AND p.client_id = l.client_id
     WHERE p.id = $1 AND l.created_at >= p.created_at`,
    [id]
  ).catch(() => [] as { first_call: Date | null }[]);
  const sequenceStart = first[0]?.first_call ?? createdAt;

  let callAfter = nextAttemptTime(config.outreachCadence, attemptsMade + 1, sequenceStart, timeZone);
  if (!callAfter) return false;
  // Same clamp as the old eager-reschedule path — a lead that comes in
  // outside the 10am-2pm window can make the next slot's theoretical time
  // already past by the time this runs. clampToLegalCallingWindow added
  // 2026-09-11 — this fallback used to be a bare "+5 minutes from now"
  // with no time-of-day check at all, meaning a retry due at, say, 11pm
  // could fire immediately instead of waiting for a legal hour.
  // A slot that's already behind us isn't made up in minutes — it waits for the next real
  // slot, at least an hour out, so a lead is never called twice in quick succession.
  if (callAfter.getTime() <= Date.now() + 60 * 60 * 1000) {
    callAfter = clampToLegalCallingWindow(nextSlotAfter(config.outreachCadence, timeZone, new Date(Date.now() + 60 * 60 * 1000)), timeZone);
  }

  const reopened = await query<{ id: number }>(
    `UPDATE iris_pending_calls
     SET call_after = $2, status = 'pending', resolution_reason = 'not answered — retrying', resolved_at = NULL
     WHERE id = $1 AND status <> 'skipped'
     RETURNING id`,
    [id, callAfter]
  );
  // Nothing updated = the row was closed meanwhile (a teammate's stop): no retry, and the caller must not announce one.
  return reopened.length > 0;
}

/**
 * A no-show follow-up call went unanswered. The next call is the next real slot (10 AM or 2 PM, at least
 * an hour away), until maxCalls have been placed. attempts_made was already bumped when the call went out.
 * Never moves the card or tags the lead. Returns the new time, or null when the calls are used up.
 */
export async function reopenNoShowAfterMiss(id: number, clientId: string, attemptsMade: number): Promise<Date | null> {
  const config = loadIrisConfig(clientId);
  if (!config?.noShowFollowUp || attemptsMade >= config.noShowFollowUp.maxCalls) return null;
  const timeZone = config.timezone || CLIENT_TIMEZONE;
  const callAfter = clampToLegalCallingWindow(nextSlotAfter(config.outreachCadence, timeZone, new Date(Date.now() + 60 * 60 * 1000)), timeZone);
  const reopened = await query<{ id: number }>(
    `UPDATE iris_pending_calls
     SET call_after = $2, status = 'pending', resolution_reason = 'no-show follow-up: not answered, trying again', resolved_at = NULL
     WHERE id = $1 AND status <> 'skipped'
     RETURNING id`,
    [id, callAfter]
  );
  return reopened.length > 0 ? callAfter : null;
}

/** Ends a no-show follow-up whose calls are used up. */
export async function closeNoShowFollowUp(id: number, reason: string): Promise<void> {
  await query(`UPDATE iris_pending_calls SET status = 'skipped', resolution_reason = $2, resolved_at = now() WHERE id = $1`, [id, reason]);
}

/** Mark's spec, 2026-10-05: a callback the lead asked for that goes unanswered gets ONE quick retry about this long after the miss. */
const MISSED_CALLBACK_RETRY_HOURS = 2;
/** The quick retry only lands between these local hours — otherwise it waits for the cadence's first daily slot (10am), not 8pm or 7am. */
const MISSED_CALLBACK_EARLIEST_HOUR = 9;
const MISSED_CALLBACK_LATEST_HOUR = 20;

export type MissedCallbackOutcome =
  | { reopened: false }
  | { reopened: true; callAfter: Date; misses: number; phase: "quick-retry" | "cadence" };

/**
 * A lead-requested callback (or a call the lead agreed to by text) went
 * unanswered. reopenForNextAttempt can't handle these: it only runs for
 * non-explicit rows, and an explicit row can't be handed back to the plain
 * cadence either — the callback note Iris wrote into isa_notes flips the
 * firstTouch gate false, so the next recheck would skip the lead as
 * "already touched". So the row stays explicit (gated on `qualified`
 * instead) and only its schedule changes:
 *   1st miss  -> one quick retry ~2h later, inside 9am-8pm (else next 10am)
 *   2nd+ miss -> the cadence's own next slot, never sooner than the next
 *                10am, until the cadence's attempts are used up.
 * Mark, 2026-10-05, after Saife Sarwar's missed 6:55pm callback was never
 * retried. Returns { reopened: false } when the cadence is exhausted.
 */
export async function reopenAfterMissedCallback(
  id: number,
  clientId: string,
  attemptsMade: number,
  createdAt: Date,
  priorMisses: number,
  /** "16:30": the clock time the lead asked for. Later retries keep to it instead of the cadence's 10 AM / 2 PM. */
  preferredTime: string | null = null
): Promise<MissedCallbackOutcome> {
  const config = loadIrisConfig(clientId);
  if (!config) return { reopened: false };
  if (decideNextAttempt(config.outreachCadence, attemptsMade, { firstTouch: true }) !== "attempt") return { reopened: false };

  const timeZone = config.timezone || CLIENT_TIMEZONE;
  const misses = priorMisses + 1;
  const now = new Date();
  let callAfter: Date;
  if (misses === 1) {
    const candidate = new Date(now.getTime() + MISSED_CALLBACK_RETRY_HOURS * 3_600_000);
    const hour = new Date(candidate.toLocaleString("en-US", { timeZone })).getHours();
    callAfter =
      hour >= MISSED_CALLBACK_EARLIEST_HOUR && hour < MISSED_CALLBACK_LATEST_HOUR
        ? candidate
        : nextFirstSlotTime(config.outreachCadence, timeZone, candidate);
  } else {
    const slot = nextAttemptTime(config.outreachCadence, attemptsMade + 1, createdAt, timeZone);
    const floor = nextFirstSlotTime(config.outreachCadence, timeZone, now);
    callAfter = slot && slot.getTime() > floor.getTime() ? slot : floor;
    if (preferredTime) callAfter = applyPreferredTime(callAfter, preferredTime, timeZone, now);
  }

  const reopened = await query<{ id: number }>(
    `UPDATE iris_pending_calls
     SET call_after = $2, status = 'pending', callback_misses = $3,
         resolution_reason = 'callback not answered — retrying', resolved_at = NULL
     WHERE id = $1 AND status <> 'skipped'
     RETURNING id`,
    [id, callAfter, misses]
  );
  if (reopened.length === 0) return { reopened: false };
  return { reopened: true, callAfter, misses, phase: misses === 1 ? "quick-retry" : "cadence" };
}

/** A call that has no end-of-call report after this long is treated as dead, so one lost webhook can't block the sweep forever. */
const CALL_IN_FLIGHT_MAX_MINUTES = 20;

async function anotherCallInFlight(clientId: string): Promise<boolean> {
  const rows = await query<{ one: number }>(
    `SELECT 1 AS one FROM iris_call_log
     WHERE client_id = $1 AND status = 'initiated' AND created_at > now() - ($2 || ' minutes')::interval
     LIMIT 1`,
    [clientId, String(CALL_IN_FLIGHT_MAX_MINUTES)]
  );
  return rows.length > 0;
}

/** Source tag for old, cold leads Mark has Iris work through by hand (2026-10-07). One call; if nobody picks up, one text instead of a retry. */
export const SWEEP_SOURCE = "sweep";

export interface SweepQueued {
  contactId: string;
  name: string;
  callAfter: Date;
}

/**
 * Lines up a one-shot call for each of these (old, cold) leads, in order.
 * Mark, 2026-10-07: "call them one by one" — never several at once, and the
 * next only after the previous call has ended. The rows all become due
 * together (one second apart, only to keep their order); resolveOne holds
 * every sweep row back while any call is still in flight, so they go out
 * strictly one after another. Weekend/follow-up-stage leads that no human
 * has touched since July. Same shape as Ember's handoff
 * rows (explicit, so the "already touched" gate that would skip every one of
 * these doesn't apply; still skipped if the lead is qualified or has since
 * texted a stop), but source 'sweep' — see webhooks/vapi-webhook.ts's
 * handleUnansweredSweepCall for what happens when nobody picks up.
 * Leads that can't be refreshed, or have no phone or confirmed name, are
 * left out rather than queued.
 */
export async function queueColdLeadSweep(
  clientId: string,
  contactIds: string[],
  startAt: Date
): Promise<SweepQueued[]> {
  const queued: SweepQueued[] = [];
  for (const contactId of contactIds) {
    const lead = await refreshLead(contactId, clientId);
    if (!lead || !lead.phone || !lead.name) continue;
    const callAfter = new Date(startAt.getTime() + queued.length * 1000);
    await query(
      `INSERT INTO iris_pending_calls
         (client_id, contact_id, lead, call_after, status, is_explicit_callback, source, sms_scheduled, resolution_reason)
       VALUES ($1, $2, $3, $4, 'pending', true, $5, false, 'cold-lead sweep')
       ON CONFLICT (client_id, contact_id) DO UPDATE
         SET lead = EXCLUDED.lead, call_after = EXCLUDED.call_after, status = 'pending',
             is_explicit_callback = true, source = $5, sms_scheduled = false, callback_misses = 0,
             resolution_reason = 'cold-lead sweep', resolved_at = NULL`,
      [clientId, contactId, JSON.stringify(lead), callAfter, SWEEP_SOURCE]
    );
    queued.push({ contactId, name: lead.name, callAfter });
  }
  return queued;
}

/**
 * After a sweep call nobody answered: keeps the row open (pending, but never
 * due for another dial — Postgres 'infinity', same trick as Ember's handoff)
 * so a reply to the follow-up text is still answered by Iris's text handling,
 * which only talks to leads whose row is pending.
 */
export async function holdForTextReply(id: number): Promise<void> {
  await query(
    `UPDATE iris_pending_calls
     SET call_after = 'infinity', status = 'pending', resolution_reason = 'no answer — texted instead, waiting for a reply', resolved_at = NULL
     WHERE id = $1 AND status <> 'skipped'`,
    [id]
  );
}

/**
 * Why GHL says this contact must not be phoned, or null. dnd=true is "do not disturb" on every channel; dndSettings.Call
 * is the call channel alone ("active" and "permanent" both block); "do not call" is the tag Iris and the team use.
 */
export function callBlockedReason(contact: any): string | null {
  if (contact?.dnd === true) return "GHL do-not-disturb is on";
  const callStatus = contact?.dndSettings?.Call?.status;
  if (callStatus === "active" || callStatus === "permanent") return "GHL do-not-disturb is on for calls";
  const tags: unknown[] = Array.isArray(contact?.tags) ? contact.tags : [];
  if (tags.some((t) => String(t).toLowerCase() === "do not call")) return 'the lead is tagged "do not call"';
  return null;
}

async function resolveOne(row: PendingCallRow, leaseToken: string): Promise<void> {
  // Sweep rows go out one at a time: leave this one due and untouched while
  // any call is still ringing or in progress, so the next scheduler run (every
  // minute) tries again — and picks them up in their original order.
  if (row.source === SWEEP_SOURCE && (await anotherCallInFlight(row.client_id))) return;

  // Retired from this client (iris.retiredOn): close the row rather than leave it due, so the watchdog does not report a
  // queue that is never going to move. Nothing is dialled, texted or moved in GHL.
  if (isIrisRetired(row.client_id)) {
    await finish(row.id, "skipped", "Iris retired from this account — no further calls");
    return;
  }

  const config = loadIrisConfig(row.client_id);
  const branding = loadClientBranding(row.client_id);
  if (!config || !branding) {
    // Leave the row due. Failing it closed it for good, so one bad edit to the client JSON (or a file that could not
    // be read for a moment) used to fail every lead that came due while it lasted, with nothing left to retry them.
    // Nothing dials meanwhile, and the next run tries again once the file reads cleanly.
    console.error(`[IRS] Not dialling pending call ${row.id}: iris config or client branding for ${row.client_id} did not load. Leaving it due.`);
    return;
  }

  // Holidays (iris.noCallDates): no calls today, whatever the row's source —
  // roll it to the next open day at the first slot. Not an attempt, so
  // attempts_made stays put.
  const openDay = nextOpenCallDay(config.noCallDates, config.timezone || CLIENT_TIMEZONE);
  if (openDay) {
    await query(`UPDATE iris_pending_calls SET call_after = $2, resolution_reason = 'no-call day — moved to next open day' WHERE id = $1`, [row.id, openDay]);
    return;
  }

  // A no-show follow-up stops the moment the lead is no longer an unhandled no-show: an agent moved
  // the card on, or they already have a new appointment. GHL unreadable: leave it due and retry.
  if (row.source === NO_SHOW_SOURCE && config.noShowFollowUp) {
    const check = await noShowStillApplies(row.client_id, row.contact_id, config.noShowFollowUp.stageName, config.timezone || CLIENT_TIMEZONE);
    if (check.applies === "unknown") return;
    if (check.applies === false) {
      await finish(row.id, "skipped", `no-show follow-up stopped: ${check.reason}`);
      return;
    }
  }

  let lead: NormalisedLead;

  if (row.is_explicit_callback) {
    // A lead-requested callback bypasses the firstTouch gate on purpose —
    // see is_explicit_callback's schema comment: the callback note Iris
    // already wrote into isa_notes flips firstTouch false, which would
    // otherwise cause the very callback we promised to be skipped as
    // "already touched". Gate on `qualified` instead, which isa_notes
    // doesn't affect, and refetch fresh rather than trust the snapshot
    // taken when the callback was scheduled (could be days old by now).
    const fresh = await refreshLead(row.contact_id, row.client_id);
    if (!fresh) {
      await finish(row.id, "skipped", "could not verify contact state before honoring callback");
      return;
    }
    // Ember rows skip this on purpose: an old lead reactivated months later
    // often still carries "live transferred"/"appt booked" from its first
    // go-round, and transferring them again is the entire point. (The
    // stage-based firstTouch check isn't on this path at all — explicit
    // callbacks never ran it — so this tag check is the only gate to lift.)
    // A dropped transfer is qualified by definition: that is the whole reason for the call (transfer-resume.ts).
    if (fresh.qualified && row.source !== "ember" && row.source !== NO_SHOW_SOURCE && !isTransferResumeRow(row)) {
      await finish(row.id, "skipped", "already qualified since the callback was requested");
      return;
    }
    // A plain contact fetch never carries pipelineStageId — stage lives on
    // the Opportunity, not the Contact (same gap noted on isFirstTouch's
    // stageId, but intent has no equivalent tag-based fallback) — so a
    // fresh refetch's intent degrades to "unknown" even for a contact
    // that's clearly buyer/seller. Confirmed live, 2026-09-04, against a
    // real contact with no custom fields: refreshLead came back with
    // intent "unknown" despite the "buyer lead" tag. Falling back to the
    // originally-captured intent (never "unknown" by construction — see
    // index.ts's lead.enriched handler) keeps transferNumberForIntent
    // working for the callback dial instead of silently losing the
    // transfer tool.
    lead = { ...fresh, intent: fresh.intent !== "unknown" ? fresh.intent : row.lead.intent };
    if (row.source === NO_SHOW_SOURCE) (lead as any).noShow = (row.lead as any).noShow;
  } else {
    // Fails closed by design (see recheckFirstTouch's own doc comment): both
    // "definitely already touched" and "couldn't verify" stop the sequence.
    // The cost of wrongly stopping is the lead doesn't get another attempt
    // this round; the cost of wrongly calling is a real person phoned twice
    // by a bot, or after they've already been qualified by someone else.
    const stillFirstTouch = await recheckFirstTouch(row.contact_id, row.client_id);
    if (stillFirstTouch !== true) {
      await finish(
        row.id,
        "skipped",
        stillFirstTouch === false ? "already touched since queued" : "could not verify contact state"
      );
      return;
    }
    lead = row.lead;
  }

  if (!lead.phone) {
    await finish(row.id, "failed", "no phone on file");
    return;
  }
  // Mark's spec, 2026-09-12: never place a call without a confirmed lead
  // name — same rule as index.ts's lead.enriched check, re-verified here
  // right before the actual dial (mirroring the phone check right above,
  // in case a fresher snapshot ever changes this by the time a later
  // cadence attempt runs).
  if (!lead.name) {
    await finish(row.id, "failed", "no confirmed name on file");
    return;
  }

  // Mark's call, 2026-09-06: follow GHL's own configured location timezone
  // live, rather than trusting a static config value that can drift out of
  // sync with whatever's actually set there — same "verify against live
  // data" discipline as everything else this codebase reads from GHL.
  // Falls back to config.timezone (then the hardcoded default) if the
  // live fetch fails, same fail-safe pattern used everywhere else. Moved
  // ahead of the placeCall try-block, 2026-09-22, so the text-signal check
  // right below can reuse the same ghlConfig/timezone instead of a second
  // live fetch.
  const ghlConfig = await getGhlConfig(row.client_id).catch(() => null);
  const liveTimezone = ghlConfig ? await getLocationTimezone(ghlConfig.locationId, ghlConfig.apiKey).catch(() => null) : null;
  const timezone = liveTimezone || config.timezone || CLIENT_TIMEZONE;
  const promptConfig = { ...config, timezone };

  // Every check below reads the lead's live state in GHL. Without it Iris cannot tell a lead who asked for no calls,
  // is assigned to an agent, or is on do-not-disturb from one who is fair game, and used to dial anyway. Leave the
  // row due and look again next run.
  if (!ghlConfig) {
    console.error(`[IRS] Not dialling pending call ${row.id}: no GHL connection for ${row.client_id}, so the lead's live state cannot be checked. Leaving it due.`);
    return;
  }

  // Calling hours are checked at the moment of the dial, not only when the time was chosen. A row can come due late (the
  // scheduler was down, a pause ran past 9 PM, a retry landed in the evening), and a call at 10:12 PM went out that way.
  // Not an attempt, so attempts_made stays put.
  if (!isWithinLegalCallingWindow(new Date(), timezone)) {
    await query(
      `UPDATE iris_pending_calls SET call_after = $2, resolution_reason = 'outside calling hours — moved to the next opening' WHERE id = $1`,
      [row.id, clampToLegalCallingWindow(new Date(), timezone)]
    );
    return;
  }

  // Mark's spec, 2026-09-22: a real example — Catherine texting to ask for
  // a 6pm callback — before Iris ever calls a lead, check whether they've
  // already told us (by text) not to call, or to call at a specific time
  // instead. Rides this SAME pre-dial recheck (already runs before every
  // attempt) rather than a new GHL webhook — see text-signals.ts's own doc
  // comment for why. Best-effort: any failure here (no GHL config, the
  // fetch itself failing) just falls through to the normal dial, same
  // fail-toward-"proceed as before" philosophy as the rest of this file.
  // A teammate talking to this lead means Iris leaves them alone, calls included (Mark, 2026-10-21, after
  // Iris called and moved Sabrina Marie the day after Jacob phoned and texted her). Goes ahead only when a
  // teammate asked for THIS call in Slack: they have been shown who else is in touch.
  // A cold-lead sweep Mark lined up by hand still skips the teammate text/call check (his call, 2026-10-10), but NOT
  // the assignment check: a lead assigned to an agent is that agent's, however the call was queued. The sweep
  // used to bypass everything here, so an old lead since assigned to an agent would still have been rung.
  const humanAsked = row.human_requested === true;
  if (!humanAsked) {
    const fullCheck = config.humanTextBlocksCalls === true && row.source !== SWEEP_SOURCE;
    const humanTouch: Awaited<ReturnType<typeof checkHumanTouch>> = fullCheck
      ? await checkHumanTouch(row.contact_id, ghlConfig.locationId, ghlConfig.apiKey, config.humanHandsOffDays ?? DEFAULT_HUMAN_HANDS_OFF_DAYS)
      : await assignedAgentOf(row.contact_id, ghlConfig.locationId, ghlConfig.apiKey)
          .then((who) => (who ? ({ status: "human", at: new Date().toISOString(), userId: who, kind: "assigned" } as const) : ({ status: "none" } as const)))
          .catch(() => ({ status: "unknown" } as const));
    if (humanTouch.status === "human") {
      await finish(row.id, "skipped", humanTouch.kind === "assigned" ? "this lead is assigned to an agent — Iris stays out" : `a teammate is talking to this lead (${humanTouch.kind} ${humanTouch.at}) — Iris stays out`);
      await sendMessage("iris", {
        channel: CALL_LOG_CHANNEL,
        text: `🤝 Not calling *${row.lead?.name ?? row.contact_id}*: ${humanTouch.kind === "assigned" ? "they are assigned to an agent" : `a teammate ${humanTouch.kind === "call" ? "called" : "texted"} them recently`}, so Iris is leaving the lead alone (no call, no stage move).`,
      }).catch(() => {});
      return;
    }
    if (humanTouch.status === "unknown") return; // can't verify — leave it due and try again next run
  }

  if (ghlConfig) {
    // A lead who asked for no calls ("Please no Calls", Kelly Joseph, 2026-11-06) is never dialled, whichever
    // path queued this row — the sweeps, the follow-up cohort and the retry cadence all land here, and the
    // new row they create knows nothing about the old text. The tag is the lasting record of it.
    const contactNow: any = await getContact(row.contact_id, ghlConfig.locationId, ghlConfig.apiKey).catch(() => null);
    if (!contactNow) return; // cannot read the contact, so cannot tell if they said no: leave it due, never dial blind
    const contactBody = contactNow.contact ?? contactNow;
    const tagsNow: string[] = contactBody?.tags ?? [];
    if ((row.lead as any)?.noCalls === true || tagsNow.some((t) => String(t).toLowerCase() === NO_CALLS_TAG)) {
      await markLeadNoCalls(row.client_id, row.contact_id, ghlConfig, "lead asked for no calls — not dialling");
      return;
    }
    // GHL's own do-not-disturb (all channels, or the Call channel) and the "do not call" tag a teammate or Iris puts
    // on a lead. Every dial path ends here (cadence, sweeps, the follow-up cohort, a call resumed after a drop), so this
    // is the last place any of them can be stopped, and the row's own snapshot may be weeks old.
    const blockedWhy = callBlockedReason(contactBody);
    if (blockedWhy) {
      await finish(row.id, "skipped", `${blockedWhy} — not dialling`);
      await sendMessage("iris", {
        channel: CALL_LOG_CHANNEL,
        text: `🚫 Not calling *${row.lead?.name ?? row.contact_id}*: ${blockedWhy}.`,
      }).catch(() => {});
      return;
    }

    // Only a RECENT text can say "don't call" or "call at 6". Angela Marie,
    // 2026-10-13: a July reply about pausing a new-build search was read as an
    // opt-out, closing her queue and tagging her "do not call" the day she
    // submitted a fresh form. (A real STOP is already caught by GHL's own
    // do-not-contact flag.)
    const latestInbound = await lastInboundText(row.contact_id, ghlConfig.locationId, ghlConfig.apiKey);
    const inboundAgeDays = latestInbound?.dateAdded ? (Date.now() - new Date(latestInbound.dateAdded).getTime()) / 86_400_000 : 0;
    const inbound = latestInbound && inboundAgeDays <= STALE_INBOUND_TEXT_DAYS ? latestInbound : null;
    // "Call me at noon" means the next noon AFTER THEY TEXTED, so read it as of
    // the text's own time. Read as of now, at noon it meant tomorrow's noon, and
    // every attempt pushed the call a day further out (Jesse Noseworthy,
    // 2026-10-14: asked for noon, was never called, and was moved to Thursday).
    const textTime = inbound?.dateAdded ? new Date(inbound.dateAdded) : new Date();
    const signal = await classifyInboundText(inbound?.text ?? "", Number.isNaN(textTime.getTime()) ? new Date() : textTime, timezone, inbound?.precedingOutbound ?? null);

    // Might be a stop, might not (temporary, about one thing, a mood): don't close or tag anyone on a maybe. Hold the
    // dial, and say so, so a person or Iris's next text exchange can check with the lead.
    if (signal.type === "unsure_stop") {
      await query(
        `UPDATE iris_pending_calls SET call_after = 'infinity', status = 'pending', resolution_reason = 'lead may have asked to stop — held, not closed', resolved_at = NULL WHERE id = $1`,
        [row.id]
      );
      await sendMessage("iris", {
        channel: CALL_LOG_CHANNEL,
        text: `❓ *${row.lead?.name ?? row.contact_id}* texted something that might mean "stop": "${String(inbound?.text ?? "").slice(0, 200)}". I did not call, close or tag them. A teammate should read it and decide.`,
      }).catch(() => {});
      return;
    }

    // "Not right now" (Mark, 2026-11-25): not a stop. Close Iris's row, move the card to Not Ready, Ember follows up.
    if (signal.type === "not_now") {
      const summary = await recordNotNow(row.client_id, row.contact_id, ghlConfig, signal.quote);
      await sendMessage("iris", {
        channel: CALL_LOG_CHANNEL,
        text: `💤 *${row.lead?.name ?? row.contact_id}* texted "${signal.quote.slice(0, 160)}". Not a stop: ${summary}. I did not call; Ember follows up when they are due.`,
      }).catch(() => {});
      return;
    }

    if (signal.type === "opt_out") {
      await finish(row.id, "skipped", "lead opted out via text — cadence stopped");
      const stageSummary = await recordOptOut(row.client_id, row.contact_id, ghlConfig, signal.quote);
      await sendMessage("iris", {
        channel: CALL_LOG_CHANNEL,
        text: `🚫 *${row.lead?.name ?? row.contact_id}* opted out by text — closed, tagged "do not call", ${stageSummary}. Their words: "${signal.quote}". If that was a misread, reopen them.`,
      }).catch(() => {});
      return;
    }

    // The same "Please no Calls" text, caught here when Iris's text handler never saw it. Holds the row so
    // nothing dials; she answers the lead's next text, or the team follows up from the Slack post.
    if (signal.type === "no_calls") {
      await markLeadNoCalls(row.client_id, row.contact_id, ghlConfig);
      await sendMessage("iris", {
        channel: CALL_LOG_CHANNEL,
        text: `📵 *${row.lead?.name ?? row.contact_id}* texted that they don't want calls. I did not call and did not treat it as an opt-out. They still need a text from Iris or a teammate.`,
      }).catch(() => {});
      return;
    }

    // Only when that time is still ahead. Once it has arrived, it is time to call —
    // not to reschedule yet again.
    if (signal.type === "schedule_for" && signal.when.getTime() > Date.now() + 2 * 60_000) {
      await query(
        `UPDATE iris_pending_calls
         SET call_after = $2, status = 'pending', is_explicit_callback = true, callback_misses = 0,
             resolution_reason = 'lead requested this time via text', resolved_at = NULL
         WHERE id = $1`,
        [row.id, signal.when]
      );
      return;
    }

    // Mark's spec, 2026-10-01, from a real example (Saife Sarwar replying
    // "Ys" to the intake automation's "you'll receive a quick call from
    // our AI assistant, IRIS..." text): a clear, unambiguous yes to a text
    // that was ITSELF offering a call is explicit permission to call soon
    // — not a reason to defer to texting the way the pause-while-texting
    // gate below otherwise would for any recent inbound text. Guarded on
    // !row.sms_scheduled so this only ever fires ONCE per row: without it,
    // the NEXT recheck (5 minutes later) would reclassify the SAME "Ys"
    // text, see call_consent again, and push call_after another 5 minutes
    // out forever, never actually calling. Setting sms_scheduled = true
    // here also makes the pause gate below skip itself on that next
    // recheck (its own existing guard), so the call actually goes through.
    if (signal.type === "call_consent" && !row.sms_scheduled) {
      const callTime = clampToLegalCallingWindow(new Date(Date.now() + CALL_CONSENT_DELAY_MINUTES * 60_000), timezone);
      await query(
        `UPDATE iris_pending_calls
         SET call_after = $2, status = 'pending', is_explicit_callback = true, sms_scheduled = true,
             resolution_reason = 'lead confirmed by text they are okay with a call', resolved_at = NULL
         WHERE id = $1`,
        [row.id, callTime]
      );
      return;
    }

    // Pause-while-texting gate — only reached once opt_out/schedule_for
    // above are ruled out. hasActiveSmsConversation confirms this is a real
    // ongoing qualification exchange (agents/iris/sms.ts), not just any
    // single inbound text lastInboundText happened to find — the
    // opt_out/schedule_for cases above never create that history, so they
    // can't accidentally trip this.
    // sms_scheduled calls skip this: the recent text IS the lead saying
    // "yes, call me now" — pausing would stall the exact call they asked for.
    // So do explicit callbacks (a time the lead asked for, or one Mark/Jacob set):
    // the lead texting AFTER asking for a call doesn't cancel it. Jesse Noseworthy,
    // 2026-10-14: asked for a call tomorrow morning ("available till around 1ish"),
    // then kept texting Iris — the pause would have held his 9 AM call until
    // 24 hours after his last text, past his window.
    // A no-show follow-up is the exception: its calls are explicit only because Iris lined them up, and
    // the lead texting back is exactly the conversation to wait out. "Texting" there means a reply that
    // arrived after Iris's own first text, not an old thread.
    const noShowTextedAt = row.source === NO_SHOW_SOURCE ? Date.parse((row.lead as any)?.noShow?.textedAt ?? "") : NaN;
    const noShowReplied = !Number.isNaN(noShowTextedAt) && inbound?.dateAdded ? new Date(inbound.dateAdded).getTime() > noShowTextedAt : false;
    if (inbound?.dateAdded && !row.sms_scheduled && (!row.is_explicit_callback || noShowReplied)) {
      const hoursSinceLastText = (Date.now() - new Date(inbound.dateAdded).getTime()) / (60 * 60 * 1000);
      if (hoursSinceLastText <= SMS_ACTIVE_COLD_OFF_HOURS && (noShowReplied || (await hasActiveSmsConversation(row.client_id, row.contact_id)))) {
        await query(
          `UPDATE iris_pending_calls
           SET call_after = $2, status = 'pending', resolution_reason = 'texting with lead — call paused', resolved_at = NULL
           WHERE id = $1`,
          [row.id, new Date(Date.now() + SMS_PAUSE_RECHECK_MINUTES * 60 * 1000)]
        );
        return;
      }
    }
  }

  // The first call to a brand-new lead waits until the intake automation's "you'll receive a call from our AI assistant,
  // IRIS" text is in the thread (Mark, 2026-11-27, Ellen Adams: the automation ran 12 minutes late and she was called with
  // nothing in her thread). Only the very first intake call: not a callback, a teammate's request, an Ember hand-over, a
  // no-show follow-up, a sweep or a transfer retry. Fails open: if the thread cannot be read, dial as before.
  const firstCall = config.firstCall;
  if (firstCall && ghlConfig && row.source === null && row.attempts_made === 0 && !row.is_explicit_callback && !row.sms_scheduled && !row.human_requested && !isTransferResumeRow(row)) {
    let introSent = true;
    try {
      introSent = introTextSent(await recentTexts(row.contact_id, ghlConfig.locationId, ghlConfig.apiKey, 30), firstCall.introTextPattern);
    } catch (error) {
      console.error(`[IRS] Could not read ${row.contact_id}'s texts to look for the intro text — dialling as before:`, error instanceof Error ? error.message : error);
    }
    const startedRaw = Date.parse(String((row.lead as any)?.introWaitStartedAt ?? ""));
    const decision = decideIntroWait({ introSent, waitStartedAt: Number.isNaN(startedRaw) ? null : new Date(startedRaw), now: new Date(), config: firstCall });
    if (decision.action === "wait") {
      await query(
        `UPDATE iris_pending_calls
         SET call_after = $2, lead = lead || jsonb_build_object('introWaitStartedAt', $3::text),
             resolution_reason = 'waiting for the intro text before the first call'
         WHERE id = $1`,
        [row.id, decision.recheckAt, decision.startedAt.toISOString()]
      );
      return;
    }
    if (decision.action === "dial_anyway") {
      await sendMessage("iris", {
        channel: CALL_LOG_CHANNEL,
        text: `⏱️ ${lead.name || "A new lead"} had no "AI assistant, IRIS" text after ${decision.waitedMinutes} minutes, so Iris is calling anyway. The GHL intake automation may be stuck or slow.`,
      }).catch((error) => console.error("[IRS] Failed to post the missing-intro-text note:", error instanceof Error ? error.message : error));
    }
  }

  const attemptNumber = row.attempts_made + 1;
  const isNoShow = row.source === NO_SHOW_SOURCE && Boolean((lead as any).noShow);
  // A no-show call rebooks; it never live-transfers.
  const transferNumber = isNoShow ? undefined : transferNumberForIntent(config, lead.intent) ?? undefined;
  const calendarId = callbackCalendarForIntent(config, lead.intent) ?? undefined;

  // The retry for a transfer that dropped (Mark, 2026-11-11). Only worth placing while the drop is fresh, and only
  // when there is an agent line to connect them to; otherwise the team is told and the lead is left to them.
  const resume: TransferResumeState | null = isTransferResumeRow(row) ? (row.lead as any).transferResume : null;
  if (resume && (transferResumeExpired(resume.at) || !transferNumber)) {
    const why = !transferNumber ? "there is no agent line to connect them to" : "it was too long ago to pick up where we left off";
    await finish(row.id, "skipped", `transfer resume not placed: ${why}`);
    await sendMessage("iris", {
      channel: CALL_LOG_CHANNEL,
      text: `⚠️ *${lead.name}* agreed to be connected to an agent but the call dropped, and I did not call back because ${why}. They need a person to call.`,
    }).catch(() => {});
    return;
  }

  // The atomic last step: take the row for this dial in one statement, and only if this run still holds it. A second
  // process (a deploy overlapping the old one, a slow run still going when the lease ran out) cannot also have it, so
  // the lead is rung once. The row reads 'placed' from here on, so a crash between the Vapi request and markPlaced
  // leaves a lead uncalled rather than called twice (a person phoned twice is the worse mistake).
  const taken = await query<{ id: number }>(
    `UPDATE iris_pending_calls
     SET status = 'placed', resolution_reason = 'dialing', resolved_at = now(), dial_lease_until = NULL, dial_lease_token = NULL
     WHERE id = $1 AND dial_lease_token = $2 AND status = 'pending'
     RETURNING id`,
    [row.id, leaseToken]
  );
  if (taken.length === 0) return;

  try {
    const result = await placeCall({
      clientId: row.client_id,
      brandName: branding.brandName,
      city: branding.city,
      phone: lead.phone,
      firstName: extractFirstName(lead.name),
      intent: lead.intent,
      leadSource: lead.leadSource,
      budget: lead.budget,
      timeline: lead.timeline,
      propertyInterest: lead.propertyInterest,
      bedrooms: lead.bedrooms,
      financing: lead.financing,
      workingWithRealtor: lead.workingWithRealtor,
      systemPrompt: buildLeadQualificationPrompt(
        promptConfig,
        lead,
        branding.brandName,
        branding.city,
        Boolean(process.env.VAPI_SERVER_URL),
        Boolean(transferNumber),
        Boolean(calendarId),
        row.source === "ember" || row.sms_scheduled ? "text" : "form",
        isNoShow ? (lead as any).noShow : undefined,
        resume ? { when: whenPhrase(resume.at), collected: resume.collected } : undefined
      ),
      transferNumber,
      calendarId,
      contactId: row.contact_id,
      triggeredBy: "automatic",
    });

    // Whether there's a next attempt is decided later, once the call
    // actually ends — see markPlaced's own doc comment. is_explicit_callback
    // rows never get reopened regardless (reopenForNextAttempt isn't called
    // for them), same one-shot behavior as before.
    await markPlaced(row.id, attemptNumber, result.id);
  } catch (error) {
    const reason = error instanceof CallingDisabledError ? error.message : error instanceof Error ? error.message : String(error);
    await finish(row.id, "failed", reason);
  }
}

/**
 * Called by webhooks/vapi-tools.ts's schedule_callback tool handler, mid
 * live call, when a lead agrees to a specific callback time. Upserts the
 * SAME iris_pending_calls row this contact already has — UNIQUE(client_id,
 * contact_id) means every contact ever queued has exactly one, and it's
 * never deleted, only updated in place — so runDialPendingCalls picks this
 * up at the requested time via the normal cron, same as any other row.
 *
 * Returns false without writing anything when the lead can't be refreshed
 * right now — the caller (webhooks/vapi-tools.ts) must not tell the lead a
 * callback is scheduled when it isn't.
 */
export async function scheduleExplicitCallback(clientId: string, contactId: string, callbackTime: Date, requestedByTeammate = false): Promise<boolean> {
  const lead = await refreshLead(contactId, clientId);
  if (!lead) return false;

  // A clock time the lead named is remembered so missed-callback retries keep to it (see isStatedCallbackTime).
  const preferredTime =
    !requestedByTeammate && isStatedCallbackTime(callbackTime)
      ? timeOfDayLocal(callbackTime, loadIrisConfig(clientId)?.timezone || CLIENT_TIMEZONE)
      : null;

  await query(
    `INSERT INTO iris_pending_calls (client_id, contact_id, lead, call_after, status, is_explicit_callback, human_requested, callback_time_of_day)
     VALUES ($1, $2, $3, $4, 'pending', true, $5, $6)
     ON CONFLICT (client_id, contact_id) DO UPDATE
     SET lead = EXCLUDED.lead, call_after = EXCLUDED.call_after, status = 'pending',
         is_explicit_callback = true, callback_misses = 0, resolution_reason = 'lead requested callback', resolved_at = NULL,
         human_requested = $5, callback_time_of_day = $6`,
    [clientId, contactId, JSON.stringify(lead), callbackTime, requestedByTeammate, preferredTime]
  );
  return true;
}

/** A claimed row stays ours this long. Long enough for a slow run (GHL retries on 429), short enough that a crashed process does not strand a lead. */
const DIAL_LEASE_MINUTES = 10;

/**
 * Takes the due rows for this run and marks them as ours in one statement. FOR UPDATE SKIP LOCKED means two runs in
 * flight (two processes during a deploy, or a run that outlasts its minute) never pick the same row, which is how a lead
 * gets two calls at once. Oldest first, as before: sweeps depend on that order.
 */
async function claimDueRows(leaseToken: string): Promise<PendingCallRow[]> {
  const rows = await query<PendingCallRow & { call_after: Date }>(
    `UPDATE iris_pending_calls
     SET dial_lease_until = now() + ($2 || ' minutes')::interval, dial_lease_token = $1
     WHERE id IN (
       SELECT id FROM iris_pending_calls
       WHERE status = 'pending' AND call_after <= now() AND (dial_lease_until IS NULL OR dial_lease_until < now())
       ORDER BY call_after ASC, id ASC
       LIMIT 25
       FOR UPDATE SKIP LOCKED
     )
     RETURNING id, client_id, contact_id, lead, attempts_made, created_at, is_explicit_callback, source, sms_scheduled, human_requested, call_after`,
    [leaseToken, String(DIAL_LEASE_MINUTES)]
  );
  // RETURNING has no order of its own.
  return [...rows].sort((a, b) => new Date(a.call_after).getTime() - new Date(b.call_after).getTime() || a.id - b.id);
}

/** Entry point called by the scheduler. Each row's failure is isolated — one bad row must not block the rest. */
export async function runDialPendingCalls(): Promise<void> {
  const leaseToken = randomUUID();
  const due = await claimDueRows(leaseToken);

  if (due.length === 0) return;
  console.log(`[IRS] Resolving ${due.length} due pending call(s).`);

  for (const row of due) {
    try {
      await resolveOne(row, leaseToken);
    } catch (error) {
      console.error(`[IRS] Unexpected error resolving pending call ${row.id}:`, error instanceof Error ? error.message : error);
    } finally {
      // Hand the row back: a row left due (a check that could not be read) must be retried next run, not in ten minutes.
      await query(`UPDATE iris_pending_calls SET dial_lease_until = NULL, dial_lease_token = NULL WHERE id = $1 AND dial_lease_token = $2`, [row.id, leaseToken]).catch(() => {});
    }
  }
}
