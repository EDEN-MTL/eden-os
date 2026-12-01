import { beforeEach, describe, expect, it, vi } from "vitest";

const fsMock = vi.hoisted(() => ({ readFileSync: vi.fn() }));
vi.mock("fs", () => fsMock);

// vitest.setup.ts replaces this module with an always-active stub; these tests need the real one.
const { isClientRetired, isFinalReportDay, mayStillReport } = await vi.importActual<typeof import("./retirement")>("./retirement");

/** Mark, 2026-12-01: stop everything from tomorrow, with one last report that day. */
function clientFile(iris: Record<string, unknown>) {
  fsMock.readFileSync.mockReturnValue(JSON.stringify({ clientId: "c", iris }));
}

// 2026-12-02 is a winter date: St. John's is UTC-3:30, so local midnight is 03:30 UTC.
const BEFORE = new Date("2026-12-02T03:29:00.000Z"); // Dec 1, 23:59 local
const START = new Date("2026-12-02T03:30:00.000Z"); // Dec 2, 00:00 local
const REPORT = new Date("2026-12-02T11:45:00.000Z"); // Dec 2, 8:15 local: the last report
const NEXT_DAY = new Date("2026-12-03T11:45:00.000Z"); // Dec 3, 8:15 local

describe("retiring a client from EDEN OS (retiredOn)", () => {
  beforeEach(() => clientFile({ retiredOn: "2026-12-02", timezone: "America/St_Johns" }));

  it("is not retired until local midnight on the date", () => {
    expect(isClientRetired("c", BEFORE)).toBe(false);
    expect(isClientRetired("c", START)).toBe(true);
    expect(isClientRetired("c", NEXT_DAY)).toBe(true);
  });

  it("counts the day in the client's timezone, not UTC", () => {
    // 01:00 UTC on Dec 2 is still the evening of Dec 1 in St. John's.
    expect(isClientRetired("c", new Date("2026-12-02T01:00:00.000Z"))).toBe(false);
  });

  it("lets the last report run on the retirement day, and none after it", () => {
    expect(mayStillReport("c", BEFORE)).toBe(true);
    expect(mayStillReport("c", REPORT)).toBe(true);
    expect(isFinalReportDay("c", REPORT)).toBe(true);
    expect(mayStillReport("c", NEXT_DAY)).toBe(false);
    expect(isFinalReportDay("c", NEXT_DAY)).toBe(false);
    expect(isFinalReportDay("c", BEFORE)).toBe(false);
  });

  it("reads a top-level retiredOn, and the older iris.retiredOn for a client that retires only Iris", () => {
    fsMock.readFileSync.mockReturnValue(JSON.stringify({ retiredOn: "2026-12-02", iris: { timezone: "America/St_Johns" } }));
    expect(isClientRetired("c", START)).toBe(true);
    expect(isClientRetired("c", BEFORE)).toBe(false);
    fsMock.readFileSync.mockReturnValue(JSON.stringify({ iris: { retiredOn: "2026-12-02", timezone: "America/St_Johns" } }));
    expect(isClientRetired("c", START)).toBe(true);
  });

  it("falls back to St. John's when the client has no timezone", () => {
    clientFile({ retiredOn: "2026-12-02" });
    expect(isClientRetired("c", BEFORE)).toBe(false);
    expect(isClientRetired("c", START)).toBe(true);
  });
});

describe("a client that is not retired", () => {
  it.each([
    ["no retiredOn line", { timezone: "America/St_Johns" }],
    ["an unreadable date", { retiredOn: "tomorrow" }],
    ["a date in the wrong shape", { retiredOn: "12/02/2026" }],
  ])("is never retired with %s, and always reports", (_label, iris) => {
    clientFile(iris);
    expect(isClientRetired("c", NEXT_DAY)).toBe(false);
    expect(mayStillReport("c", NEXT_DAY)).toBe(true);
    expect(isFinalReportDay("c", NEXT_DAY)).toBe(false);
  });

  it("is not retired when the client file cannot be read (a read error must never stop a live client)", () => {
    fsMock.readFileSync.mockImplementation(() => {
      throw new Error("ENOENT");
    });
    expect(isClientRetired("c", NEXT_DAY)).toBe(false);
    expect(mayStillReport("c", NEXT_DAY)).toBe(true);
  });
});

describe("stopping now while the last reports stay on a later day (finalReportOn)", () => {
  // Mark, 2026-12-01 evening: "stop now"; the last reports stay on 2026-12-02.
  const EVENING = new Date("2026-12-01T22:00:00.000Z"); // Dec 1, 18:30 local
  beforeEach(() => fsMock.readFileSync.mockReturnValue(JSON.stringify({ retiredOn: "2026-12-01", finalReportOn: "2026-12-02", iris: { timezone: "America/St_Johns" } })));

  it("is retired the same evening", () => {
    expect(isClientRetired("c", EVENING)).toBe(true);
  });

  it("keeps the last reports on finalReportOn, not on the retirement day, and stops them after", () => {
    expect(isFinalReportDay("c", EVENING)).toBe(false);
    expect(mayStillReport("c", EVENING)).toBe(true);
    expect(isFinalReportDay("c", REPORT)).toBe(true);
    expect(mayStillReport("c", REPORT)).toBe(true);
    expect(isFinalReportDay("c", NEXT_DAY)).toBe(false);
    expect(mayStillReport("c", NEXT_DAY)).toBe(false);
  });

  it("ignores a finalReportOn that is earlier than retiredOn or not a date", () => {
    fsMock.readFileSync.mockReturnValue(JSON.stringify({ retiredOn: "2026-12-02", finalReportOn: "2026-11-30", iris: { timezone: "America/St_Johns" } }));
    expect(isFinalReportDay("c", REPORT)).toBe(true);
    fsMock.readFileSync.mockReturnValue(JSON.stringify({ retiredOn: "2026-12-02", finalReportOn: "soon", iris: { timezone: "America/St_Johns" } }));
    expect(isFinalReportDay("c", REPORT)).toBe(true);
  });
});
