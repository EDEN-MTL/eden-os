# Forge (ads health) and Lens (reports) working notes

## Lens is paused (2026-12-22)

Mark: "lens must stop working now. there is no need to report in slack for now." `shared/lens-pause.ts` (`isLensPaused()`, true unless the env var `LENS_PAUSED=false`) switches off Lens's scheduled work for every client: the Monday and 1st-of-month Slack reports (`runLensReport`), the hourly appointment sync (`runAppointmentSync`) and the Lens half of the final report (`runFinalForgeLensReports`; Forge's still goes). Not touched: Forge, the GHL lead sync, the Lens dashboard (reads stored data only) and the Lens Slack persona. To bring Lens back set `LENS_PAUSED=false` on the Render API service and restart. Tests run with Lens on (`vitest.setup.ts`); `shared/lens-pause.test.ts` checks the real switch.

## Forge campaign health

`agents/forge/ads/health.ts` + Forge tool `get_campaign_health` give each campaign /
ad set a verdict: kill, refresh_creative, scale, watch, healthy, too_early.

- Targets per funnel (buyer/seller) live in `forge.health` in client config. Without a
  hand-set `targetCpl`, the target auto-calibrates to the account's own 60-day blended
  CPL — that's the current average, not a goal. Set `targetCpl` for a real goal.
- Kill = 2.5× target spent with 0 leads, or CPL ≥1.75× target. Scale = 3+ leads at
  ≤0.8× target, in +20% steps. CBO-aware; learning phase from `learning_stage_info`.
- `cplThreshold` drives the `auto-cpl-high` Slack alert.
- Scale also has to pass the last `recentDays` (default 3, `forge.health.recentDays`): if the longer window says
  scale but the recent days spent a target's worth of CPL with no leads, or at a CPL over target, the verdict is
  `watch` ("held back from scale") and the advice is to hold the budget. Found 2026-11-16 on 3-percent-east-coast:
  14-day CPL $31 (scale) while Nov 13-15 spent $129 for no leads right after the Nov 10 budget increase. An ad set
  under a campaign-held budget is judged on the campaign's recent days. The recent window counts leads only up to
  the last day with synced spend (`computeMetrics(..., {leadsThroughLastSpendDay: true})`): the saved spend stops
  at yesterday, and a lead from this morning had made 3 days read $129 / 3 leads when it was $129 / 0.
- Daily health digest: `runDailyForgeHealthReport`, 08:15 America/Toronto, forge bot →
  `LENS_OPS_CHANNEL` (internal), opt-in per client via `forge.health`. Format (`health-digest.ts`, cleaned
  2026-11-16 at Mark's request): items of one verdict are a tree (campaign > ad set > ad, each line only its own
  numbers), the instruction is said once per section, the launch date is on the line it dates, goals are one line
  per funnel at the bottom. Don't add a line that restates what a parent line already says.

## Lead attribution

GHL's Facebook Lead Ads sync stores `attributionSource.campaignId/adSetId/adId` on each
contact — but only the single-contact GET returns it (the LIST endpoint omits it, like
custom fields). `runLeadSync` runs hourly at :50 and re-uses a full record when
`dateUpdated` hasn't changed (`raw.fullRecord`).

- GHL merges repeat submitters, so it counts fewer leads than Meta.
  Forge uses `lead_count = max(GHL, Meta)`.
- Metrics must use the same window for leads and spend (an earlier bug counted all-time
  leads against windowed spend).
- CPL is not daily spend — easy to confuse when explaining numbers.

## Lens reports

