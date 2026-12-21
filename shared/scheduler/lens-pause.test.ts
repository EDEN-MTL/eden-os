import { beforeEach, describe, expect, it, vi } from "vitest";

const queryMock = vi.fn();
vi.mock("../db", () => ({ query: (...args: unknown[]) => queryMock(...args) }));
vi.mock("../meta", () => ({ getMetaConfig: vi.fn(), MetaClient: vi.fn() }));
vi.mock("../ghl", () => ({ getGhlConfig: vi.fn() }));
vi.mock("../../agents/forge/ads/sync", () => ({ syncMetaPerformance: vi.fn(), syncGhl: vi.fn() }));
const computeWeeklyTotalsMock = vi.fn();
const computeTotalsMock = vi.fn();
vi.mock("../../agents/lens/report", () => ({
  computeWeeklyTotals: (...a: unknown[]) => computeWeeklyTotalsMock(...a),
  computeTotals: (...a: unknown[]) => computeTotalsMock(...a),
  formatAllClientsReport: vi.fn(() => "report"),
  previousMonth: vi.fn(() => ({ from: "2026-11-01", to: "2026-11-30" })),
}));
vi.mock("../../agents/iris/dial-pending", () => ({ runDialPendingCalls: vi.fn() }));
const sendMessageMock = vi.fn();
vi.mock("../slack", () => ({ sendMessage: (...a: unknown[]) => sendMessageMock(...a) }));

import { runMonthlyLensReport, runWeeklyLensReport } from "./index";
import { isLensPaused } from "../lens-pause";

beforeEach(() => {
  vi.clearAllMocks();
  process.env.LENS_OPS_CHANNEL = "C-OPS";
  queryMock.mockResolvedValue([{ client_id: "eden" }]);
  computeWeeklyTotalsMock.mockResolvedValue({ spend: 1, leads: 1 });
  computeTotalsMock.mockResolvedValue({ spend: 1, leads: 1 });
});

describe("Lens reports while Lens is paused (Mark, 2026-12-22)", () => {
  it("sends no weekly or monthly report and does not even compute one", async () => {
    vi.mocked(isLensPaused).mockReturnValue(true);
    await runWeeklyLensReport();
    await runMonthlyLensReport();
    expect(sendMessageMock).not.toHaveBeenCalled();
    expect(computeWeeklyTotalsMock).not.toHaveBeenCalled();
    expect(computeTotalsMock).not.toHaveBeenCalled();
  });

  it("sends the weekly report again once Lens is switched back on", async () => {
    vi.mocked(isLensPaused).mockReturnValue(false);
    await runWeeklyLensReport();
    expect(sendMessageMock).toHaveBeenCalledTimes(1);
    expect(sendMessageMock.mock.calls[0][0]).toBe("lens");
  });
});
