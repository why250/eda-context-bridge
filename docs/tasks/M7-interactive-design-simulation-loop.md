# M7 — Interactive Design & Simulation Loop

Status: PLANNED / NOT RUN. Baseline: main at a451097 (M0–M6). Execute M7A first, then M7B, M7C, M7D as independently reviewable PRs. Do not represent this plan as implemented.

## 1. Product outcome

The active EDA document is the AI agent's active document. The engineer uses separate native ADS and DSH Web windows. Starting from the current DDS page or schematic, without selecting objects or manually exporting files, ask:

> Why does the gain fall at high frequency? Inspect the current results and relevant circuit, propose one change, and compare its effect after simulation.

The agent reads actual traces and relevant schematic hierarchy on demand, distinguishes measured/simulated evidence from hypotheses, reports whether results correspond to the inspected design, proposes a bounded parameter change, and waits for explicit approval. After a separately approved single simulation action, it verifies completion, finds the actual resulting dataset, and compares the same metrics under the same conditions. The engineer stays in control; no implicit save or automatic optimization iteration.

A normal read-only question should remain fast and require no approval. Selection remains optional. If source, revision or numeric evidence is unknown, state that and obtain only the necessary evidence; do not guess.

## 2. Baseline and non-goals

M0–M6 reports establish native ADS schematic/layout/DDS reads, turn-scoped L0 injection, DSH Web integration and a bounded approved schematic editing round trip in tested profiles. M6 reports user interactive DDS inspection. Much of the automated end-to-end evidence uses real ADS/DSH with a loopback model endpoint; it does not establish autonomous real-model engineering analysis.

Reuse official ADS MCP, existing SSH/project-local setup, native ADS APIs, existing plan store/provider/DSH approvals and narrow tools. Keep L0 <= 500 estimated tokens in normal use; do not attach full netlists, datasets, run logs or history. No new general-purpose MCP, LLM harness, cloud service, whole-workspace index, batch/cluster scheduler, optimizer, topology synthesis, layout or DDS editing, Virtuoso adaptation, or new GUI editor in M7. Integrate ai-eda-lab/HarnessAMS only if an actual dependency is demonstrated; do not duplicate their responsibilities.

## M7A — Approved execution hardening (required first)

Source-review findings from M5/M6 baseline are hypotheses to reproduce, not confirmed incidents.

- **A1: State and identity.** Current edit revalidation uses instance/net counts and exact target values. Counts alone do not detect rewiring or same-name replacement. Verify stable session/process identity and workspace identity (not basename alone), target master/instance identity, relevant connectivity/parameters/VARs and relevant dirty state. Bind deterministic revision/fingerprint or equivalent verified preconditions to the exact plan, including save-only plans. Detect same-count rewiring, replaced instance, unrelated changes relevant to saving, and stale state. Prefer documented native revision APIs if available; otherwise define a canonical bounded fingerprint and coverage explicitly. If adequate state cannot be captured, block the action. Keep fingerprints/evidence private; do not require flattening the whole workspace.
- **A2: Approval enforcement.** Inventory actual DSH tool registry, project-local configuration, scripts, shell/SSH/file/network capabilities, alternate MCP calls and Web approval endpoints. The existing tool-name/command regex is not a complete security boundary. Establish a narrowly restricted supported action-enabled profile, preferably native DSH permission controls and fixed internal provider calls; disable or isolate unmediated mutation and programmatic approval paths. Verify authenticated session ownership and human decision provenance for Web approvals, not just same-origin/CSRF checks. Test reject, forged/replayed/cross-session plan, supersession, expiry or changed state, concurrent consumption, and attempts through enabled alternative routes. Do not make arbitrary-code classification a security mechanism. If enforceability is not demonstrated, remain read-only.
- **A3: Dispatch and unknown outcomes.** Select the installed DSH tool-call contract before a side-effecting request (version or verified harmless probe); never fall back from batch to single-call after an ambiguous dispatched mutation. Check provider timeouts, abort, disconnect, save failure after commit, read-back failure and plan-store state cleanup. A timeout is not proof that nothing changed. Represent executing/applied/rejected/invalidated/failed-no-change/unknown or partial outcome distinctly; reconcile using independent read-only evidence before another action. Do not blindly retry, roll back, or save. Test with fault injection where server commits before the response is lost. Verify no second dispatch. Ensure session binding changes invalidate plans.
- **Exit:** Regression suites and actual supported DSH/ADS profile checks pass on a disposable design; document coverage, residual limits and blocked routes. No additional model-visible write actions until exit. A security claim is limited to the tested profile, not OS sandboxing.

