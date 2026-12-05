# M0 — Remote ADS Live Context Capability Probe

Status: NOT RUN. First engineering task.

## Goal

From desktop DSH, reach the engineer's existing ADS 2027 GUI on the EDA server over SSH and prove that a read-only query can distinguish the current design and selected components. Establish the DSH per-turn context injection seam. Do not implement the complete plugin yet.

## Environment

Use the user's configured SSH alias and actual GUI host, supplied locally; do not put either into public Git. Reuse an existing official ADS MCP deployment and credentials. Consult ai-eda-lab if available for read-only host/software discovery and product MCP configuration; its currently documented client list does not establish DSH support. Confirm server OS, ADS build, Python runtime and GUI process/session, desktop DSH version and actual plugin API. Ask the engineer to open a disposable schematic with distinguishable instances L1/L2 (or equivalent). Do not launch another ADS GUI just to make the probe pass.

## Work sequence

1. **Discover transport.** Inspect existing project-private MCP definitions and actual tool list/schema. Determine whether the official MCP is stdio, HTTP or another supported transport and how it attaches to a running GUI. Verify SSH host identity and reuse a trusted alias. Confirm that the tool execution reaches the intended running ADS process, not just a server-side Python interpreter. Keep protocol stdout clean. Record redacted commands.
2. **Inspect native documentation.** Use official ADS MCP documentation/search facilities if available; inspect installed ADS Python help and version-specific docs. Identify supported read-only APIs for workspace, active editor/design, selection, instance type/name and selected parameters. Do not guess symbol names. Record source references, exact API names and execution mode (in-process vs external).
3. **Probe the actual GUI.** Engineer manually opens two designs and selects objects; agent executes the smallest documented read-only query. Do not save, edit, switch windows or change selection programmatically. Record each expected vs observed value and actual GUI identity. If a query returns a default/first design rather than active design, fail the case.
4. **DSH seam.** Read installed DSH plugin docs/source for the pinned version. Identify how an extension can use the configured MCP and inject ephemeral context before the first model call of a user turn. Prove with a synthetic sentinel (no proprietary data), including one injection per turn and no accumulation across turns. Do not assume pre-step or prompt hooks have the desired semantics. Record API signatures and actual observed messages.
5. **Report and decide.** Save a sanitized capability table and minimal verified query script only if permitted. Keep raw output local. If GUI context is inaccessible through the official MCP, explain precisely what fails; propose the smallest in-process fallback and stop at that decision.

## Live test matrix

| ID | Engineer action | Expected result |
|---|---|---|
| A1 | ADS GUI open, existing workspace | Correct host/session/workspace identity |
| A2 | Open design A, select L1 | A and L1 |
| A3 | Select L2 instead | A and L2 |
| A4 | Select L1 and L2 | A and both instances |
| A5 | Deselect all | A and an explicitly empty selection |
| A6 | Switch to design B | B, not A |
| A7 | Click DSH / remote desktop loses OS focus | Last valid ADS editor selection still correctly resolved, or explicit unavailable |
| A8 | Stop tunnel / disconnect (only when safe) | Explicit disconnected or timeout, no stale snapshot |
| A9 | Multiple candidate ADS sessions, if available | Explicit binding or ambiguity error; no guess |
| D1 | Two user turns with synthetic markers | One correct current marker per turn, no stale or duplicated marker |
| D2 | Internal tool round and disabled injection | No repeated injection; disabled means none |

Mark cases PASS / FAIL / BLOCKED / NOT RUN. A7–A9 may be blocked by platform limits; A1–A6 and D1–D2 are required before claiming the main vertical slice is viable. Any missing required case must be disclosed.

## Report template

- Date; versions; transport; GUI attachment evidence (redacted).
- Capability: name, actual API/tool, documentation location, return type, limits, status.
- Test matrix: expected, observed, status, redacted evidence.
- DSH seam: exact hook/API and lifecycle; marker evidence; configuration scope.
- Security/privacy notes; remaining unknowns; next decision.
- No production write operations. Do not claim M0 passed until required tests pass.

Record sanitized findings in docs/ads-context-capabilities.md; real logs and host configuration stay ignored.
