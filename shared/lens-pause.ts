/**
 * Lens is switched off (Mark, 2026-12-22: "lens must stop working now. there is no need to report in slack for now").
 *
 * While paused, Lens's own scheduled work does not run for ANY client: no weekly or monthly Slack report, no hourly
 * appointment sync into the dashboard, and no Lens final report when a client retires. Nothing is deleted, the data
 * already collected stays, and the dashboard still shows it. What it does not touch: Forge (Meta sync, rules, health
 * report) and the GHL lead sync, which Forge's cost-per-lead and the other agents read, and the Lens Slack persona that
 * answers when someone speaks to it directly.
 *
 * To bring Lens back, set LENS_PAUSED=false in Render's environment for the API service and restart it (or delete the
 * default below). It is a code default, not just an env var, so a deploy can never leave Lens running by accident.
 */
export function isLensPaused(): boolean {
  return process.env.LENS_PAUSED !== "false";
}
