import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ query: vi.fn(async (..._a: unknown[]): Promise<any[]> => []) }));
vi.mock("../../shared/db", () => db);
const slack = vi.hoisted(() => ({ sendMessage: vi.fn(async () => ({})) }));
vi.mock("../../shared/slack", () => slack);
const idx = vi.hoisted(() => ({ loadIrisConfig: vi.fn() }));
vi.mock("./index", () => idx);
const fsMock = vi.hoisted(() => ({ readdirSync: vi.fn(() => ["3pc.json"]) }));
vi.mock("fs", () => fsMock);
vi.mock("../../webhooks/vapi-webhook", () => ({ hitCallScreener: () => false, hitVoicemailGreeting: () => false }));

import { isFinalReportDay, mayStillReport } from "./retirement";
import { formatDailySummary, formatLifetime, gatherLifetime, gatherSummary, reviewForSummary, runDailySummary, type SummaryData } from "./daily-summary";

const base = (over: Partial<SummaryData> = {}): SummaryData => ({
  dayLabel: "Tuesday, October 27",
  calls: [],
  appointments: [],
  liveTransfers: 0,
  newLeads: [],
  handedToAPerson: [],
  skippedForTeammate: 0,
  todayCalls: [],
  waitingOnText: 0,
  cohortActive: 0,
  watchdogAlerts: 0,
  review: null,
  ...over,
});
const call = (name: string, endedReason: string, transcript = "", flags: string[] = []) => ({ name, endedReason, transcript, durationSeconds: 20, flags });

describe("formatDailySummary", () => {
  it("counts calls by what really happened and names who was reached", () => {
    const text = formatDailySummary(
      base({
        calls: [call("Koren Pye", "customer-ended-call", "User: Hello?\nAI: Hi"), call("A", "customer-did-not-answer", "User: leave a message"), call("B", "customer-did-not-answer"), call("Soyemi", "customer-ended-call", "")],
        appointments: ["Jesse Noseworthy"],
        newLeads: ["Cody Kennie"],
        handedToAPerson: ["Samir Benslimane"],
        skippedForTeammate: 2,
        todayCalls: [{ name: "Sabrina Marie", at: "10:00 AM" }],
        waitingOnText: 3,
      })
    );
    expect(text).toContain("4 placed · 1 reached a person · 2 no answer or voicemail · 1 other");
    expect(text).toContain("Spoke with: Koren Pye");
    expect(text).toContain("Appointments booked: 1 (Jesse Noseworthy)");
    expect(text).toContain("*Needs a person:* Samir Benslimane");
    expect(text).toContain("a teammate is already talking to them: 2");
    expect(text).toContain("Calls lined up: 1 — Sabrina Marie 10:00 AM");
    expect(text).toContain("Waiting on a text reply: 3");
  });
  it("says all is well when nothing was flagged, and lists what was when something was", () => {
    expect(formatDailySummary(base())).toContain("Nothing flagged");
    const flagged = formatDailySummary(base({ calls: [call("Sabrina Marie", "customer-did-not-answer", "", ["Iris spoke into a screener/voicemail"])], watchdogAlerts: 2 }));
    expect(flagged).toContain("*Worth a look*");
    expect(flagged).toContain("Sabrina Marie: Iris spoke into a screener/voicemail");
    expect(flagged).toContain("watchdog raised 2 alerts");
    expect(flagged).not.toContain("Nothing flagged");
  });
  it("lists every lead nobody has (not just five) and only counts the ones already with an agent", () => {
    const f = (name: string, withAgent = false) => ({ name, stageName: withAgent ? "Live Transferred" : "Buyer Leads", headline: "h", withAgent });
    const r = reviewForSummary([f("A", true), f("B", true), f("C"), f("D"), f("E"), f("F"), f("G"), f("Magar")]);
    expect(r.total).toBe(6);
    expect(r.top.map((x) => x.name)).toEqual(["C", "D", "E", "F", "G", "Magar"]);
    expect(r.withAgent).toBe(2);
    expect(formatDailySummary(base({ review: r }))).toContain("Not counted: 2 more already with an agent");
  });

  it("quotes the top of last night's lead review, and says nothing when there is none", () => {
    const text = formatDailySummary(base({ review: { total: 7, top: [{ name: "Sabrina Marie", stageName: "Replied", headline: "Was promised a call or follow-up 7d ago and nobody has tried since" }] } }));
    expect(text).toContain("*Worth checking in on* (7 from last night's review)");
    expect(text).toContain("*Sabrina Marie* (Replied): Was promised a call");
    expect(text).toContain("full list with the evidence");
    expect(formatDailySummary(base({ review: { total: 0, top: [] } }))).not.toContain("Worth checking in on");
    expect(formatDailySummary(base())).not.toContain("Worth checking in on");
  });

  it("handles a quiet day", () => {
    expect(formatDailySummary(base())).toContain("No calls were placed.");
    expect(formatDailySummary(base())).toContain("No calls lined up yet.");
  });
});

