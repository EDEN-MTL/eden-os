import { readdirSync, readFileSync } from "fs";
import { join } from "path";
import { isClientRetired } from "./retirement";

/**
 * Who the clients are, read from config/clients, for anything that talks about them.
 *
 * Every chat agent used to be told in code that the active client was 3 Percent East Coast, and Iris's Slack tools fell
 * back to it when no client was named. That stayed true after 3 Percent was retired (2026-12-01) and Cory Brown started
 * (2026-12-23), so one client's details could be answered, or acted on, as another's. Retired clients stay listed: their
 * records are kept for reference.
 */

export interface ClientSummary {
  id: string;
  name: string;
  industry: string | null;
  place: string | null;
  currency: string | null;
  retired: boolean;
  /** A sandbox account (`testAccount: true`): never picked on someone's behalf. */
  testAccount: boolean;
  /** Which of the per-client agent blocks the file has. */
  agents: string[];
  /** `agentNotes.<agent id>` / `agentNotes.all`: facts about THIS client that an agent should know. */
  notes: Record<string, string>;
}

const AGENT_BLOCKS = ["scout", "iris", "ember", "forge", "lens", "quarry"];

export function listClients(): ClientSummary[] {
  const dir = join(process.cwd(), "config", "clients");
  let files: string[];
  try {
    files = readdirSync(dir).filter((f) => f.endsWith(".json"));
  } catch {
    return [];
  }
  return files.sort().flatMap((file) => {
    try {
      const raw = JSON.parse(readFileSync(join(dir, file), "utf-8"));
      const id = file.replace(/\.json$/, "");
      return [{
        id,
        name: raw.clientName || id,
        industry: raw.industry ?? null,
        place: [raw.market?.city, raw.market?.region].filter(Boolean).join(", ") || null,
        currency: raw.market?.currency ?? null,
        retired: isClientRetired(id),
        testAccount: raw.testAccount === true,
        agents: AGENT_BLOCKS.filter((block) => raw[block]),
        notes: raw.agentNotes ?? {},
      }];
    } catch {
      return []; // one unreadable file must not take the others' details out of every prompt
    }
  });
}

/**
 * The client to assume when nobody named one: only when exactly one real, current client has that agent switched on.
 * Otherwise null, and the caller asks. Never a fixed id.
 */
export function onlyLiveClient(agent: string): string | null {
  const live = listClients().filter((c) => !c.retired && !c.testAccount && c.agents.includes(agent));
  return live.length === 1 ? live[0].id : null;
}

function describe(c: ClientSummary, agent: string): string {
  const facts = [c.industry?.replace(/-/g, " "), c.place, c.currency].filter(Boolean).join(", ");
  const extra = [c.notes.all, c.notes[agent]].filter(Boolean).join(" ");
  return `- ${c.name} (id ${c.id})${c.testAccount ? ", a test account" : ""}: ${facts || "no details on file"}.` +
    ` Agent setup on file: ${c.agents.join(", ") || "none yet"}.${extra ? `\n  About ${c.name} only: ${extra}` : ""}`;
}

/** The block every agent's prompt ends with. */
export function clientRosterPrompt(agent: string): string {
  const clients = listClients();
  const current = clients.filter((c) => !c.retired);
  const retired = clients.filter((c) => c.retired);
  return [
    "## Clients",
    "Each client is separate. Never carry one client's leads, numbers, stages, fields, rules or location over to another. " +
      "If it isn't clear which client someone means, ask. Don't state details that aren't written here or returned by a tool.",
    ...current.map((c) => describe(c, agent)),
    ...(retired.length ? ["Retired, kept for reference only. Use these only when asked about that client by name:", ...retired.map((c) => describe(c, agent))] : []),
  ].join("\n");
}
