# Agent instructions

Read README.md, docs/product-vision.md, docs/architecture.md and docs/roadmap.md before implementing. M0–M7D have recorded acceptance reports in `docs/reports/` ([M7 contract](docs/tasks/M7-interactive-design-simulation-loop.md)). As of `v0.6.0`, the project is in Usage-Driven Development (solve concrete problems surfaced by real daily usage without pre-building speculative features; see [UDD & Git workflow](docs/udd-workflow.md)); broader extensions belong to post-M7 Later Work in `docs/roadmap.md`.

## Non-negotiable boundaries

- Desktop DSH; remote ADS 2027 GUI over SSH. Connect to the engineer's existing GUI session, not an unrelated headless process.
- Keep DSH and ADS as independent windows. Extend DSH through its native plugin mechanism; do not embed a chat UI in ADS or replace its editor.
- Design-first: the active schematic, layout or DDS is the active document. No selection or manual design attachment is required for ordinary design-level questions. Selection is optional, never the identity of the active design.
- For a design question, use native tools to read the actual view contents as needed. Identifying a library/cell/view alone is not circuit understanding. Never infer topology from the name or claim live unsaved content when only saved data was read.
- Inspect related cells/views within the bound workspace on demand; do not index or read the whole workspace by default, or silently cross into another workspace.
- Read-only questions and permitted native reads do not require edit approval. By default (`read-only` and `approved-only` action modes), any agent-initiated design mutation requires explicit approval of a bounded plan before execution, then target/state revalidation and read-back; saving and destructive actions require explicit scope, and cancellation, changed targets or changed plans invalidate approval. Do not rely on a system prompt as a write gate: in default protected modes, unrestricted Python/shell/MCP paths must not bypass it, and if enforcement is unverified, keep the project read-only. Exception for self-risk personal testing: only when the user explicitly opts in via project/session config (`allowDangerFullAccess: true`) AND selects DSH's `danger-full-access` permission preset in the live session, the dispatch gate may auto-allow `execute_python` and direct/unrestricted tools without prompting while keeping default protected modes fail-closed. Read [approved editing](docs/approved-editing.md).
- Reuse the official ADS MCP for execution and documentation. Reuse existing SSH aliases and environment configuration; integrate with ai-eda-lab where supported, without assuming DSH support or modifying its source.
- Never invent ADS Python API names, MCP tools, transport ports, DSH hooks or capability results. Inspect actual installed tools, versions and local documentation first; cite evidence in the task report.
- Read-only first for discovery. Use a disposable user-approved test workspace for any write or simulation experiment. M7A is a required gate before extending the write/action surface. Do not treat historical DDS data or a name-based match as evidence of the current circuit; label source and freshness separately. Never retry an uncertain mutation or simulation launch blindly. Keep a verified manual simulation fallback explicitly distinct from automated acceptance.
- Context capture is deterministic, not an LLM reasoning task. Keep automatic injection small (target <= 500 tokens), once per user turn. Preserve the captured design and optional selection even if focus changes later; revalidate before any mutation.
- Distinguish no active design, known empty selection, unknown selection, unavailable capability, disconnection and timeout. Never inject cached context as current. Do not cross-bind sessions or silently choose among multiple targets.
- Keep credentials, actual host aliases, paths, PDK/model content, real snapshots and logs private. Do not commit proprietary material or send it to an external model without authorization. Use synthetic fixtures.
- Use project/session-scoped settings; no global client configuration mutation without approval.
- Do not build a new AI client, EDA MCP server, SSH manager, design workflow engine, optimization engine, batch scheduler or RAG system. Prefer existing tools and internal helpers; preserve the small model-visible tool surface.
- Prefer a minimal verified vertical slice over abstractions. Schematic first; layout is a product target and separate capability gate. Work on a branch, submit a draft PR, document commands and results, and distinguish mock tests from real GUI acceptance.

## Completion reporting

Report the commit, tests actually run, observed capabilities, unresolved blockers, and the next smallest experiment. Never call a mock or a different ADS process live GUI validation.
