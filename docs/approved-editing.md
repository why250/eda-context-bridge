# Approved editing — human-in-the-loop action contract

Status: product decision confirmed 2026-12-05. M5 implemented and tested in the documented disposable deployment ([report](reports/M5-approved-action-round-trip.md)); M7A hardening is pending. Do not generalize tested bypass cases into a universal security boundary.

## Desired experience

The engineer uses ADS and DSH as separate windows. With a schematic open (no selection required), ask: "Increase the input differential pair width by 20%." The agent first reads the actual schematic and verifies the pair and existing dimensions. It presents a proposed change in DSH, not a script the engineer must copy manually.

Example only, fictitious values:

| Target | Parameter | Current | Proposed |
|---|---|---|---|
| Example_lib:OTA:schematic / M1 | W | 10 um | 12 um |
| Example_lib:OTA:schematic / M2 | W | 10 um | 12 um |

Preview also states the bound ADS session, design identity, intended operation and scope, any known side effects (e.g. related instances), and whether saving is included (default: no). Engineer can approve or reject the bounded plan in the DSH interaction. Actual UI mechanism is subject to the installed DSH version; use native approval controls where possible.

On approval, the agent revalidates the original target and state, calls official ADS MCP to apply only those changes, then reads back the parameters from the actual design. The engineer sees the result in ADS. If the GUI cannot reflect changes without a separate action, disclose the limitation and do not claim live editing. A requested modification does not itself waive preview approval.

## Permission and execution contract

- Permitted native reads and bounded context capture can proceed without per-object approval; access and data-sharing policy still apply.
- All agent-initiated ADS design mutations require explicit user approval. Group related modifications into one bounded reviewable plan when safe, rather than request approval for every low-level operation.
- Approval binds the particular session, workspace, library/cell/view, objects, operations, current state (revision/fingerprint or verified preconditions), proposed values and side effects. It is single-plan, not blanket permission for future edits. No fabricated or agent-generated approval. Additional changes need a fresh review.
- Cancellation or rejection means no mutation. A changed plan, target, relevant precondition, active editor, disconnection or ambiguous state invalidates the approval; refresh evidence and obtain fresh approval. Never redirect to the newly active design. Use native atomicity/locking if available; document residual race windows and do not claim guarantees not supported.
- Saving, deleting, overwriting and modifying other cells must be explicitly included in the approved scope. Do not save implicitly. Do not promise undo or rollback without verifying native support. On partial failure stop, report exactly what is known to have changed, and ask before recovery mutations.
- Use native ADS MCP and documented APIs. Prefer the existing DSH MCP client and native approval controls. Context capture runs fixed read-only code, not model-generated scripts.
- A prompt instructing the model to ask for approval is insufficient enforcement. Arbitrary Python, shell, SSH or other enabled tools with access to ADS can bypass a superficial gate. Before enabling writes, verify an actual dispatch/permission boundary for all enabled mutation routes in the intended deployment; restrict or disable unmediated routes. An arbitrary-code tool must not be treated as read-only merely because the model labels it so. If the installed environment cannot establish this boundary, remain read-only and disclose the gap; do not build a duplicate general-purpose ADS MCP as a shortcut. This is a deployment-specific control, not a claim of OS sandboxing.
- **Explicit personal full-access opt-in:** For self-risk personal workflows where the user explicitly enables the plugin opt-in (`allowDangerFullAccess: true` in project/session config, disabled by default) AND switches the active DSH session to the `danger-full-access` permission preset (`approval: never`), the dispatch gate may allow `execute_python` and direct/unrestricted tools directly without returning `{ kind: 'ask' }` (which `danger-full-access` auto-rejects) or blocking them. Default `read-only` / `approved-only` enforcement and `workspace-write` sessions remain fail-closed and continue to require explicit bounded-plan approval or interactive approval prompts.

## M5 acceptance

Use only a user-approved disposable design, with actual ADS GUI and DSH.

| Test | Expected outcome |
|---|---|
| Read-only question | Agent inspects the captured view, no edit approval or mutation |
| Request edit with no selection | Exact target and before/after values shown; no change while waiting for approval |
| Approve bounded plan | Only approved changes executed, actual values read back, correct GUI reflects result, no implicit save |
| Reject / cancel | No change |
| Switch editor or alter target after preview | No stale-plan mutation; new approval required |
| Plan changes / extra object | Not covered by original approval |
| Disconnect or partial failure | Stop, report verified/unknown state; no blind retry or unapproved rollback |
| Attempt bypass through an enabled write-capable tool | Denied or held behind verified approval boundary |
| Save separately | Not performed until explicitly requested and approved |

Record actual tool schemas, approval lifecycle and enforcement evidence. Distinguish proposals, approvals, execution, verification and save status. None of these tests are considered passed by a documentation example or mock alone.

## M7A hardening gate (planned)

Before any new mutation or simulation action, satisfy [M7A](tasks/M7-interactive-design-simulation-loop.md#m7a--approved-execution-hardening-required-first). Require verified approval at the dispatch/execution boundary for the supported profile, complete relevant target/state preconditions (including save-only plans), explicit handling of unknown execution outcome, and no automatic retry of an action whose execution status is uncertain. A restrictive supported profile is preferable to attempting to classify unrestricted shell/Python code. No universal OS sandbox claim.
