import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../agents/quarry/deps", () => ({ buildEmailDeps: vi.fn(), buildOutreachDeps: vi.fn() }));
vi.mock("../agents/quarry/outreach", () => ({ handleEmailReply: vi.fn(), handleReply: vi.fn() }));
vi.mock("../agents/quarry/config", () => ({ loadQuarryConfig: vi.fn() }));

const quarryStore = vi.hoisted(() => ({ getLeadByGhlContactId: vi.fn(), updateLead: vi.fn() }));
vi.mock("../agents/quarry/store", () => quarryStore);

const iris = vi.hoisted(() => ({ irisHandleInboundSms: vi.fn(async () => true) }));
vi.mock("../agents/iris/sms", () => iris);

const ember = vi.hoisted(() => ({
  emberHandleInboundMessage: vi.fn(async () => false),
  emberHandleStageUpdate: vi.fn(async () => {}),
  emberHandleTagUpdate: vi.fn(async () => {}),
  emberMarkInboundSeen: vi.fn(async () => {}),
}));
vi.mock("../agents/ember/webhooks", () => ember);

const db = vi.hoisted(() => ({ query: vi.fn(async () => []) }));
vi.mock("../shared/db", () => db);

const vapiWebhook = vi.hoisted(() => ({ postLiveTransferToSlack: vi.fn(async () => {}) }));
vi.mock("./vapi-webhook", () => vapiWebhook);

import { createGHLRouter } from "./ghl-webhook";
import { eventBus } from "../shared/events";
import { isClientRetired } from "../shared/retirement";
import { readFileSync } from "fs";
import { join } from "path";

/**
 * This router has no existing test coverage at all, and its handlers are
 * inline closures inside createGHLRouter() rather than exported functions
 * (unlike webhooks/vapi-webhook.ts) — extracting just the one new routing
 * branch (Iris-before-Ember on /message, see this file's own comment on
 * that route) via Express's own router stack, rather than pulling in a new
 * HTTP-testing dependency or refactoring the whole file, for one small
 * addition.
 */
function getRouteHandler(path: string, method: "post"): (req: any, res: any) => Promise<void> {
  const router = createGHLRouter();
  const layer = (router as any).stack.find((l: any) => l.route?.path === path && l.route?.methods?.[method]);
  if (!layer) throw new Error(`No ${method.toUpperCase()} ${path} route registered`);
  return layer.route.stack[0].handle;
}

function fakeRes() {
  return { status: vi.fn().mockReturnThis(), send: vi.fn() } as any;
}

beforeEach(() => vi.clearAllMocks());

describe("POST /message — routes a non-Quarry contact to Iris before Ember", () => {
  it("tries irisHandleInboundSms for an inbound SMS from a contact Quarry doesn't know", async () => {
    quarryStore.getLeadByGhlContactId.mockResolvedValue(null);
    const handler = getRouteHandler("/message", "post");

    await handler({ body: { contactId: "contact-1", body: "Looking to buy", type: "SMS", direction: "inbound" } }, fakeRes());

    expect(iris.irisHandleInboundSms).toHaveBeenCalledWith("contact-1", "Looking to buy");
  });

  it("never calls Iris for an email reply — Iris is SMS-only", async () => {
    quarryStore.getLeadByGhlContactId.mockResolvedValue(null);
    const handler = getRouteHandler("/message", "post");

    await handler({ body: { contactId: "contact-1", body: "Looking to buy", type: "EMAIL", direction: "inbound" } }, fakeRes());

    expect(iris.irisHandleInboundSms).not.toHaveBeenCalled();
  });

  it("never calls Iris when the contact IS a real Quarry prospect", async () => {
    quarryStore.getLeadByGhlContactId.mockResolvedValue({ id: "lead-1", clientId: "some-client", name: "Test Lead" });
    const handler = getRouteHandler("/message", "post");

    await handler({ body: { contactId: "contact-1", body: "yes", type: "SMS", direction: "inbound" } }, fakeRes());

    expect(iris.irisHandleInboundSms).not.toHaveBeenCalled();
  });
});

describe("POST /message — Ember fallback", () => {
  it("falls through to Ember when Iris doesn't own the contact", async () => {
    quarryStore.getLeadByGhlContactId.mockResolvedValue(null);
    iris.irisHandleInboundSms.mockResolvedValueOnce(false);
    await getRouteHandler("/message", "post")({ body: { contactId: "contact-1", body: "yes still looking", type: "SMS", direction: "inbound" } }, fakeRes());
    expect(ember.emberHandleInboundMessage).toHaveBeenCalledWith("contact-1", "yes still looking");
    expect(ember.emberMarkInboundSeen).not.toHaveBeenCalled();
  });

  it("marks the reply seen for Ember (so the poll won't re-answer it) when Iris handled it", async () => {
    quarryStore.getLeadByGhlContactId.mockResolvedValue(null);
    await getRouteHandler("/message", "post")({ body: { contactId: "contact-1", body: "5pm", type: "SMS", direction: "inbound" } }, fakeRes());
    expect(ember.emberMarkInboundSeen).toHaveBeenCalledWith("contact-1");
    expect(ember.emberHandleInboundMessage).not.toHaveBeenCalled();
  });
});

/**
 * Mark, 2026-10-07: the live-transfer automation's webhook step lets Iris
 * post transfers the team made by hand. The post itself is de-duplicated
 * inside postLiveTransferToSlack, so this route just hands it over.
 */
describe("POST /contact — LiveTransfer", () => {
  it("posts the transfer for the client that owns the GHL location", async () => {
    const handler = getRouteHandler("/contact", "post");

    await handler({ body: { customData: { type: "LiveTransfer", id: "contact-1", locationId: "t3ypFoQY6EC5IJfj2UYl" } } }, fakeRes());

    expect(vapiWebhook.postLiveTransferToSlack).toHaveBeenCalledWith("3-percent-east-coast", "contact-1");
  });

  it("does nothing for a location no client owns, or a missing contact id", async () => {
    const handler = getRouteHandler("/contact", "post");

    await handler({ body: { customData: { type: "LiveTransfer", id: "contact-1", locationId: "not-a-real-location" } } }, fakeRes());
    await handler({ body: { customData: { type: "LiveTransfer", locationId: "t3ypFoQY6EC5IJfj2UYl" } } }, fakeRes());

    expect(vapiWebhook.postLiveTransferToSlack).not.toHaveBeenCalled();
  });
});

describe("POST /contact — a client retired from EDEN OS (Mark and Jacob, 2026-12-01)", () => {
  // The real 3 Percent location id, read from its config the same way the route resolves it.
  const locationId = JSON.parse(readFileSync(join(process.cwd(), "config", "clients", "3-percent-east-coast.json"), "utf-8")).ghl.locationId;
  const newLead = () => ({ body: { customData: { type: "ContactCreate", id: "c-1", locationId, first_name: "Pat", phone: "+17095550100" } } });
  const captured = vi.fn();
  beforeEach(() => {
    eventBus.removeAllListeners("lead.captured");
    eventBus.on("lead.captured", captured);
  });

  it("takes a new lead while the client is active", async () => {
    await getRouteHandler("/contact", "post")(newLead(), fakeRes());
    expect(captured).toHaveBeenCalledTimes(1);
  });

  it("takes no new lead once the client is retired", async () => {
    vi.mocked(isClientRetired).mockImplementation((id: string) => id === "3-percent-east-coast");
    await getRouteHandler("/contact", "post")(newLead(), fakeRes());
    expect(captured).not.toHaveBeenCalled();
    vi.mocked(isClientRetired).mockReturnValue(false);
  });
});
