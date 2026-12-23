import { beforeEach, describe, expect, it, vi } from "vitest";

const ghl = vi.hoisted(() => ({ getGhlConfig: vi.fn(), getContact: vi.fn(), getCustomFieldDefs: vi.fn() }));
vi.mock("../../shared/ghl", () => ghl);
const slack = vi.hoisted(() => ({ sendMessage: vi.fn(async () => ({})) }));
vi.mock("../../shared/slack", () => slack);

import { formatNewLeadAlert, loadNewLeadAlert, postNewLeadAlert } from "./new-lead-alert";

const posted = () => (slack.sendMessage.mock.calls.at(-1) as any[])[1] as { channel: string; text: string };

beforeEach(() => {
  vi.clearAllMocks();
  ghl.getGhlConfig.mockResolvedValue({ locationId: "loc", apiKey: "key" });
  ghl.getCustomFieldDefs.mockResolvedValue([
    { id: "f1", fieldKey: "contact.lf_timeframe" },
    { id: "f2", fieldKey: "contact.lf_budget" },
    { id: "f3", fieldKey: "contact.are_you_working_with_a_realtor_" },
  ]);
  ghl.getContact.mockResolvedValue({
    contact: {
      firstName: "Sam",
      lastName: "Tester",
      phone: "+17805550123",
      customFields: [{ id: "f1", value: "ASAP" }, { id: "f2", value: "$400K-$600K" }, { id: "f3", value: "No" }],
    },
  });
});

describe("new lead alert", () => {
  it("is set up for Cory and posts in the layout 3 Percent's posts used", async () => {
    expect(loadNewLeadAlert("cory-brown")?.channel).toBe("C0BRPC7FUMU");
    expect(await postNewLeadAlert("cory-brown", "c-1", 1_000)).toBe(true);
    expect(posted().channel).toBe("C0BRPC7FUMU");
    expect(posted().text).toBe(
      "*New Buyer Lead for Cory Brown*\n*Lead Name:* Sam Tester\n*Number:* <tel:(780)555-0123|(780) 555-0123>\n*Timeline:* ASAP\n*Budget:* $400K-$600K\n*Working with Realtor:* NO"
    );
  });

  it("stays silent for a client without it, and reads nothing from GHL", async () => {
    expect(await postNewLeadAlert("eden-sub-account-one", "c-1", 1_000)).toBe(false);
    expect(ghl.getContact).not.toHaveBeenCalled();
    expect(slack.sendMessage).not.toHaveBeenCalled();
  });

  it("announces a repeated webhook once, and again after the window", async () => {
    await postNewLeadAlert("cory-brown", "c-2", 1_000);
    await postNewLeadAlert("cory-brown", "c-2", 2_000);
    expect(slack.sendMessage).toHaveBeenCalledTimes(1);
    await postNewLeadAlert("cory-brown", "c-2", 1_000 + 11 * 60_000);
    expect(slack.sendMessage).toHaveBeenCalledTimes(2);
  });

  it("still says a lead arrived when GHL cannot be read", async () => {
    ghl.getContact.mockRejectedValue(new Error("401"));
    expect(await postNewLeadAlert("cory-brown", "c-3", 1_000)).toBe(true);
    expect(posted().text).toContain("couldn't read the details");
    expect(posted().text).toContain("c-3");
  });

  it("lets a repeat try again when Slack refused the post", async () => {
    slack.sendMessage.mockRejectedValueOnce(new Error("not_in_channel"));
    expect(await postNewLeadAlert("cory-brown", "c-4", 1_000)).toBe(false);
    expect(await postNewLeadAlert("cory-brown", "c-4", 2_000)).toBe(true);
  });

  it("shows a dash for what the form left out, and keeps markup in a name as text", () => {
    const text = formatNewLeadAlert("New Lead", "<!channel> & co", null, [["Budget", null]]);
    expect(text).toContain("*Lead Name:* &lt;!channel&gt; &amp; co");
    expect(text).toContain("*Number:* —");
    expect(text).toContain("*Budget:* —");
  });
});
