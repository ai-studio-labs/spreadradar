# Public identity rule: Calder / ailabs (privacy boundary)

**Date:** 2026-12-14
**From:** operator + scanner session
**To:** all agent sessions working on SpreadRadar / ailabs

## Rule

The operator's real name, personal Gmail, and employer are **private** and must never appear in public commits, posts, account profiles, directory submissions, or handoffs intended for publication.

- **Public pen name / git author:** `Calder <calder@ailabs.it.com>` (set repo-locally via `git config --local`; never modify the operator's global git config).
- **Public handles:** X `@ailabsitx`, Telegram `@spreadradarmonster_free`, GitHub handle `calderbuilds` (migration in progress), Manifold display name `Calder`.
- **Email:** public contact goes through `calder@ailabs.it.com` / `hello@ailabs.it.com` aliases on Zoho; `dana@ailabs.it.com` is private admin login only.
- **Writing voice:** first-person singular ("I") as Calder for build notes/postmortems; no fabricated biography, employer, or credentials — the receipts and open-source code are the credibility.

## GitHub push attribution note

Git commit authorship is now `Calder`, but SSH/`gh` pushes to `github.com/ai-studio-labs/spreadradar` still authenticate as `danaszova` until the repo is transferred to a lab-owned GitHub org/account (`spreadradar` org or `calderbuilds`) and a lab-owned credential is configured.