Posted to `LENS_OPS_CHANNEL` (#eden-ads). Weekly on Mondays; monthly on the 1st,
08:00 Toronto, covering the previous month.

Funnel (`agents/lens/funnel.ts`, config `lens.funnel`): one line per stage — live
transferred, appointment booked, showed up, signed/closed — split buyer/seller by the
`buyer lead` / `seller lead` tags. A step matches on a tag **or** a pipeline column, and
a step's columns include every later column, because cards move on while tags stay.
Lens's lead count is GHL-attributed only, so it reads lower than Forge's.

## Lens reporting dashboard (`agents/lens/dashboard/`, `server/lens-api.ts`, `dashboards/eden-command-ui/src/lens/`)

Read-only, per client and period, behind `x-dashboard-key`. `metrics.ts` is the one place numbers are computed, so the
cards, charts, campaign table and attribution can't disagree. Rules that cost debugging time:

- A lead is "from ads" only with a real Meta campaign ID (confirmed). A typed label or a Facebook source with no ID is
  partial; nothing is unknown. Only confirmed leads count in ROAS, cost per deal and the campaign table, UNLESS the client's
  `lens.dashboard.allLeadsFromAds` is true (3%, Jacob 2026-10-28: "they all come from ads anyways"): then every lead,
  booked lead and closed deal counts in the cards, ROAS and cost per deal, and confirmed only says which can be placed on
  a campaign (the campaign table still shows the rest as one "not tied to a campaign" row).
- Per-client Lens config (all in `lens.dashboard`, see 3%'s notes for the why): `qualifiedStages` empty means qualified =
  everyone not in `unqualifiedStages`; `hiddenMetrics` leaves metric keys off the page and exports (3%: `roi`,
  `otherCosts` until other marketing costs are entered); `ghlDataStart` makes periods before it N/A, not zero (3%:
  2026-02-01, first lead in ad_leads is 2026-02-18).
- Closed deal = Deal Closed stage, dated by the opportunity's `lastStageChangeAt`. Appointment-to-sale is a cohort rate.
- Zero denominators and unconnected sources are N/A, never 0. A previous period that starts before our Meta history
  (`historyCovers`) shows N/A for ad metrics, not $0. GHL-side history has no such check yet: a previous period before
  the first synced lead reads 0.
- Revenue by campaign ranks only traceable campaigns; revenue with no campaign shows last and never wins "top campaign".
- Presets include last 90 days and this year because deals close months after the ad ran.
- Exports (`export-model.ts` builds one model, `csv.ts` and `PrintReport.tsx` render it): CSV is raw numbers rounded to 2
  decimals with a formula guard on typed text; the PDF is the browser's Save-as-PDF of a print-only light copy, landscape.
  Lead names are off by default (a report for a client is not a customer list); ledger rows read "Lead 1, Lead 2". The
  button is disabled while loading so a file never mixes one period's numbers with another's label.
- Failure states: `lensGet` times out at 30s (408) and reports a non-JSON reply as 502; `errors.ts` turns each status into
  a plain sentence and names which of the four requests failed; `reportProblem` refuses a payload the page cannot draw;
  `LensBoundary` catches render errors. When a reload fails the old numbers stay up, dimmed and labelled, and export is
  off. `freshness.ts` warns when the period runs past the last Meta day. Custom periods are checked before any request
  (`validate-period.ts`: real dates, start before end, at most 366 days, future dates warned). The server returns 400 for
  a repeated query option rather than quietly using the default.
- The lead sync (`syncLeads`, agents/forge/ads/attribution.ts) attaches a stage and deal value to each lead from the
  contact's opportunity. `listOpportunitiesPaginated` alone misses about a third of them (2026-10-29, 3%: 199 of 300
  returned, 99 of 301 leads had no stage, so Lens showed 4 closed deals / $21.5k against GHL's 5 / $36.5k, and
  appointments, attended and qualified counts were low too). The sync now also reads every stage with
  `listOpportunitiesInStage` (GHL's own cursor), the same fix Ember's scan already had. If a Lens number disagrees with
  the GHL pipeline view, first check `SELECT count(*) FROM ad_leads WHERE pipeline_stage IS NULL`: it should be near zero.


## Final report when a client is retired (2026-12-01)

A client with `retiredOn` (see "Retiring a client" in `iris.md`) is dropped from every Forge and Lens job from that day, so
the normal reports stop. Mark asked for one last report from each, **as a direct message to him and not in the ops
channel**: `shared/scheduler/final-report.ts`, run daily at 8:45 AM St. John's and a no-op except on the retirement day.
Recipient is `finalReport.dmUserId` in the client file; with none set nothing is sent (it never falls back to a channel).
Lens: spend, leads, cost per lead, closed, revenue, ROAS and the lead funnel over the whole time. Forge: spend, leads and
cost per lead by campaign type, and which campaigns are still delivering on Meta. Forge only ever flagged, it never paused
anything, so those keep spending until someone pauses them in Meta Ads Manager. Iris's last report is separate and posts
to her usual summary channel (`iris.dailySummary.channel`).
