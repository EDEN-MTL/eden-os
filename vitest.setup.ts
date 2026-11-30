import { vi } from "vitest";

/**
 * Iris's retirement date (iris.retiredOn, agents/iris/retirement.ts) is read from the REAL client config against the
 * real clock, and many tests load that config. Left alone, every one of them would start failing the morning the date
 * arrives. So by default no client is retired in a test; the tests that exercise retirement say so explicitly
 * (vi.mocked(isIrisRetired).mockReturnValue(true), or vi.importActual for retirement.ts's own tests).
 */
vi.mock("./agents/iris/retirement", () => ({
  isIrisRetired: vi.fn(() => false),
  isFinalReportDay: vi.fn(() => false),
  mayStillReport: vi.fn(() => true),
}));
