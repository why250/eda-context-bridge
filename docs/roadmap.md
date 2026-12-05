# Roadmap

All milestones are planned; none are claimed complete by this initialization.

| Milestone | Deliverable | Exit gate |
|---|---|---|
| M0 | [ADS live-context capability probe](tasks/M0-ads-live-context-probe.md) | Remote GUI identity, active workspace/design and selection proved with actual ADS MCP, or explicit blocker/fallback decision; DSH injection seam verified separately |
| M1 | Minimal ADS provider and context core | Real remote snapshot plus synthetic tests for timeout, empty selection, ambiguous binding and disconnect |
| M2 | DSH plugin, capture on user submit | Select L1 in remote GUI, ask "What does this component do?", agent identifies L1 without user typing its name; change selection to L2 and repeat |
| M3 | Context panel, per-session enable toggle | GUI status matches injected snapshot, no session crossover or stale context |
| M4 | Approved action round trip | On disposable design only, preview exact target, confirm, revalidate and modify through official MCP, read back GUI result |

M0 is intentionally read-only. M1–M4 must not proceed on invented API signatures. If active GUI selection is inaccessible, document evidence and review a narrow in-process ADS provider before implementing one. Virtuoso, DDS focus, continuous polling, topology libraries and autonomous design orchestration are future work, not initial scope.

## Acceptance principles

- Real ADS and DSH evidence is required for live claims; fixtures prove logic only.
- No extra LLM calls for context capture; one bounded context injection per user message.
- Target <= 500 tokens for routine L0 context; record measured size in installed client where possible.
- Fail explicitly on disconnect, timeout, wrong GUI session or ambiguous target; never use stale selection as current.
- No unintended changes to real workspace or global client configuration.