## M7B — Result provenance and precise engineering queries

### B1. Source and freshness are separate

The existing M6 source_design inference matches the default dataset or DDS basename to a unique open cell. This can be a useful candidate, but uniqueness does not establish source. Label name-derived associations as candidates, include evidence method, allow none/ambiguous, never promote to authoritative source without evidence. Distinguish the current active document, a candidate source schematic and a verified simulation input. Capture authoritative native metadata if available; for future agent-run simulations persist a private run receipt linking exact simulation input identity, input fingerprint/coverage, relevant settings (analysis/sweep/model references as allowed), timestamps, run status, and dataset identity/version. Include hierarchical dependencies where relevant, or mark coverage incomplete. File name, mtime, dirty flag and current schematic values alone cannot prove result provenance. A DDS may contain multiple traces/datasets or derived expressions; track source at the relevant trace/block level when possible.

Use explicit states such as source_verified/source_candidate/source_unknown and freshness_matched/stale/unknown (names illustrative, not a mandated new public schema). For historical datasets without evidence, permit read-only numerical analysis but do not imply they reflect current edits. A run receipt is not proof of freshness after the input changes. Revalidate dataset identity, run success and relevant input state before comparison; a manually run simulation without sufficient evidence remains unknown.

### B2. Deterministic, bounded numerical inspection

Extend existing DDS/dataset tools or small internal helpers rather than exposing one tool per metric. Inspect real API capabilities before choosing parameters. Start with one 1-D AC or SP frequency sweep: explicit block/trace, variables, units, sweep condition and frequency range, exact sample lookup or documented interpolation, peak/min/max with coordinates, reference gain, first relevant -3 dB crossing (or explicit no/ambiguous crossing), optional S11/S21 dB at specified frequencies. Treat amplitude vs power definitions correctly; don't convert an already-dB trace again. Preserve complex data; no extrapolation by default. Multi-dimensional sweeps require explicit condition/grouping or an ambiguity result. Report method, units, reference, interpolation and domain/limits. A coarse uniform sample is a preview, not evidence of an exact peak or crossing.

Bound server-side work as well as model output: default summary first, row/column/block/point/scan and time limits, no unbounded full DataFrame materialization where avoidable. If installed API only supports materialization, measure safe limits, reject oversized/unknown workloads conservatively, and document limitation. Limit response bytes; avoid long arrays in LLM context. Handle NaN/Inf, no data, unsorted/duplicate frequency, multiple crossings, unsupported types and truncation explicitly.

**Exit:** compare against known analytical or full-resolution numerical reference and ADS DDS marker/equation values on a non-proprietary fixture. Verify old dataset after edit, same-name mismatch, ambiguous candidate, multiple sweep conditions, narrow peak/crossing, invalid values, and bounded large-data behavior. No claimed exactness from downsampled data. DDS focus platform limitations (Linux /proc + X11 in tested deployment) documented; unsupported capture reports unavailable rather than silently choosing a different design.

## M7C — Single approved simulation run (after A/B)

### C0: Read-only capability probe

Use installed ADS 2027 official MCP documentation and actual APIs to identify whether and how a single simulation can be run against the bound schematic, including testbench/analysis identity, live-unsaved vs saved semantics, working/output directory, licensing/resources, completion/error status, dataset identity, cancellation and GUI interaction. Do not assume APIs, launch an unrelated GUI, bypass the approval gate via shell, or silently save. Record exact versions, source locations and observed results. Prefer native ADS tools/API; no new general-purpose server. If native controlled execution is unsupported, report BLOCKED and provide a clearly labeled manual engineer-run workflow for read-only analysis; that does not pass automated C1.

### C1: Minimal action

Only after A/B exit and C0 evidence, add the smallest typed proposal/execution interface needed for one simulation (reuse approval machinery and existing tools where sensible). Preview bound session/workspace and exact testbench/view, input state/fingerprint, analysis/sweep and output target, side effects, resource limit, overwrite policy and whether a save is required. Obtain explicit approval for the run, distinct from approval for circuit edits or saving. If simulator consumes saved state only, explain and require a separate explicit save decision or stop. Use a unique output identifier where the native API permits; never infer completion from file presence or overwrite a prior dataset without explicit permission.

