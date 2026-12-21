import { beforeEach, describe, expect, it, vi } from "vitest";

const queryMock = vi.fn();
vi.mock("../../../shared/db", () => ({ query: (...a: unknown[]) => queryMock(...a) }));
const listCalendarEventsMock = vi.fn();
vi.mock("../../../shared/ghl", () => ({
  getGhlConfig: vi.fn(async () => ({ locationId: "loc", apiKey: "key" })),
  listCalendars: vi.fn(async () => []),
  listCalendarEvents: (...a: unknown[]) => listCalendarEventsMock(...a),
}));

import { runAppointmentSync } from "./appointments-sync";
import { isLensPaused } from "../../../shared/lens-pause";

beforeEach(() => vi.clearAllMocks());

describe("runAppointmentSync while Lens is paused (Mark, 2026-12-22)", () => {
  it("touches neither GHL nor the database for any client", async () => {
    vi.mocked(isLensPaused).mockReturnValue(true);
    await runAppointmentSync();
    expect(listCalendarEventsMock).not.toHaveBeenCalled();
    expect(queryMock).not.toHaveBeenCalled();
  });
});
