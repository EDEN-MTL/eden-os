import { readFileSync, readdirSync } from "fs";
import { join } from "path";
import { describe, expect, it, vi } from "vitest";
import { clientRosterPrompt, listClients, onlyLiveClient } from "./clients";

// vitest.setup.ts treats nobody as retired; these tests are about who really is.
vi.mock("./retirement", async () => await vi.importActual("./retirement"));

describe("who the clients are", () => {
  it("keeps 3 Percent listed for reference, marked as retired, and lists Cory as current", () => {
    const byId = Object.fromEntries(listClients().map((c) => [c.id, c]));
    expect(byId["3-percent-east-coast"].retired).toBe(true);
    expect(byId["cory-brown"].retired).toBe(false);
    const [current, retired] = clientRosterPrompt("iris").split("Retired, kept for reference only");
    expect(current).toContain("Cory Brown");
    expect(current).not.toContain("3 Percent");
    expect(retired).toContain("3 Percent East Coast");
  });

  it("never assumes a retired or test client when nobody named one", () => {
    // Today nobody live has Iris on: 3 Percent is retired and the sub-account is a sandbox.
    expect(onlyLiveClient("iris")).toBeNull();
  });

  it("keeps one client's notes attached to that client's name, for the agent they were written for", () => {
    const scout = clientRosterPrompt("scout");
    expect(scout).toMatch(/About 3 Percent East Coast only: Leads came in through the lead form/);
    expect(clientRosterPrompt("iris")).not.toContain("Leads came in through the lead form");
  });

  // Every chat agent once said the active client was 3 Percent, which stayed there after they were retired.
  it("has no client written into any agent's prompt", () => {
    const agentsDir = join(process.cwd(), "agents");
    for (const agent of readdirSync(agentsDir, { withFileTypes: true }).filter((d) => d.isDirectory())) {
      const source = readFileSync(join(agentsDir, agent.name, "index.ts"), "utf-8");
      expect(source, agent.name).not.toMatch(/Active [Cc]lients?:|## Active Clients|client you support is/);
    }
  });
});
