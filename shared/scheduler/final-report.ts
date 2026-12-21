/**
 * Forge's and Lens's last reports on a client retired from EDEN OS (Mark, 2026-12-01: "add a final report for forge and
 * lens too", then "just send to me directly" and "not in the backend ops").
 *
 * Once `retiredOn` arrives, Forge and Lens stop everything for the client, their normal reports included
 * (shared/scheduler listMetaClientIds), so without this the last Lens report on 3 Percent is the weekly one of
 * 2026-11-30 and Forge's last health digest is 2026-12-01's. This is the one report each of them still sends, on the
 * retirement day itself, as a direct message to the person named in the client's config
 * (`finalReport.dmUserId`) and nowhere else: not Eden's ops channel, never the client's own channel. With no
 * recipient configured nothing is sent: the point is that it reaches a named person, not that it is posted somewhere.
 */
import { readFileSync } from "fs";
import { join } from "path";
import { query } from "../db";
import { sendMessage } from "../slack";
import { getMetaConfig, MetaClient } from "../meta";
import { isFinalReportDay } from "../retirement";
import { isLensPaused } from "../lens-pause";
import { attributionReport, type AttributionReportRow } from "../../agents/forge/ads/attribution";
import { getCampaignHealth } from "../../agents/forge/ads/health";
import { computeTotals } from "../../agents/lens/report";
import { computeFunnel, formatFunnelLines, loadFunnelConfig } from "../../agents/lens/funnel";

interface FinalReportConfig {
  clientName?: string;
  finalReport?: { dmUserId?: string };
  forge?: { currency?: string; health?: { funnels?: { name: string; match?: string }[] } };
}

function loadClient(clientId: string): FinalReportConfig | null {
  try {
    return JSON.parse(readFileSync(join(process.cwd(), "config", "clients", `${clientId}.json`), "utf-8"));
  } catch {
    return null;
  }
}

