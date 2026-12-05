# EDA Context Bridge

Live EDA context for AI agents: let AI understand what an engineer is working on in an existing EDA GUI.

## First target

- AI client: DeepSeek Harness (DSH) running on the engineer's desktop.
- EDA: Keysight ADS 2027 GUI running on a remote EDA server, reached over SSH.
- Actions: reuse the official ADS MCP and its native APIs; do not implement another general ADS MCP.
- Context: capture the active ADS session, workspace, design and selection, and inject a compact snapshot into the corresponding DSH user turn.

The first success criterion is that an engineer selects a component in the remote ADS schematic, then asks DSH "What does this component do?" without naming it. The agent identifies the correct object and reads more detail only when needed.

## Status

Initialization / capability discovery. Remote GUI capture, DSH injection and live ADS integration are not yet verified. No EDA write operation is part of the first capability probe.

The project is intentionally independent of a particular host inventory or proprietary PDK. Keep credentials, host aliases, proprietary design data and local connection settings out of Git. Future Virtuoso or other client adapters are possible, but are not the initial scope.
