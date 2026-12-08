# Improvement Plan (Post-v0.6.0 UDD)

Status: **Steps 1–7 complete in `v0.7.0` (2026-12-08, PR #20–#29)** — grounded in `v0.6.0` (`M0–M7D`), `AGENTS.md` non-negotiable boundaries, and open-source EDA/MCP ecosystem benchmarks. Remaining items are P3 UDD-gated exploratory work.

This plan follows [UDD & multi-host Git workflow](udd-workflow.md): keep `main` runnable for daily ADS 2027 work on both Linux and Windows servers, preserve the zero-dependency Node.js core and small model-visible tool surface, and land improvements as small, verified, single-topic PRs.

---

## Non-Negotiable Guardrails

- Do **not** build a duplicate general-purpose ADS MCP server, standalone AI client, optimization engine, batch scheduler, or RAG system.
- Keep L0 automatic context capture deterministic, text-only, and `<= 500` tokens.
- Keep default `read-only` and `approved-only` enforcement fail-closed; never claim rollback, live GUI reflection, or simulation validity without verified evidence.
- Clearly separate **offline-verifiable work** (synthetic unit tests, schema/AST/lint checks) from **live ADS 2027 GUI acceptance** (disposable workspace on a real ADS host).

---

## Prioritized Backlog

### P0 — Split `queries.mjs` Embedded Python + CI `ruff` Linting
- **Problem:** `src/provider-ads/queries.mjs` (~4,379 lines, ~173 KB) embeds 15 remote ADS Python query/helper blocks inside JS template literals, losing Python syntax highlighting, static linting, and clean diffs.
- **Scope:**
  - Extract helper and query templates into standalone `.py` files under `src/provider-ads/py/` loaded via `node:fs` (`readFileSync`) with zero new npm dependencies.
  - Preserve exact generated Python output parity across all `build*Query()` functions.
  - Add `ruff.toml` and `ruff check` to `.github/workflows/ci.yml` covering `src/provider-ads/py` and `probes/ads-context`.
- **Live ADS 2027 required?** **No** (100% verifiable offline via byte/behavior parity checks, `npm test`, Python probes, and `ruff check`).

### P1 — `npm run doctor` Environment & Deployment Diagnostics CLI
- **Inspiration:** `oaslananka/kicad-mcp-pro` (`setup`/`doctor`), `cottman99/ads-agent-bridge` (`doctor --probe`).
- **Problem:** Cross-platform setup spans SSH aliases, stdout banner cleanliness, `.mcp.json`, `.local/eda-context-binding.json`, DSH overlay `actionMode`/`ctx.tools.guard` wiring, and ADS 2027 PID discovery.
- **Scope:**
  - Add a zero-dependency CLI (`npm run doctor`) with two explicit modes:
    - **Offline mode (default):** validates `.mcp.json`, `.local/eda-context-binding.json`, DSH overlay consistency, and SSH config syntax without touching ADS.
    - **Live probe mode (`--live`):** verifies non-interactive SSH (`BatchMode=yes`), stdout purity (no shell banner pollution), `list_sessions`, and bound ADS PID reachability.
- **Live ADS 2027 required?** Offline checks and mocked unit tests: **No**; `--live` smoke test: **Yes (real SSH + ADS 2027 host)**.

### P1 — Server-Side Run Comparison (`ads_compare_runs`) on `RunReceiptStore`
- **Inspiration:** `oniondas/SpiceMCP` (server-owned experiment state), `cognitohazard/ltspice-mcp` (measurement recipes), `RFingAdam/mcp-ltspice-qucs` (RF design-intent metrics).
- **Problem:** In multi-turn RF tuning loops, relying on the LLM to remember earlier parameter values and recompute metric deltas across runs wastes tokens and risks arithmetic/attribution drift.
- **Scope:**
  - Extend `src/dsh-eda-context/receipt-store.mjs` to store compact parameter/metric summaries alongside existing provenance fields (`source_verified` / `freshness_matched`).
  - Provide deterministic comparison output (`ads_compare_runs`: parameter diff + Δmetrics under strictly identical sweep/unit/query signatures) without turning the bridge into a full optimization engine.
  - Optionally add concise RF preset recipes (insertion loss, return loss, group delay, stability factor) on top of the existing M7B 1-D AC/SP dataset engine.
- **Live ADS 2027 required?** Core `receipt-store` diff logic and unit tests: **No**; end-to-end multi-run verification in DSH + ADS: **Yes**.

### P2 — ADS 2027 Live Python API Signature Introspection (`ads_inspect_api`)
- **Inspiration:** `cottman99/ads-agent-bridge` (`sdk_docs.py` local same-version SDK symbol lookup).
- **Problem:** Even with official `ads-mcp`, models occasionally hallucinate ADS 2027 Python module/method signatures when writing specialized scripts (e.g., under `allowApprovedExecutePython`).
- **Scope:**
  - Add a thin, strictly read-only Python query in `src/provider-ads/py/` using built-in `inspect.signature`, `dir()`, and bounded `inspect.getdoc()` against allowlisted `keysight.ads.*` modules inside the live ADS 2027 session (zero offline index or external dependencies).
- **Live ADS 2027 required?** Python probe & mock tests: **No**; real ADS 2027 module verification: **Yes**.

### P2 — Deterministic RF / DDS / EM Python Helpers (`src/provider-ads/py/`)
- **Inspiration:** `cottman99/ads-agent-bridge` (`helpers.py`: Momentum EM `adsMomWrapper`, `inspect_citi`, native `.dds` plot generation).
- **Problem:** High-frequency RF workflows (reading Momentum CITI `.cti` outputs, generating/refreshing native `.dds` S21/S11 + Smith chart pages, or repeatable RF metric helpers) are error-prone when synthesized ad hoc by an LLM.
- **Scope:**
  - Incrementally add verified, bounded read/helper templates under `src/provider-ads/py/` driven by real daily UDD needs, keeping write/EM actions behind the existing M7A/M7C approval boundary.
- **Live ADS 2027 required?** **Yes** — verify each helper against a real disposable ADS 2027 workspace before enabling.

### P2 — Split `src/dsh-eda-context/index.mjs` by Responsibility
- **Problem:** `src/dsh-eda-context/index.mjs` (~1,749 lines) combines plugin lifecycle, L0 turn-locking, policy prompt text, and tool registrations.
- **Scope:** Behavior-preserving split into `policy.mjs`, `tools-read.mjs`, `tools-action.mjs`, and thin `index.mjs` wiring.
- **Live ADS 2027 required?** **No** (covered by M2–M7D unit/integration test suite).

### P2 — Honest Rollback (`ads_rollback_edit`) Contract
- **Inspiration:** `cottman99/ads-agent-bridge` (`eda.live_patch` / `eda.rollback` honest rollback modes).
- **Problem:** M5/M7A provides atomic `db.Transaction` writes and read-back, but no dedicated rollback path when a user wants to undo an approved edit.
- **Scope:**
  - Record pre-edit dirty state and canonical `sha256-canonical-schematic-v1` fingerprint in edit receipts.
  - Distinguish verified `revert_unsaved` (only when design was clean before the edit and post-edit fingerprint still matches) from `manual_undo` (pre-existing unsaved user edits present -> refuse destructive revert, instruct GUI `Ctrl+Z`).
- **Live ADS 2027 required?** **Yes** — must be verified on a real disposable ADS 2027 GUI workspace per `docs/approved-editing.md`.

### P3 — Exploratory / Later Work (UDD-Gated)
- **On-demand L2 visual snapshot** (inspired by `neka-nat/freecad-mcp` and `mixelpixx/KiCAD-MCP-Server`): strictly opt-in L2 layout/DDS image capture when text netlists/coordinates are insufficient; never injected at L0. Requires live ADS 2027 GUI verification.
- **Client-agnostic MCP transport & MCP Apps (`ui://`)** (inspired by `modelcontextprotocol/ext-apps` and `oaslananka/kicad-mcp-pro`): thin Streamable HTTP / stdio wrapper over `context-core` + `provider-ads` only if daily usage expands beyond DSH Web.

---

## Execution Order

| Step | Branch / PR | Offline-Ready? | Status |
|---|---|---|---|
| 1 | `refactor/split-queries-python-and-ci-ruff` | Yes | Done (PR #20) |
| 2 | `feat/doctor-cli` | Offline core yes; `--live` needs ADS 2027 | Done (PR #21–#24) |
| 3 | `feat/compare-runs-receipts` | Yes (unit tests) | Done (PR #25) |
| 4 | `feat/ads-api-introspection` | Offline mock yes; live ADS 2027 verify | Done (PR #26) |
| 5 | `refactor/split-dsh-index` | Yes | Done (PR #27) |
| 6 | `feat/rf-dds-em-helpers` | Needs live ADS 2027 GUI | Done (PR #28) |
| 7 | `feat/honest-rollback` | Needs live ADS 2027 GUI | Done (PR #29) |
