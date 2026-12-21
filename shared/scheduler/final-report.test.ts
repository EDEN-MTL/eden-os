import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const queryMock = vi.fn();
vi.mock("../db", () => ({ query: (...args: unknown[]) => queryMock(...args) }));

const sendMessageMock = vi.fn();
vi.mock("../slack", () => ({ sendMessage: (...args: unknown[]) => sendMessageMock(...args) }));

vi.mock("../meta", () => ({ getMetaConfig: vi.fn(async () => ({ accountId: "act_1" })), MetaClient: vi.fn() }));

const attributionReportMock = vi.fn();
vi.mock("../../agents/forge/ads/attribution", () => ({ attributionReport: (...a: unknown[]) => attributionReportMock(...a) }));

const getCampaignHealthMock = vi.fn();
vi.mock("../../agents/forge/ads/health", () => ({ getCampaignHealth: (...a: unknown[]) => getCampaignHealthMock(...a) }));

const computeTotalsMock = vi.fn();
vi.mock("../../agents/lens/report", () => ({ computeTotals: (...a: unknown[]) => computeTotalsMock(...a) }));

const computeFunnelMock = vi.fn();
vi.mock("../../agents/lens/funnel", async () => {
  const actual = await vi.importActual<typeof import("../../agents/lens/funnel")>("../../agents/lens/funnel");
  return { ...actual, computeFunnel: (...a: unknown[]) => computeFunnelMock(...a) };
});

import { isFinalReportDay } from "../retirement";
import { isLensPaused } from "../lens-pause";
import { lifetimeByFunnel, runFinalForgeLensReports } from "./final-report";
import type { AttributionReportRow } from "../../agents/forge/ads/attribution";

const row = (campaign: string, spend: number, leads: number): AttributionReportRow => ({
  ad_id: "a", ad_name: null, adset_id: null, adset_name: null, campaign_id: null, campaign_name: campaign,
  spend, impressions: 0, clicks: 0, lead_count: leads, won_count: 0, revenue: 0, active_count: 0, pipeline_value: 0, cpl: null, roas: null,
});

const THREE_PERCENT = "3-percent-east-coast";
const NOW = new Date("2026-12-02T12:15:00Z");

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(isLensPaused).mockReturnValue(false);
  process.env.LENS_OPS_CHANNEL = "C-OPS";
  queryMock.mockImplementation(async (sql: string) =>
    sql.includes("meta_credentials") ? [{ client_id: THREE_PERCENT }, { client_id: "eden" }] : [{ since: "2026-08-24" }]
  );
  vi.mocked(isFinalReportDay).mockImplementation((id: string) => id === THREE_PERCENT);
  computeTotalsMock.mockResolvedValue({ spend: 4200, leads: 80, won: 2, revenue: 12000, pipelineValue: 30000, activeCount: 5, cpl: 52.5, roas: 2.86 });
  computeFunnelMock.mockResolvedValue({ leads: { Buyers: 60, Sellers: 20, Total: 80 }, steps: [] });
  attributionReportMock.mockResolvedValue([row("Aug 2026 | Buyer Campaign", 3000, 60), row("Aug 2026 | Seller Campaign", 1200, 20)]);
  getCampaignHealthMock.mockResolvedValue({
    entities: [{ scope: "campaign", id: "c1", name: "Buyer Campaign" }, { scope: "adset", id: "s1", name: "Ad set" }],
    dailyBudget: { current: 50, cap: 75 },
  });
});

afterAll(() => {
  vi.mocked(isLensPaused).mockReturnValue(false);
  vi.mocked(isFinalReportDay).mockReturnValue(false);
});

describe("lifetimeByFunnel", () => {
  it("splits spend and leads by funnel, matching the campaign name, and keeps the rest as Other campaigns", () => {
    const out = lifetimeByFunnel(
      [row("Aug | Buyer Campaign", 100, 2), row("Sep | BUYER retarget", 50, 1), row("Oct | Seller Campaign", 90, 1), row("Boosted post", 10, 0)],
      [{ name: "buyer", match: "buyer" }, { name: "seller", match: "seller" }]
    );
    expect(out).toEqual([
      { name: "buyer", spend: 150, leads: 3, cpl: 50 },
      { name: "seller", spend: 90, leads: 1, cpl: 90 },
      { name: "Other campaigns", spend: 10, leads: 0, cpl: null },
    ]);
  });
});

describe("runFinalForgeLensReports", () => {
  it("sends Lens's and Forge's final reports as direct messages to the configured person, and only for the client retiring today", async () => {
    await runFinalForgeLensReports(NOW);

    expect(sendMessageMock).toHaveBeenCalledTimes(2);
    const [lens, forge] = sendMessageMock.mock.calls;
    expect(lens[0]).toBe("lens");
    expect(forge[0]).toBe("forge");
    // A direct message to Mark's Slack user id (config finalReport.dmUserId): never the ops channel, never a client channel.
    for (const [, msg] of sendMessageMock.mock.calls) {
      expect(msg.channel).toBe("U07H26WUGP5");
      expect(msg.channel).not.toBe("C-OPS");
    }
    expect(lens[1].text).toContain("Lens's final report");
    expect(lens[1].text).toContain("Spend: $4,200");
    expect(lens[1].text).toContain("Blended cost per lead: $53");
    expect(forge[1].text).toContain("Forge's final report");
    expect(forge[1].text).toContain("Buyer: $3,000 spent · 60 leads · $50/lead");
    expect(forge[1].text).toContain("Seller: $1,200 spent · 20 leads · $60/lead");
  });

  it("while Lens is paused, sends no Lens message but still sends Forge's", async () => {
    vi.mocked(isLensPaused).mockReturnValue(true);
    await runFinalForgeLensReports(NOW);
    expect(sendMessageMock.mock.calls.map(([agent]) => agent)).toEqual(["forge"]);
  });

  it("warns that the ads keep spending until someone pauses them on Meta", async () => {
    await runFinalForgeLensReports(NOW);
    const forge = sendMessageMock.mock.calls.find(([agent]) => agent === "forge")![1].text as string;
    expect(forge).toContain("1 campaign still delivering, up to $50 a day: Buyer Campaign");
    expect(forge).toContain("keep spending until someone pauses them in Meta Ads Manager");
  });

  it("still sends the Forge report when Meta's live state cannot be read, and says so", async () => {
    getCampaignHealthMock.mockRejectedValue(new Error("Meta down"));
    await runFinalForgeLensReports(NOW);
    const forge = sendMessageMock.mock.calls.find(([agent]) => agent === "forge")![1].text as string;
    expect(forge).toContain("could not read the live campaigns");
    expect(forge).toContain("Buyer: $3,000 spent");
  });

  it("sends nothing on any other day", async () => {
    vi.mocked(isFinalReportDay).mockReturnValue(false);
    await runFinalForgeLensReports(NOW);
    expect(sendMessageMock).not.toHaveBeenCalled();
  });

  it("sends nothing, and does not fall back to a channel, when the client has no recipient configured", async () => {
    queryMock.mockImplementation(async (sql: string) => (sql.includes("meta_credentials") ? [{ client_id: "no-such-client" }] : [{ since: null }]));
    vi.mocked(isFinalReportDay).mockReturnValue(true);
    await runFinalForgeLensReports(NOW);
    expect(sendMessageMock).not.toHaveBeenCalled();
  });

  it("a failure sending one report does not stop the other", async () => {
    sendMessageMock.mockRejectedValueOnce(new Error("Slack down")).mockResolvedValueOnce({});
    await runFinalForgeLensReports(NOW);
    expect(sendMessageMock).toHaveBeenCalledTimes(2);
  });
});
