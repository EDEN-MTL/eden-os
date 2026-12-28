/**
 * Where a client's booked-appointment and live-transfer posts go. Both go out as the Iris bot, with her on or off.
 *
 * With Iris on, the channel is her `iris.liveTransferSlack`. A client without her can still have both posts
 * (Mark, 2026-12-24, Cory Brown: booked appointments and live transfers notify #live-transfers-and-booked-appointments) from a `teamPosts` block. The bot is Iris's because she is already in that channel.
 * Reading it switches nothing on: no calls, no texts, no scoring.
 */
import { readFileSync } from "fs";
import { join } from "path";
import { loadIrisConfig } from "../agents/iris";

export interface TeamPostTarget {
  channel: string;
  clientLabel: string;
  /** GHL field holding the ISA notes; without one the post goes out with no notes. */
  notesFieldKey?: string;
  timezone: string;
  vapiCallUrlTemplate?: string;
}

function loadTeamPosts(clientId: string): TeamPostTarget | null {
  try {
    const raw = JSON.parse(readFileSync(join(process.cwd(), "config", "clients", `${clientId}.json`), "utf-8"));
    const t = raw?.teamPosts;
    if (!t || typeof t.channel !== "string" || !t.channel.trim() || typeof t.timezone !== "string" || !t.timezone.trim()) return null;
    return {
      channel: t.channel.trim(),
      clientLabel: typeof t.clientLabel === "string" && t.clientLabel.trim() ? t.clientLabel.trim() : raw.clientName,
      notesFieldKey: typeof t.notesFieldKey === "string" ? t.notesFieldKey : undefined,
      timezone: t.timezone.trim(),
    };
  } catch {
    return null;
  }
}

export function loadTeamPostTarget(clientId: string): TeamPostTarget | null {
  const iris = loadIrisConfig(clientId);
  if (iris?.liveTransferSlack) {
    return {
      channel: iris.liveTransferSlack.channel,
      clientLabel: iris.liveTransferSlack.clientLabel,
      notesFieldKey: iris.callbackNotesFieldKey,
      timezone: iris.timezone || "America/St_Johns",
      vapiCallUrlTemplate: iris.vapiCallUrlTemplate,
    };
  }
  return loadTeamPosts(clientId);
}
