/**
 * "New Buyer Lead" posts to Slack (Mark, 2026-12-23, for Cory Brown: "scout should be sending the new lead in the newlead
 * channel just like what we had for 3%").
 *
 * 3 Percent's posts came from an outside Slack app, not from EDEN OS, so there was nothing here to copy a config from; the
 * layout below is that post's. It reads only `newLeadAlert` in the client file, so a client can have the post without a
 * `scout` or `iris` block: nothing is scored, queued, called, texted or moved.
 *
 * Posts before Scout's returning-lead check on purpose: every form that arrives is announced, as 3 Percent's were, and a
 * GHL permission or outage that stops the history check must not also silence the announcement.
 */
import { readFileSync } from "fs";
import { join } from "path";
import { getContact, getCustomFieldDefs, getGhlConfig } from "../../shared/ghl";
import { sendMessage } from "../../shared/slack";
import { buildKeyToId, readField } from "./intake";

export interface NewLeadAlertConfig {
  /** Slack channel id (not name: private channels need the id). */
  channel: string;
  /** The bold first line, e.g. "New Buyer Lead for Cory Brown". */
  title: string;
  /** Label → GHL field key, posted in this order under the name and number. */
  fields: Record<string, string>;
}

/** One announcement per contact in this window: GHL can fire the same workflow step twice. */
const REPEAT_WINDOW_MS = 10 * 60_000;
const announced = new Map<string, number>();

export function loadNewLeadAlert(clientId: string): NewLeadAlertConfig | null {
  try {
    const raw = JSON.parse(readFileSync(join(process.cwd(), "config", "clients", `${clientId}.json`), "utf-8"));
    const a = raw?.newLeadAlert;
    if (!a || typeof a.channel !== "string" || !a.channel.trim() || typeof a.title !== "string" || !a.title.trim()) return null;
    return { channel: a.channel.trim(), title: a.title.trim(), fields: a.fields && typeof a.fields === "object" ? a.fields : {} };
  } catch {
    return null;
  }
}

/** Slack reads <, > and & as markup; a lead types their own name into the form. */
const plain = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function phoneLink(phone: string): string {
  const m = phone.match(/^\+?1?(\d{3})(\d{3})(\d{4})$/);
  if (!m) return plain(phone);
  const shown = `(${m[1]})${m[2]}-${m[3]}`;
  return `<tel:${shown}|(${m[1]}) ${m[2]}-${m[3]}>`;
}

export function formatNewLeadAlert(title: string, name: string, phone: string | null, fields: Array<[string, string | null]>): string {
  const lines = [`*${plain(title)}*`, `*Lead Name:* ${plain(name)}`, `*Number:* ${phone ? phoneLink(phone) : "—"}`];
  for (const [label, value] of fields) {
    const shown = value?.trim() ?? "";
    lines.push(`*${plain(label)}:* ${shown ? plain(/^(yes|no)$/i.test(shown) ? shown.toUpperCase() : shown) : "—"}`);
  }
  return lines.join("\n");
}

/** Announces one new lead. Never throws: a Slack or GHL problem must not stop intake. Returns true when a post went out. */
export async function postNewLeadAlert(clientId: string, contactId: string, now: number = Date.now()): Promise<boolean> {
  const config = loadNewLeadAlert(clientId);
  if (!config) return false;

  const key = `${clientId}:${contactId}`;
  const last = announced.get(key);
  if (last !== undefined && now - last < REPEAT_WINDOW_MS) return false;
  announced.set(key, now);

  try {
    let text: string;
    try {
      const ghl = await getGhlConfig(clientId);
      if (!ghl) throw new Error("no GHL credentials");
      const [resp, defs] = await Promise.all([getContact(contactId, ghl.locationId, ghl.apiKey), getCustomFieldDefs(ghl.locationId, ghl.apiKey)]);
      const contact = resp?.contact ?? resp;
      const ids = buildKeyToId(defs);
      const name = [contact?.firstName, contact?.lastName].filter(Boolean).join(" ").trim() || contact?.name || "Name not given";
      const fields = Object.entries(config.fields).map(([label, fieldKey]): [string, string | null] => [label, readField(contact?.customFields, fieldKey, ids) ?? null]);
      text = formatNewLeadAlert(config.title, name, contact?.phone ?? null, fields);
    } catch (error) {
      // A lead must still be announced when GHL cannot be read, or nobody knows to look.
      console.error(`[SCT] New-lead alert: could not read ${contactId} from GHL:`, error instanceof Error ? error.message : error);
      text = `*${plain(config.title)}*\nI couldn't read the details from GHL. Contact id: ${plain(contactId)}`;
    }
    await sendMessage("scout", { channel: config.channel, text });
    return true;
  } catch (error) {
    announced.delete(key); // nothing was posted, so a repeat webhook may still get it out
    console.error(`[SCT] New-lead alert for ${contactId} failed to post:`, error instanceof Error ? error.message : error);
    return false;
  }
}
