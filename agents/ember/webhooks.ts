/**
 * Ember's side of the GHL webhooks in webhooks/ghl-webhook.ts — the fast
 * path for reactivation. Each one only acts on a contact/opportunity Ember
 * is already tracking, and only for a client with ember.enabled on.
 *
 * These fire only if a human built the matching workflow in the GHL UI
 * (gotcha 4 in CLAUDE.md). The hourly scan catches stage moves and tags
 * either way; the one thing ONLY a webhook can catch is a reply, since the
 * scan never reads conversations.
 *
 * UNVERIFIED against live payloads — the tag and stage events have never
 * been received by this repo, and the fields read here are the ones the
 * existing handlers already log. The routes log raw bodies on every hit.
 */
import { loadEmberConfig, loadEmberOutcomeStages } from "./config";
import { markExited, markReactivated, REACTIVATABLE, slackAlert } from "./alerts";
import { resolveStageNames } from "./deps";
import { handleReply } from "./outreach";
import { detectChange } from "./scan";
import { getLeadByOpportunityId, listOpenLeadsByContactId, updateLead } from "./store";
import { buildReplyContext } from "./reply-deps";
import { checkHealth } from "./health";
import { assignedAgentName } from "./assigned";
import { NurtureLead } from "./types";
import { readFileSync } from "fs";
import { join } from "path";
import { isClientRetired } from "../../shared/retirement";

function clientName(clientId: string): string {
  try {
    return JSON.parse(readFileSync(join(process.cwd(), "config", "clients", `${clientId}.json`), "utf-8"))?.clientName || clientId;
  } catch {
    return clientId;
  }
}

function enabledConfig(lead: NurtureLead) {
  if (isClientRetired(lead.clientId)) return null; // retiredOn: no reply, reactivation or stage handling for a retired client
  const config = loadEmberConfig(lead.clientId);
  return config?.enabled ? config : null;
}

/**
 * Records that a contact's latest inbound text has been routed, so the
 * reply poll doesn't answer it a second time. Called on every path that
 * handles a reply — including Iris answering a handed-off lead via the
 * webhook, which never reaches emberHandleInboundMessage.
 */
export async function emberMarkInboundSeen(contactId: string, at: Date = new Date()): Promise<void> {
  for (const lead of await listOpenLeadsByContactId(contactId)) {
    await updateLead(lead.id, { lastInboundSeenAt: at.toISOString() });
  }
}

/** An inbound SMS/email from a contact. Returns true if Ember handled it. */
export async function emberHandleInboundMessage(contactId: string, text: string, receivedAt: Date = new Date()): Promise<boolean> {
  const leads = await listOpenLeadsByContactId(contactId);
  let handled = false;
  for (const lead of leads) {
    const config = enabledConfig(lead);
    if (!config) continue;
    await updateLead(lead.id, { lastInboundSeenAt: new Date().toISOString() });
    // While Ember has stopped itself (health.ts), nothing automated goes
    // out — but a lead who replied must not be left on read. A person gets
    // the message instead. (A short "cooling" pause still answers: those
    // are send-side hiccups, and a reply is what we've been waiting for.)
    const alert = slackAlert(config.alertChannel);
    const gate = await checkHealth(lead.clientId, alert, receivedAt);
    if (!gate.ok && gate.state === "stopped") {
      await updateLead(lead.id, { status: "replied", statusReason: `replied while Ember was stopped — needs a person`, repliedAt: receivedAt.toISOString(), nextTouchAt: null });
      await alert(`📩 *${lead.contactName ?? lead.phone ?? lead.ghlContactId}* replied while Ember is stopped: "${text.slice(0, 200)}" — please answer them in GHL.`).catch(() => {});
      handled = true;
      continue;
    }
    // Jacob, 2026-11-19 (Sabrina Marie): a lead assigned to an agent is that agent's. Ember does not answer them; the
    // team is told they wrote, so the message is not lost.
    const agent = await assignedAgentName(lead);
    if (agent) {
      await updateLead(lead.id, { status: "exited", statusReason: `assigned to ${agent} — Ember stays out`, repliedAt: receivedAt.toISOString(), nextTouchAt: null });
      await alert(`📩 *${lead.contactName ?? lead.phone ?? lead.ghlContactId}* replied "${text.slice(0, 200)}", but they are assigned to ${agent}, so Ember is staying out. It is for ${agent} to answer.`).catch(() => {});
      handled = true;
      continue;
    }
    const replyCtx = await buildReplyContext(lead, config, { receivedAt, clientName: clientName(lead.clientId) });
    const sentiment = await handleReply(lead, text, replyCtx);
    console.log(`[EMB] reply from ${lead.contactName ?? lead.ghlContactId}: ${sentiment}`);
    handled = true;
  }
  return handled;
}

/** A contact's tags changed. Reactivates on a configured renewed-interest tag. */
export async function emberHandleTagUpdate(contactId: string, tags: string[]): Promise<void> {
  const leads = await listOpenLeadsByContactId(contactId);
  for (const lead of leads) {
    if (!REACTIVATABLE.includes(lead.status)) continue;
    const config = enabledConfig(lead);
    if (!config) continue;
    const tag = tags.find((t) => config.renewedInterestTags.some((r) => r.trim().toLowerCase() === t.trim().toLowerCase()));
    if (!tag) continue;
    await markReactivated(lead, `tagged "${tag}"`, {
      clientName: clientName(lead.clientId),
      alert: slackAlert(config.alertChannel),
    });
  }
}

/** An opportunity changed stage. */
export async function emberHandleStageUpdate(opportunityId: string, stageId: string, status?: string): Promise<void> {
  const lead = await getLeadByOpportunityId(opportunityId);
  if (!lead || !REACTIVATABLE.includes(lead.status)) return;
  const config = enabledConfig(lead);
  if (!config) return;

  const stageNames = await resolveStageNames(lead.clientId, config.pipelineId);
  const change = detectChange(
    lead,
    {
      id: opportunityId,
      status: status ?? "open",
      pipelineId: config.pipelineId,
      pipelineStageId: stageId,
      contactId: lead.ghlContactId,
      // Deliberately null: GHL can fire this event for the SAME stage (a
      // re-save, a duplicate delivery), and a "now" timestamp would read as
      // "moved out and back" and alert on nothing. Only a real stage
      // difference counts here; the scan still catches out-and-back moves
      // from GHL's own lastStageChangeAt.
      lastStageChangeAt: null,
      createdAt: null,
      updatedAt: null,
      contact: null,
    },
    { config, outcomeStages: loadEmberOutcomeStages(lead.clientId), stageNames }
  );
  if (change.kind === "exited") await markExited(lead, change.reason);
  else if (change.kind === "reactivated") {
    await markReactivated(lead, change.reason, {
      clientName: clientName(lead.clientId),
      alert: slackAlert(config.alertChannel),
    });
  }
}
