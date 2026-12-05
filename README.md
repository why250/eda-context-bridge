# EDA Context Bridge

**The active EDA design is the AI agent's active document.**

Bring a VS Code / Cursor-like AI collaboration experience to existing EDA software. Engineers keep working in the native schematic or layout editor; a separate AI agent automatically understands which design they are working on, can inspect its actual contents on demand, and can use native EDA tools to assist with it.

## Intended experience

1. Open a schematic in ADS. No component selection, manual attachment, copied netlist or typed library/cell name is required.
2. Ask DSH: "Explain this circuit", "Check the bias network", or "How can we improve its bandwidth?"
3. The agent automatically receives the active design identity, then reads the actual circuit structure and relevant parameters through the official ADS MCP as needed. It distinguishes observed facts from inferred circuit function.
4. Switch to another schematic or layout and ask the next question. The context follows the active editor. Selecting a component, net or shape is an optional way to narrow attention, not a prerequisite.
5. For approved changes, the agent uses native EDA operations on the intended design, checks the target again and verifies the result in the existing GUI.

This is the **target experience**, not a claim of implemented or tested features. See [Product vision](docs/product-vision.md) for concrete scenarios and acceptance.

## First implementation

- AI client: DeepSeek Harness (DSH) on the engineer's desktop.
- EDA: Keysight ADS 2027 GUI on a remote EDA server, reached over SSH.
- Actions and design reads: reuse the official ADS MCP and native APIs; do not build another general ADS MCP.
- Context: active design first, optional selection second. Capture a small, fresh snapshot before each user turn, read richer design data on demand.
- First vertical slice: schematic with no selection. Layout is part of the product target; probe its API independently and implement it after the schematic slice, subject to real capability evidence.

## Status

Initialization / capability discovery. No live ADS or DSH tests have been run. [M0](docs/tasks/M0-ads-live-context-probe.md) is the next task; [architecture](docs/architecture.md), [roadmap](docs/roadmap.md) and [capability ledger](docs/ads-context-capabilities.md) define the proposed approach.

The project is independent of a specific host inventory and proprietary PDK. Keep credentials, host aliases, proprietary design data and local connection settings out of Git. Future Virtuoso or other client adapters are possible, but not part of the first implementation.
