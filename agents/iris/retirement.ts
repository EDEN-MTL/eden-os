import { readFileSync } from "fs";
import { join } from "path";

/**
 * Retiring Iris from a client (Mark, 2026-12-01: "stop taking care of the account starting tomorrow, but do the last
 * report tomorrow, and no more — stop everything").
 *
 * One date in the client's config, `iris.retiredOn` ("YYYY-MM-DD", in the client's own timezone). From the START of that
 * day Iris places no calls, sends no texts, queues no leads and runs none of her watchers for that client. The one thing
 * that still runs on that day is her last report (the nightly lead review and the morning summary); from the day after,
 * nothing does. A date, not a switch someone has to remember to flip: it takes effect at local midnight whenever the
 * deploy landed, and removing the line brings her back.
 *
 * Reads the client file directly, not through loadIrisConfig: this is imported by the calling, texting and queueing
 * code, and loadIrisConfig lives in agents/iris/index.ts, which imports all of them.
 */

function readIrisSection(clientId: string): { retiredOn?: string; timezone?: string } | null {
  try {
    const raw = JSON.parse(readFileSync(join(process.cwd(), "config", "clients", `${clientId}.json`), "utf-8"));
    return raw?.iris ?? null;
  } catch {
    return null;
  }
}

/** The client's calendar day, as YYYY-MM-DD. */
function localDay(now: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

function retiredOnFor(clientId: string): { retiredOn: string; timeZone: string } | null {
  const iris = readIrisSection(clientId);
  const retiredOn = iris?.retiredOn;
  if (typeof retiredOn !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(retiredOn)) return null;
  return { retiredOn, timeZone: iris?.timezone || "America/St_Johns" };
}

/** True from the start of `iris.retiredOn` (client-local) onward: Iris must do nothing for this client. */
export function isIrisRetired(clientId: string, now: Date = new Date()): boolean {
  const r = retiredOnFor(clientId);
  return r !== null && localDay(now, r.timeZone) >= r.retiredOn;
}

/** True on the retirement day itself: the day of her last report. */
export function isFinalReportDay(clientId: string, now: Date = new Date()): boolean {
  const r = retiredOnFor(clientId);
  return r !== null && localDay(now, r.timeZone) === r.retiredOn;
}

/** The reports (nightly lead review, morning summary) run up to and including the retirement day, then stop. */
export function mayStillReport(clientId: string, now: Date = new Date()): boolean {
  const r = retiredOnFor(clientId);
  return r === null || localDay(now, r.timeZone) <= r.retiredOn;
}
