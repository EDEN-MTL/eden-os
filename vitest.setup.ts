import { vi } from "vitest";

/**
 * A client's retirement date (`retiredOn`, shared/retirement.ts) is read from the REAL client config against the real
 * clock, and many tests load that config. Left alone, every one of them would start failing the morning the date
 * arrives. So by default no client is retired in a test; the tests that exercise retirement say so explicitly
 * (vi.mocked(isClientRetired).mockReturnValue(true), or vi.importActual for shared/retirement.test.ts).
 * agents/iris/retirement.ts re-exports these same functions, so this one mock covers both import paths.
 */
vi.mock("./shared/retirement", () => ({
  isClientRetired: vi.fn(() => false),
  isFinalReportDay: vi.fn(() => false),
  mayStillReport: vi.fn(() => true),
}));
