# M0 — Remote ADS Live Context Capability Probe

Status: **EXECUTED (2026-12-05)** — required schematic live-GUI checks (`A1`–`A6`, `A8`), optional probes (`A7`, `O1`, `L1`, `L2`, `H1`), and isolated DSH seam checks (`D1`, `D2`) passed; see [ADS live-context report](../reports/M0-ads-live-context.md) and [DSH seam report](../reports/M0-dsh-seam.md). First engineering task.

## Goal

From desktop DSH, reach the engineer's existing ADS 2027 GUI on the EDA server over SSH and prove that a read-only query can identify the active schematic **without selection** and inspect its actual circuit contents. Establish the DSH per-turn context injection seam. Independently investigate layout and optional selection. Do not implement the complete plugin yet.

## Environment

Use the user's configured SSH alias and actual GUI host, supplied locally; do not put either into public Git. Reuse an existing official ADS MCP deployment and credentials. Consult ai-eda-lab if available for read-only host/software discovery and product MCP configuration; its currently documented client list does not establish DSH support. Confirm server OS, ADS build, Python runtime and GUI process/session, desktop DSH version and actual plugin API. Ask the engineer to open two disposable schematics with intentionally different known structures (and a disposable layout if available). Do not launch another ADS GUI just to make the probe pass.

## Work sequence

1. **Discover transport.** Inspect existing project-private MCP definitions and actual tool list/schema. Determine supported official MCP transport and attachment to a running GUI. Verify SSH host identity and reuse a trusted alias. Confirm the execution reaches the intended ADS process, not just a server-side Python interpreter. Keep protocol stdout clean. Record redacted commands.
2. **Inspect native documentation.** Use actual ADS MCP documentation/search facilities and installed version-specific Python help. Identify supported read-only APIs for workspace, active editor/design, schematic instances, parameters, terminals, nets and connectivity; inspect optional selection and layout APIs separately. Determine whether each reads the live editor or saved database. Do not guess symbol names. Record sources, exact API names and execution mode.
3. **Probe the actual GUI.** Engineer manually opens and switches designs without selecting anything; agent executes the smallest documented read-only query. Read bounded circuit content for each design and compare with a known fixture. If permitted, have engineer make an unsaved change in the disposable design and verify whether native reads see it; no programmatic writes. Probe optional selections and layout as available. Do not save, edit, switch windows or change selection programmatically. If a query returns a default/first design rather than active design, fail the case.
4. **DSH seam.** Read installed DSH plugin docs/source for the pinned version. Identify how an extension can use the configured MCP and inject ephemeral context before the first model call of a user turn. Prove with synthetic sentinels (no proprietary data), including one injection per turn and no accumulation across turns. Do not assume pre-step or prompt hooks have the desired semantics. Record API signatures and actual observed messages.
5. **Related view probe (optional).** Inspect documented read-only methods to resolve a referenced child cell from a parent schematic without changing the active editor. Record supported scope/provenance. Note any documented DSH tool approval mechanism and gaps for M5; do not execute mutations or claim approval enforcement from documentation alone.
6. **Report and decide.** Save a sanitized capability table and minimal verified query script only if permitted. Keep raw output local. If active editor or content is inaccessible through the official MCP, explain exactly what fails; propose the smallest in-process fallback and stop at that decision.

## Live test matrix

| ID | Engineer action | Expected result | Gate |
|---|---|---|---|
| A1 | Existing ADS GUI and workspace | Correct host/session/workspace identity | Required |
| A2 | Open schematic A; nothing selected | A's exact active view; no selection needed | Required |
| A3 | Inspect A | Actual instances, relevant parameters and connectivity agree with known fixture | Required |
| A4 | Switch to distinct schematic B; nothing selected | B's active view and distinct bounded circuit contents, not A | Required |
| A5 | Click DSH / remote desktop loses OS focus | Correct last valid ADS editor, or explicit unavailable | Required for usable vertical slice |
| A6 | Close all design editors manually in disposable workspace | No active design, no stale view | Required |
| A7 | Engineer changes disposable schematic without saving | Determine live vs saved-only visibility; label limitation | Probe |
| A8 | Stop tunnel / disconnect (only when safe) | Explicit disconnected or timeout, no stale snapshot | Required |
| A9 | Multiple ADS sessions, if available | Explicit binding or ambiguity error; no guess | Probe |
| O1 | Select one / multiple / no objects | Correct optional selection, or explicit unavailable | Probe |
| L1 | Open layout without selection | Actual active layout identity, not schematic | Layout probe |
| L2 | Inspect layout | Determine native bounded layer, geometry, instance/net reads | Layout probe |
| H1 | Read a referenced child cell of a disposable schematic | Bounded child contents, original active editor remains unchanged | Probe |
| D1 | Two user turns with synthetic active-view markers | One correct current marker per turn, no stale or duplicated marker | Required |
| D2 | Internal tool round and disabled injection | No repeated injection; disabled means none | Required |

Mark PASS / FAIL / BLOCKED / NOT RUN. All required cases must pass before claiming M0 passed; a safe unavailable result for A5 establishes failure-handling, not successful focus awareness. Optional probes never block the schematic slice by themselves; report their limits. Full no-selection model interaction belongs to M2, not M0.

## Report template

- Date; versions; transport; GUI attachment evidence (redacted).
- Capability: name, actual API/tool, documentation location, return type, live/saved/unknown provenance, limits, status.
- Test matrix: expected, observed, status, redacted evidence.
- DSH seam: exact hook/API and lifecycle; marker evidence; configuration scope.
- Security/privacy notes; remaining unknowns; next decision.
- No production write operations. Do not claim M0 passed until required tests pass.

Record sanitized findings in docs/ads-context-capabilities.md; real logs and host configuration stay ignored.