describe("gatherSummary and runDailySummary", () => {
  const NOW = new Date("2026-10-27T10:45:00.000Z"); // 8:15 AM in St. John's
  beforeEach(() => {
    idx.loadIrisConfig.mockReturnValue({ timezone: "America/St_Johns", dailySummary: { channel: "C-ops" } });
    db.query.mockImplementation(async (...a: unknown[]) => {
      const sql = String(a[0]);
      if (/INSERT INTO daily_summaries/.test(sql)) return [{ client_id: "x" }];
      if (/FROM iris_call_log l/.test(sql)) return [{ contact_id: "c1", ended_reason: "customer-did-not-answer", transcript: "User: voicemail", raw: { durationSeconds: 14, messages: [{ role: "user", message: "You have reached Sabrina" }, { role: "bot", message: "Hi, this is Iris with 3 Percent East Coast." }] }, name: "Sabrina Marie" }];
      if (/count\(\*\)/.test(sql)) return [{ n: 0 }];
      return [];
    });
  });
  afterEach(() => vi.clearAllMocks());

  it("re-runs the review over yesterday's calls and surfaces what it flags", async () => {
    const data = await gatherSummary("3pc", NOW, "America/St_Johns", () => true);
    expect(data.calls).toHaveLength(1);
    expect(data.calls[0].flags[0]).toMatch(/spoke into a screener\/voicemail/);
    expect(data.dayLabel).toBe("Tuesday, October 27");
  });

  it("posts once to the configured channel", async () => {
    await runDailySummary(NOW);
    expect(slack.sendMessage).toHaveBeenCalledTimes(1);
    expect((slack.sendMessage.mock.calls[0] as unknown as [string, { channel: string }])[1].channel).toBe("C-ops");
  });

  it("signs off on the retirement day: the last report says it is the last", async () => {
    vi.mocked(isFinalReportDay).mockReturnValue(true);
    await runDailySummary(NOW);
    const text = (slack.sendMessage.mock.calls[0] as unknown as [string, { text: string }])[1].text;
    expect(text).toMatch(/Iris morning summary/);
    expect(text).toMatch(/This is my last report/);
    vi.mocked(isFinalReportDay).mockReturnValue(false);
  });

  it("the last report carries the overall results and no 'Today' section; an ordinary day carries neither", async () => {
    vi.mocked(isFinalReportDay).mockReturnValue(true);
    await runDailySummary(NOW);
    const last = (slack.sendMessage.mock.calls[0] as unknown as [string, { text: string }])[1].text;
    expect(last).toMatch(/Overall results/);
    expect(last).not.toMatch(/\*Today\*/);
    vi.mocked(isFinalReportDay).mockReturnValue(false);
    slack.sendMessage.mockClear();
    await runDailySummary(NOW);
    const ordinary = (slack.sendMessage.mock.calls[0] as unknown as [string, { text: string }])[1].text;
    expect(ordinary).not.toMatch(/Overall results/);
    expect(ordinary).toMatch(/\*Today\*/);
  });

  it("still posts the last report, with its sign-off, when the overall results cannot be read", async () => {
    vi.mocked(isFinalReportDay).mockReturnValue(true);
    db.query.mockImplementation(async (...a: unknown[]) => {
      const sql = String(a[0]);
      if (/INSERT INTO daily_summaries/.test(sql)) return [{ client_id: "x" }];
      if (/FROM iris_call_log\s+WHERE/.test(sql)) throw new Error("db hiccup");
      if (/count\(\*\)/.test(sql)) return [{ n: 0 }];
      return [];
    });
    await runDailySummary(NOW);
    const text = (slack.sendMessage.mock.calls[0] as unknown as [string, { text: string }])[1].text;
    expect(text).toMatch(/This is my last report/);
    expect(text).not.toMatch(/Overall results/);
    vi.mocked(isFinalReportDay).mockReturnValue(false);
  });

  it("an ordinary day carries no sign-off", async () => {
    await runDailySummary(NOW);
    expect((slack.sendMessage.mock.calls[0] as unknown as [string, { text: string }])[1].text).not.toMatch(/last report/);
  });

  it("posts nothing, and claims no day, once the retirement day has passed", async () => {
    vi.mocked(mayStillReport).mockReturnValue(false);
    await runDailySummary(NOW);
    expect(slack.sendMessage).not.toHaveBeenCalled();
    expect(db.query.mock.calls.some((c) => /INSERT INTO daily_summaries/.test(String(c[0])))).toBe(false);
    vi.mocked(mayStillReport).mockReturnValue(true);
  });

  it("does not post a second time for the same day", async () => {
    db.query.mockImplementation(async () => []); // the insert returns nothing: already posted today
    await runDailySummary(NOW);
    expect(slack.sendMessage).not.toHaveBeenCalled();
  });
});

