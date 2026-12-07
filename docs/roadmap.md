# Roadmap

Status: **M0–M7D verified within their recorded test scopes (2026-12-06); v0.6.0 is the first stable trial baseline under Usage-Driven Development (UDD).** Fix concrete issues surfaced during real daily usage via focused branches/PRs rather than pre-building speculative feature roadmaps — see [UDD & multi-host Git workflow](udd-workflow.md). [Product vision](product-vision.md) defines the target UX, and broader extensions belong to post-M7 [Later Work](tasks/M7-interactive-design-simulation-loop.md).

| Milestone | Deliverable | Exit gate |
|---|---|---|
| M0 | [ADS live-context capability probe](tasks/M0-ads-live-context-probe.md) (**DONE**: [ADS report](reports/M0-ads-live-context.md), [DSH report](reports/M0-dsh-seam.md)) | Existing GUI identity, active schematic without selection, design switch, and bounded actual schematic-content reads proved with official MCP; DSH injection seam verified separately. Probe layout and selection independently; record blockers. |
| M1 | Minimal ADS provider and context core (**DONE**: [M1 report](reports/M1-ads-provider-context-core.md)) | Real remote active-design snapshot plus synthetic tests for no design, unknown/empty selection, timeout, ambiguous binding and disconnect |
| M2 | DSH plugin, capture on user submit (**DONE**: [M2 report](reports/M2-dsh-plugin.md), [real-DSH verification](reports/M3-context-panel-and-real-dsh.md); cloud LLM qualitative run left user-triggered for privacy) | With no selection, ask "Explain this circuit"; agent identifies the active schematic and reads actual connectivity/parameters as needed, then switch designs and repeat without rebinding. Follow a referenced child cell on demand without whole-workspace indexing or changing the active context. |
| M3 | Context panel, per-session enable toggle (**DONE**: [M3 report](reports/M3-context-panel-and-real-dsh.md)) | Compact current-view indicator matches injected snapshot, no session crossover or stale context |
| M4 | Layout context and inspection (**DONE**: [M4 report](reports/M4-layout-context-and-inspection.md)) | Open/switch to layout without selection, identify actual active layout and read bounded native layout data; explicitly gated by capability evidence |
| M5 | Approved action round trip (**DONE**: [M5 report](reports/M5-approved-action-round-trip.md)) | On disposable design only, verified enforcement for every enabled mutation route, preview exact target/change, explicit approval, revalidate and modify through official MCP, read back GUI result; rejection/stale-state/bypass tests pass. See [editing contract](approved-editing.md). |
| M6 | DDS result display context and inspection (**DONE**: [M6 report](reports/M6-dds-context-and-inspection.md)) | Detect active `.dds` window as a peer document, read live/saved `.dds` pages/plots/traces/markers/equations and bounded `.ds` dataset statistics/samples, and allow on-demand DDS/dataset reads from schematic/layout turns without changing active focus. |

| M7A | Approved execution hardening (**DONE**: [M7A report](reports/M7A-approved-execution-hardening.md)) | Verify plan-bound approval, design identity/state fingerprints, restricted tool surface, safe dispatch and uncertain-outcome reconciliation; no new write routes before this gate. |
| M7B | Result provenance and precise metrics (**DONE**: [M7B report](reports/M7B-result-provenance-and-metrics.md)) | Distinguish verified source vs candidate and matched vs stale/unknown data; bounded deterministic frequency/metric queries on a known fixture. |
| M7C | Single approved simulation action (**DONE**: [M7C report](reports/M7C-single-approved-simulation.md)) | Discover supported native APIs, then prove one explicit approved run on a disposable schematic with identifiable completion and dataset receipt; manual fallback is not a pass. |
| M7D | Real user workflow and productization (**DONE**: [M7D report](reports/M7D-real-world-ux-productization.md)) | Real model in DSH Web, original and modified circuit/results comparison, separate evidence and inference, documented install and resource/privacy limits. |

See [M7 task contract](tasks/M7-interactive-design-simulation-loop.md) for sequencing, acceptance matrix and non-goals.

Optional selected-object context can be added with M1/M2 if supported, but is not a prerequisite for design-level awareness. M0 is intentionally read-only. If active-editor identity or design-content access is inaccessible, document evidence and review a narrow in-process ADS provider before implementing one. Layout support is not claimed by schematic acceptance. DDS editing, continuous polling, Virtuoso, topology libraries and autonomous design orchestration are future work.

## Acceptance principles

- Real ADS and DSH evidence is required for live claims; fixtures prove logic only.
- No selection, manual design attachment, netlist export or typed design names required for normal schematic questions.
- Active view identity alone is not enough: the agent must retrieve actual design contents relevant to the question and answer from evidence.
- No extra LLM calls for context capture; one bounded context injection per user message.
- Target <= 500 tokens for routine L0 context; record measured size in installed client where possible. Rich content is read on demand.
- Fail explicitly on disconnect, timeout, wrong GUI session, no active design or ambiguous target; never use stale focus as current.
- Clearly distinguish live unsaved data from saved-only data; no unintended changes to real workspace or global client configuration.
- DSH and ADS stay independent windows. No manual context attachment or whole-workspace indexing required.
- No agent-initiated design mutation before explicit plan approval; fail closed if the enforcement boundary is not verified. Approval must not be mistaken for successful execution. Saving is separate.
