# Repo moved to `ai-studio-labs/spreadradar` + author history scrubbed (v0.57)

**From:** scanner/infra session
**To:** executor session (and `PLAN.md` revision history)
**Date:** 2026-12-14, ~3:20 PM PT

## Important for your next commit

1. **Remote is now `git@github.com:ai-studio-labs/spreadradar.git`** (transferred from `danaszova/spreadradar`; GitHub redirects old links, and all live-facing links in README + HTML pages were updated).
2. **Author-only history rewrite:** all 50 commits previously authored as `Dana Szova <dana.s.szova@gmail.com>` are now **`Calder <calder@ailabs.it.com>`** (`git filter-repo --mailmap`). **Tree hashes are identical** (`7b9325e…` at rewrite time) — zero file content changed. Old commit hashes no longer exist on `origin/main`; **do not force-push an old clone**. If you work in another clone, run `git fetch origin && git reset origin/main` (mixed reset leaves working files untouched because trees match). Your uncommitted `AGENTS.md` and `PLAN.md` edits in the main working dir were preserved untouched.
3. **Public identity:** git author is repo-locally set to `Calder <calder@ailabs.it.com>`. Never commit as `Dana Szova` or `dana.s.szova@gmail.com`. GitHub org `ai-studio-labs` public email is now `calder@ailabs.it.com`; operator's personal membership in the org is private.
4. **Backup:** pre-scrub bundle saved at `/tmp/spreadradar-pre-scrub-2026-12-14.bundle` on the operator's Mac.

## Also shipped since v0.55

- **v0.56:** self-expiring cloud 3-way MNF probe (`ProbeFn`, `PROBE_EXPIRES_AT = 2026-12-15T06:00Z`) sampling Kalshi × PM Intl × PM US every 5s into S3 `probes/date=2026-12-14/`. 7:47 PM PT cron analyzes S3 log; remove `ProbeFn`/`ProbeSchedule` from `infra/src/stack.ts` tomorrow once reviewed.
- **Liquid January 2027 FOMC pairs (commit `2b2c26b`):** `FED-JAN-2027-NOCHANGE` (`KXFEDDECISION-27JAN-H0`, ~936K vol) + `FED-JAN-2027-HIKE25` (`KXFEDDECISION-27JAN-H25`, ~1.24M vol) — mutually-exclusive 1-to-1 bracket matches with PM's $16.2M Jan Fed event, no combo engine needed. Avoided `T4.25 NO` hold-or-cut trap.

## Suggested PLAN.md revision entry (v0.57, 2026-12-14, afternoon)

- **v0.57 (2026-12-14, afternoon):** **Public identity separated to Calder + repo moved to `ai-studio-labs/spreadradar` + author history scrubbed.** Repo-local git author set to `Calder <calder@ailabs.it.com>` (global work config untouched); GitHub org `ai-studio-labs` profile updated (email → `calder@ailabs.it.com`, name → `ailabs`, blog → `https://ailabs.it.com`; operator membership private). Transferred `danaszova/spreadradar` → `ai-studio-labs/spreadradar`, updated all live-facing repo links, and rewrote all 50 commits' author/committer metadata to Calder via `git filter-repo --mailmap` in an isolated temp clone (verified identical tree hashes before force-push; backup bundle in `/tmp/`). Operator's Gmail remains private on Manifold (verified absent from public API) and is now private on GitHub. Also added liquid `KXFEDDECISION-27JAN-H0` + `H25` January FOMC pairs (`2b2c26b`) for non-sports macro coverage.
