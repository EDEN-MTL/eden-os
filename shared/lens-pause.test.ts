import { afterEach, describe, expect, it, vi } from "vitest";

// vitest.setup.ts mocks the pause as "off" for every other test; this file checks the real switch.
const { isLensPaused } = await vi.importActual<typeof import("./lens-pause")>("./lens-pause");

describe("isLensPaused", () => {
  const original = process.env.LENS_PAUSED;
  afterEach(() => {
    if (original === undefined) delete process.env.LENS_PAUSED;
    else process.env.LENS_PAUSED = original;
  });

  it("is paused by default, so a deploy can never leave Lens running by accident", () => {
    delete process.env.LENS_PAUSED;
    expect(isLensPaused()).toBe(true);
  });

  it("stays paused for any value other than the exact word false", () => {
    for (const v of ["", "0", "no", "FALSE", "true"]) {
      process.env.LENS_PAUSED = v;
      expect(isLensPaused()).toBe(true);
    }
  });

  it("runs again only when LENS_PAUSED is set to false", () => {
    process.env.LENS_PAUSED = "false";
    expect(isLensPaused()).toBe(false);
  });
});
