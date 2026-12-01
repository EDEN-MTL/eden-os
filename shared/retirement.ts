import { readFileSync } from "fs";
import { join } from "path";

/**
 * Retiring a client from EDEN OS (Mark, 2026-12-01: Iris stops taking care of 3 Percent East Coast from tomorrow with one
 * last report; Jacob the same day: "then remove them from the EDEN OS system"; Mark chose to switch everything off and
 * keep the data).
 *
 * One date in the client's config, `retiredOn` ("YYYY-MM-DD", in the client's own timezone; `iris.retiredOn` is still read
 * for a client that only retires Iris). From the START of that day no agent works the client: Iris places no calls and
 * sends no texts, Ember sends none, Forge and Lens stop syncing and reporting, Scout takes no new leads. The one thing that
 * still runs on that day is Iris's last report (the nightly lead review and the morning summary); from the day after,
 * nothing does. A date, not a switch someone has to remember to flip: it takes effect at local midnight whenever the
 * deploy landed. Nothing is deleted, and removing the line brings the client back.
 *
 * Reads the client file directly, not through each agent's own loader: it is imported by the calling, texting and
 * scheduling code those loaders sit beside.
 */

function readClientFile(clientId: string): { retiredOn?: string; finalReportOn?: string; iris?: { retiredOn?: string; timezone?: string } } | null {
  try {
    return JSON.parse(readFileSync(join(process.cwd(), "config", "clients", `${clientId}.json`), "utf-8"));
  } catch {
    return null;
  }
}

/** The client's calendar day, as YYYY-MM-DD. */
function localDay(now: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;

function retiredOnFor(clientId: string): { retiredOn: string; finalReportOn: string; timeZone: string } | null {
  const raw = readClientFile(clientId);
  const retiredOn = raw?.retiredOn ?? raw?.iris?.retiredOn;
  if (typeof retiredOn !== "string" || !DAY.test(retiredOn)) return null;
  // `finalReportOn` (optional) is the one day the last reports may still run, when that is later than the day the work
  // stops. Mark, 2026-12-01 evening: "stop now" for 3 Percent, while Iris's, Forge's and Lens's last reports stay on
  // 2026-12-02. With no such line the last reports are on the retirement day itself, as before.
  const finalReportOn = typeof raw?.finalReportOn === "string" && DAY.test(raw.finalReportOn) && raw.finalReportOn >= retiredOn ? raw.finalReportOn : retiredOn;
  return { retiredOn, finalReportOn, timeZone: raw?.iris?.timezone || "America/St_Johns" };
}

/** True from the start of `retiredOn` (client-local) onward: no agent may do anything for this client. */
export function isClientRetired(clientId: string, now: Date = new Date()): boolean {
  const r = retiredOnFor(clientId);
  return r !== null && localDay(now, r.timeZone) >= r.retiredOn;
}

/** True on the day of the last reports (`finalReportOn`, else the retirement day itself). */
export function isFinalReportDay(clientId: string, now: Date = new Date()): boolean {
  const r = retiredOnFor(clientId);
  return r !== null && localDay(now, r.timeZone) === r.finalReportOn;
}

/** The reports (nightly lead review, morning summary) run up to and including the last-report day, then stop. */
export function mayStillReport(clientId: string, now: Date = new Date()): boolean {
  const r = retiredOnFor(clientId);
  return r === null || localDay(now, r.timeZone) <= r.finalReportOn;
}