describe("the overall results in the last report (Mark, 2026-12-01)", () => {
  const totals = {
    since: new Date("2026-09-17T19:30:00.000Z"),
    leadsWorked: 76, callsPlaced: 258, callsToLeads: 70, reachedAPerson: 56, leadsReached: 41, noAnswerOrVoicemail: 190,
    callsForwarded: 8, transfersPosted: 12, appointments: 7, appointmentLeads: 6, textsLogged: 129, textRepliesToLeads: 124, callbackTexts: 5,
  };

  it("lists leads, calls, live transfers, appointments and texts, and is honest about the texts it could not count", () => {
    const text = formatLifetime(totals).join("\n");
    expect(text).toContain("since my first call on September 17, 2026");
    expect(text).toContain("Leads I worked: 76");
    expect(text).toContain("258 placed to 70 leads · 56 reached a person (41 different leads) · 190 no answer or voicemail · 12 other");
    expect(text).toContain("8 calls I handed to a person on the phone · 12 posted to the live-transfers channel");
    expect(text).toContain("Appointments booked: 7 (6 different leads)");
    expect(text).toMatch(/at least 129 sent \(124 replies in conversations with leads, 5 callback texts\)/);
    expect(text).toMatch(/never logged, so the real number is higher/);
  });

  it("gatherLifetime counts calls, leads reached, forwarded calls, appointments and logged texts from our own tables", async () => {
    const callRows = [
      { contact_id: "a", ended_reason: "customer-did-not-answer", transcript: "", created_at: new Date("2026-09-17T19:30:00Z") },
      { contact_id: "a", ended_reason: "voicemail", transcript: "", created_at: new Date("2026-09-18T19:30:00Z") },
      { contact_id: "b", ended_reason: "assistant-forwarded-call", transcript: "Iris: hi\nUser: hello", created_at: new Date("2026-09-19T19:30:00Z") },
    ];
    db.query.mockImplementation(async (...a: unknown[]) => {
      const sql = String(a[0]);
      if (/FROM iris_call_log\s+WHERE/.test(sql)) return callRows;
      if (/FROM iris_pending_calls/.test(sql)) return [{ n: 5 }];
      if (/FROM live_transfer_posts/.test(sql)) return [{ n: 2 }];
      if (/FROM appointment_posts/.test(sql)) return [{ n: 3, leads: 2 }];
      if (/FROM agent_conversations/.test(sql)) return [{ n: 10 }];
      if (/FROM callback_texts/.test(sql)) return [{ n: 1 }];
      if (/FROM asap_watch_texts/.test(sql)) return [{ n: 0 }];
      return [];
    });
    const t = await gatherLifetime("3pc");
    expect(t).toMatchObject({ callsPlaced: 3, callsToLeads: 2, noAnswerOrVoicemail: 2, callsForwarded: 1, leadsWorked: 5, transfersPosted: 2, appointments: 3, appointmentLeads: 2, textsLogged: 11, textRepliesToLeads: 10, callbackTexts: 1 });
    expect(t.since?.toISOString()).toBe("2026-09-17T19:30:00.000Z");
  });
});