Bind approval to the input/config/output plan, revalidate immediately before dispatch; allow only one bounded run at a time in the tested session. Start via verified native interface, report started/running/completed/failed/cancelled/unknown accurately. Do not equate tool return, process launch or existing dataset with success. Handle timeout/transport loss without duplicate launch; verify state before further action. If asynchronous status is necessary, use an explicit bounded native job/status mechanism rather than building a scheduler. On successful run record the actual dataset and relevant metadata/receipt privately, verify readable result and preserve prior baseline. Cancellation only when supported and within approved scope.

**Exit:** disposable real ADS run with verified input/analysis, real completion, distinct dataset or defensible version association, B2 metrics, rejection and stale-plan/no-launch cases, failure/unknown outcome handling, no implicit save or unintended overwrite. A manual run may validate B/D analysis but not automated C1.

## M7D — Real-world user experience and productization

Use a non-proprietary fixture such as a simple RC LPF with known -3 dB bandwidth or amplifier with well-defined AC/SP sweep; choose one based on actual installed native capabilities. Run against real DSH Web and a user-authorized real LLM (not a scripted loopback responder); never send company data without authorization. A local real model is acceptable. Keep raw logs private and record sanitized evidence. No need for screenshots of proprietary designs.

1. Open baseline DDS, no selection; ask the model to analyze the result and corresponding schematic. Resolve candidate vs verified source, inspect related cell if relevant.
2. Record baseline metric using B2 under stated conditions. Ask for one small change. The model proposes concrete parameter and engineering rationale; user approves. Verify actual ADS GUI read-back.
3. Show previous results as stale/unknown, not updated. Approve a single run separately, obtain result receipt and new metric. Compare before/after with identical metric definition, units, sweep conditions and data provenance; if noncomparable, say so. The engineer can reject or stop at any step.
4. Switch schematic/layout/DDS in the same DSH session; verify automatic focus and per-session context. Record tool calls, L0 size, output size, observed capture/response timings and approvals; distinguish native facts, computed metrics and model inferences. Confirm no duplicated context within a turn and document historical frozen context limits.
5. Provide reproducible installation/upgrade/disable instructions: tested DSH/ADS/MCP versions, Linux/X11 and SSH assumptions, project-local overlay/binding example, read-only vs action-enabled profile and safe setup, reconnect troubleshooting, privacy and resource limits, known limitations. Update package version/description and changelog for a reviewed release; do not publish automatically.

### Acceptance matrix and evidence

| ID | Gate | Required observed result |
|---|---|---|
| A1 | Same-count rewire / replaced instance / stale save | No mutation; fresh preview required |
| A2 | Reject/replay/cross-session/alternate route | Denied in actual supported profile |
| A3 | Response lost after dispatch | Unknown/reconciled; no duplicate action |
| B1 | Historical or misleading same-name DDS | Candidate/unknown or stale; not verified current |
| B2 | Known reference, narrow crossing and multi-sweep | Correct metric/method/condition or explicit ambiguity |
| B3 | Oversized/invalid data | Bounded response and resource policy; no false exact result |
| C1 | Approved native run | Actual completion + new attributable dataset |
| C2 | Reject, stale target, failure or timeout | No unapproved launch/overwrite/retry; truthful state |
| D1 | Real model with no selection | Correct actual circuit/results interpretation |
| D2 | Approved edit -> run -> compare | Evidence-backed before/after in actual DSH Web/ADS |
| D3 | Fresh setup/disable | Another engineer can follow docs in tested environment |

Record PASS / FAIL / BLOCKED / NOT RUN separately, exact commands, versions, tool schemas, sanitized receipts, relevant code/tests, limitations and PR links in milestone reports. Automated synthetic tests are not live GUI evidence; scripted loopback is not real model reasoning. Do not mark M7 complete while a required gate is blocked. Each substage should be reviewed before the next; prefer small commits and extend the existing tests. No changes to a production design or global tool configuration.

## Later work

After the interactive loop is demonstrated, prioritize from actual engineering usage: additional analysis metrics, richer run provenance, layout inspection, or Virtuoso adapter. Keep autonomous batch optimization and project-level design workflows outside this milestone.
