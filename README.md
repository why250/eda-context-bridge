# EDA Context Bridge

**The active EDA design is the AI agent's active document.**

Bring a VS Code / Cursor-like AI collaboration experience to existing EDA software. Engineers keep working in the native schematic or layout editor; a separate AI agent automatically understands which design they are working on, can inspect its actual contents on demand, and can use native EDA tools to assist with it.

## Confirmed product decisions

- **Two independent windows:** DSH Web is the AI conversation client; ADS remains the native engineering editor accessed through the engineer's existing remote GUI/display. No embedded ADS chat window or replacement EDA editor.
- **Active design first:** the current schematic/layout/DDS is the default document. The agent may inspect related cells and views in the bound workspace when the task requires them, without pre-indexing the whole workspace or asking for manual context attachments.
- **Read and propose, then approve and edit:** routine permitted reads need no per-object confirmation. An explicit engineer approval of the proposed changes is required before the agent modifies ADS; after approval, the agent performs the edits directly through the official MCP and verifies them in the existing design. No implicit save.

See [approved editing](docs/approved-editing.md) for the target interaction and enforcement contract.

## Intended experience

1. Open a schematic in ADS. No component selection, manual attachment, copied netlist or typed library/cell name is required.
2. Ask DSH: "Explain this circuit", "Check the bias network", or "How can we improve its bandwidth?"
3. The agent automatically receives the active design identity, then reads the actual circuit structure and relevant parameters through the official ADS MCP as needed. It distinguishes observed facts from inferred circuit function.
4. Switch to another schematic or layout and ask the next question. The context follows the active editor. Selecting a component, net or shape is an optional way to narrow attention, not a prerequisite.
5. Ask the agent to modify the design. Review its proposed changes in DSH, approve them, and watch the agent apply the edits directly in ADS. The agent checks the target before editing and reads back the actual result; saving remains a separate action.

This is the **target experience**, not a claim of implemented or tested features. See [Product vision](docs/product-vision.md) for concrete scenarios and acceptance.

## Next milestone

[M7 — Interactive Design & Simulation Loop](docs/tasks/M7-interactive-design-simulation-loop.md): **M7A** ([M7A report](docs/reports/M7A-approved-execution-hardening.md)), **M7B** ([M7B report](docs/reports/M7B-result-provenance-and-metrics.md)), and **M7C** ([M7C report](docs/reports/M7C-single-approved-simulation.md)) are **DONE**; next is **M7D** (real LLM interactive validation in DSH Web). The engineer stays in the native ADS GUI; no autonomous optimizer or batch scheduler is added.

## First implementation

- AI client: DeepSeek Harness (DSH) on the engineer's desktop.
- EDA: Keysight ADS 2027 GUI on a remote EDA server, reached over SSH.
- Actions and design reads: reuse the official ADS MCP and native APIs; do not build another general ADS MCP.
- Context: active design first, optional selection second. Capture a small, fresh snapshot before each user turn, read richer design data on demand.
- First vertical slice: schematic with no selection. Layout is part of the product target; probe its API independently and implement it after the schematic slice, subject to real capability evidence.

## Status

**M0** ([ADS report](docs/reports/M0-ads-live-context.md), [DSH report](docs/reports/M0-dsh-seam.md)), **M1** ([M1 report](docs/reports/M1-ads-provider-context-core.md)), **M2** ([M2 report](docs/reports/M2-dsh-plugin.md)), **M3** ([M2/M3 report](docs/reports/M3-context-panel-and-real-dsh.md)), **M4** ([M4 layout report](docs/reports/M4-layout-context-and-inspection.md)), **M5** ([M5 approved editing report](docs/reports/M5-approved-action-round-trip.md)), **M6** ([M6 DDS report](docs/reports/M6-dds-context-and-inspection.md)), **M7A** ([M7A hardening report](docs/reports/M7A-approved-execution-hardening.md)), **M7B** ([M7B provenance & metrics report](docs/reports/M7B-result-provenance-and-metrics.md)), and **M7C** ([M7C approved simulation report](docs/reports/M7C-single-approved-simulation.md)) are verified as of 2026-12-06: `src/context-core`, `src/provider-ads`, and `src/dsh-eda-context` support automatic active schematic, layout, and DDS result-display context capture, compact DSH Web session indicator/toggle, bounded schematic/layout/DDS/`.ds` dataset inspection with source/freshness provenance and deterministic 1-D AC/SP metrics, hardened human-approved atomic schematic parameter/`VAR` editing, and single-run human-approved `hpeesofsim` execution with verified `.ds` receipts against a live remote ADS 2027 GUI. See [approved editing](docs/approved-editing.md), [architecture](docs/architecture.md), [roadmap](docs/roadmap.md), and [capability ledger](docs/ads-context-capabilities.md).

The project is independent of a specific host inventory and proprietary PDK. Keep credentials, host aliases, proprietary design data and local connection settings out of Git. Future Virtuoso or other client adapters are possible, but not part of the first implementation.
