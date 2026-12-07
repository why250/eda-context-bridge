# Usage-Driven Development (UDD) & Multi-Host Git Workflow

As of `v0.6.0`, `eda-context-bridge` is in **Usage-Driven Development (UDD)**: keep `main` runnable for daily EDA work across both Linux and Windows remote ADS 2027 servers, and solve concrete issues surfaced by real usage through small, focused branches and PRs.

---

## 1. Core principle: one cross-platform `main`, local-only host config

- **Never keep a long-lived OS-specific branch** (such as a separate `windows` branch vs `main`). Linux and Windows ADS server support share the same codebase on `main`, selected at runtime (for example, `os.name == "nt"` Win32 `CreateToolhelp32Snapshot` / `GetForegroundWindow()` / `hpeesofsim.exe` vs Linux `/proc` / X11 `xprop` / `hpeesofsim`).
- **Keep every machine-specific setting untracked:** `.mcp.json` and `.local/` are gitignored.
  - Machine A (e.g., personal desktop -> Linux ADS server) keeps its Linux SSH alias, launch command, and PID in its own `.mcp.json` and `.local/`.
  - Machine B (e.g., work desktop -> Windows ADS server) keeps its Windows SSH alias, PowerShell `ads-mcp.exe` launch command, and PID in its own `.mcp.json` and `.local/`.
- Both machines synchronize strictly through `origin/main` without config conflicts when pulling or switching branches.

Tracked vs untracked boundary:

| Artifact | Git status | Purpose |
|---|---|---|
| `src/`, `tests/`, `schemas/`, `docs/`, `examples/` | Tracked | Cross-platform logic, synthetic tests, sanitized docs & templates |
| `.mcp.json` | Gitignored | Host-specific SSH alias, remote shell command, `ads-mcp` path |
| `.local/eda-context-binding.json` | Gitignored | Bound `serverName`, `sessionId` (ADS PID), `timeoutMs`, `actionMode` |
| `.local/eda-context.overlay.yml` | Gitignored | Local DSH `--patch` overlay (`workspaceRoot`, `serverName`, `sessionId`) |
| `.local/eda-context-sessions.json` | Gitignored | Per-chat context enable/disable toggles |
| `.local/eda-run-receipts.json` | Gitignored | Private M7B/M7C simulation provenance receipts |
| `.local/udd-notes.md` (optional) | Gitignored | Scratch notes for issues/ideas spotted during daily work |

---

## 2. Daily UDD loop

1. **Run daily EDA work from `main`:**
   ```powershell
   git checkout main
   git pull
   dsh web --patch .local\eda-context.overlay.yml
   ```
2. **Capture real friction without derailing active design work:**
   - Record concrete issues in `.local/udd-notes.md` or GitHub Issues (symptoms, tool/reason code, whether schematic/layout/DDS, Linux vs Windows server) rather than accumulating unrelated edits in the working tree.
3. **One concrete issue = one short-lived branch & PR:**
   - Branch from up-to-date `main`: `fix/<short-topic>` or `feat/<short-topic>`.
   - Implement the smallest verified slice + synthetic unit test coverage.
   - Verify with targeted unit tests (and real GUI check in a disposable workspace for ADS changes).
   - Merge back into `main` via PR (or Draft PR first), delete the short branch, and pull on the other machine:
     ```powershell
     git checkout main
     git pull
     ```

---

## 3. Pre-commit & corporate desktop checklist

Before running `git commit` or `git push` from a work machine:

1. **Privacy / sanitization check (`git diff`):**
   - Confirm zero real SSH host aliases, internal IPs, local/remote filesystem paths, PDK/model contents, real cell/library names, simulation logs, or screenshots appear in tracked files. Use synthetic placeholders (`<SSH_HOST_ALIAS>`, `Synth_lib`, `RC_TB`).
2. **Corporate endpoint encryption check:**
   - Confirm `git diff` shows plain UTF-8 source/JSON/Markdown with no endpoint-encryption wrapper headers (such as `%TSD-Header-###%`). If a file-read consumer reports an encryption-related failure, follow the authorized diagnosis workflow before transferring text.
3. **Test latency awareness on Windows desktops:**
   - Endpoint scanning can add significant per-process Python spawn latency (observed ~18–44 s per `python` spawn on one corporate Windows desktop), which can cause wall-clock-tight mock subprocess tests in `tests/m7c-simulation.test.mjs` (`0.8 s` / `1.0 s` mock waits) to time out locally without indicating a product logic bug.
   - During rapid UDD iteration, run the relevant `node --test tests/<suite>.test.mjs` files first, then run full `npm test` (or CI / faster host) before final merge and report any wall-clock harness failures explicitly.