const money = (n: number) => `$${n.toLocaleString("en-CA", { maximumFractionDigits: 0 })}`;
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const dayLabel = (iso: string) =>
  new Date(`${iso}T00:00:00Z`).toLocaleDateString("en-CA", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" });

export interface FunnelLifetime {
  name: string;
  spend: number;
  leads: number;
  cpl: number | null;
}

/**
 * Whole-account spend and leads split by funnel, matching the campaign name the same way Forge's health check does
 * (case-insensitive substring of `forge.health.funnels[].match`). Whatever matches no funnel is "Other campaigns".
 * Pure, so the grouping is unit-testable without the DB.
 */
export function lifetimeByFunnel(rows: AttributionReportRow[], funnels: { name: string; match?: string }[]): FunnelLifetime[] {
  const buckets = new Map<string, { spend: number; leads: number }>();
  const add = (name: string, r: AttributionReportRow) => {
    const b = buckets.get(name) ?? { spend: 0, leads: 0 };
    b.spend += r.spend;
    b.leads += r.lead_count;
    buckets.set(name, b);
  };
  for (const r of rows) {
    const campaign = (r.campaign_name ?? "").toLowerCase();
    const hit = funnels.find((f) => campaign.includes((f.match ?? f.name).toLowerCase()));
    add(hit ? hit.name : "Other campaigns", r);
  }
  return [...buckets.entries()]
    .map(([name, b]) => ({ name, spend: b.spend, leads: b.leads, cpl: b.leads ? Math.round((b.spend / b.leads) * 100) / 100 : null }))
    .sort((a, b) => b.spend - a.spend);
}

const title = (s: string) => `${s[0].toUpperCase()}${s.slice(1)}`;

/** Lens's message: everything counted over the whole time, in the order a reader asks: money, leads, what came of them. */
export async function buildLensFinalReport(clientId: string, clientName: string, today: string): Promise<string> {
  const first = await query<{ since: string | null }>(
    `SELECT MIN(date_start)::text AS since FROM meta_performance_snapshots WHERE client_id = $1 AND level = 'ad'`,
    [clientId]
  );
  const since = first[0]?.since ?? today;
  const t = await computeTotals(clientId, since, today);

  const lines = [
    `*${clientName}: Lens's final report (${dayLabel(since)} to ${dayLabel(today)})*`,
    `This is the last Lens report for ${clientName}. Lens no longer syncs or reports on this account.`,
    "",
    `*Ads, whole time*`,
    `Spend: ${money(t.spend)}  ·  Leads: ${t.leads}  ·  Blended cost per lead: ${t.cpl !== null ? money(t.cpl) : "n/a"}`,
    `Closed: ${t.won}  ·  Revenue: ${money(t.revenue)}  ·  ROAS: ${t.roas !== null ? `${t.roas}x` : "n/a"}`,
    `Still in the pipeline: ${plural(t.activeCount, "deal")} worth ${money(t.pipelineValue)} (not counted in ROAS)`,
  ];

  const funnel = loadFunnelConfig(clientId);
  if (funnel) {
    try {
      const counts = await computeFunnel(clientId, funnel, funnel.since);
      lines.push("", `*Lead funnel: all leads since ${dayLabel(funnel.since)}*`, ...formatFunnelLines(counts, funnel));
    } catch (e) {
      // The funnel is the add-on; spend and leads above are what the report is for.
      console.error(`[FINAL-REPORT] Lens funnel failed for ${clientId}:`, e instanceof Error ? e.message : e);
    }
  }

  lines.push(
    "",
    `Nothing has been deleted: every lead, tag and note is still in GHL and EDEN OS keeps its stored history.`,
    `Spend is in the ad account's currency. Leads are the ones GHL could trace to an ad, with Meta's own lead count where GHL had none.`
  );
  return lines.join("\n");
}

/** Forge's message: what the ads did by funnel, and, the part only Forge can say, what is still spending. */
export async function buildForgeFinalReport(clientId: string, clientName: string, today: string): Promise<string> {
  const cfg = loadClient(clientId);
  const funnels = cfg?.forge?.health?.funnels ?? [];
  const first = await query<{ since: string | null }>(
    `SELECT MIN(date_start)::text AS since FROM meta_performance_snapshots WHERE client_id = $1 AND level = 'ad'`,
    [clientId]
  );
  const since = first[0]?.since ?? today;
  const rows = await attributionReport(since, today, clientId);
  const byFunnel = lifetimeByFunnel(rows, funnels);

  const lines = [
    `*${clientName}: Forge's final report (${dayLabel(since)} to ${dayLabel(today)})*`,
    `This is the last Forge report for ${clientName}. Forge no longer checks this account's campaigns, flags and daily health reports.`,
    "",
    `*Cost per lead by campaign type, whole time*`,
    ...(byFunnel.length
      ? byFunnel.map((f) => `• ${title(f.name)}: ${money(f.spend)} spent · ${plural(f.leads, "lead")} · ${f.cpl !== null ? `${money(f.cpl)}/lead` : "no cost per lead"}`)
      : ["• No ad spend was recorded."]),
  ];

  // What is still spending is the one thing that does NOT stop with the retirement: Forge only ever flagged, it never
  // paused anything on its own, so nobody pauses these once Forge stops watching.
  try {
    const metaConfig = await getMetaConfig(clientId);
    const health = await getCampaignHealth(clientId, metaConfig ? new MetaClient(metaConfig) : null);
    const campaigns = health.entities.filter((e) => e.scope === "campaign");
    const budget = health.dailyBudget.current;
    lines.push("", `*Still running on Meta*`);
    if (campaigns.length === 0) {
      lines.push(`No campaign is delivering right now.`);
    } else {
      lines.push(
        `${plural(campaigns.length, "campaign")} still delivering${budget ? `, up to ${money(budget)} a day` : ""}: ${campaigns
          .map((c) => c.name ?? c.id)
          .join(", ")}.`,
        `Nothing in EDEN OS will pause them. *They keep spending until someone pauses them in Meta Ads Manager.*`
      );
    }
    if (health.liveStateError) lines.push(`(Meta's live state could not be read fully: ${health.liveStateError})`);
  } catch (e) {
    console.error(`[FINAL-REPORT] Forge live state failed for ${clientId}:`, e instanceof Error ? e.message : e);
    lines.push("", `*Still running on Meta*`, `Forge could not read the live campaigns just now. Check Meta Ads Manager: nothing in EDEN OS will pause them. They keep spending until someone does.`);
  }
  return lines.join("\n");
}

/**
 * Sends both final reports for every client whose retirement day is today. Runs daily and does nothing on every other
 * day. Each report is sent on its own, so a failure in one never costs the other.
 */
export async function runFinalForgeLensReports(now: Date = new Date()): Promise<void> {
  const rows = await query<{ client_id: string }>(`SELECT DISTINCT client_id FROM meta_credentials`);
  for (const { client_id: clientId } of rows) {
    if (!isFinalReportDay(clientId, now)) continue;
    const cfg = loadClient(clientId);
    const to = cfg?.finalReport?.dmUserId;
    if (!to) {
      console.warn(`[FINAL-REPORT] ${clientId} retires today but has no finalReport.dmUserId: not sending the Forge and Lens final reports`);
      continue;
    }
    const clientName = cfg?.clientName || clientId;
    const today = now.toISOString().slice(0, 10);
    for (const [agent, build] of [
      ["lens", buildLensFinalReport],
      ["forge", buildForgeFinalReport],
    ] as const) {
      if (agent === "lens" && isLensPaused()) continue; // Lens is switched off (shared/lens-pause.ts): no Lens message, Forge's still goes
      try {
        await sendMessage(agent, { channel: to, text: await build(clientId, clientName, today) });
        console.log(`[FINAL-REPORT] ${agent} final report for ${clientId} sent as a direct message`);
      } catch (e) {
        console.error(`[FINAL-REPORT] ${agent} final report for ${clientId} failed:`, e instanceof Error ? e.message : e);
      }
    }
  }
}
