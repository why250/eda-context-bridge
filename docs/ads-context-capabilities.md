# ADS / DSH capability ledger

Initial status: all live checks NOT RUN. Update only from observed evidence.

| Capability | Status | Evidence / verified API |
|---|---|---|
| Desktop-to-server SSH and official MCP connection | NOT RUN | |
| Attach to engineer's existing ADS GUI process | NOT RUN | |
| Active workspace | NOT RUN | |
| Active schematic editor / design identity without selection | NOT RUN | |
| Switch between distinct active schematic designs | NOT RUN | |
| No active design detection | NOT RUN | |
| Bounded schematic instance / parameter / terminal / connectivity reads | NOT RUN | |
| Live unsaved vs saved-only content visibility | NOT RUN | |
| Active layout identity without selection | NOT RUN | |
| Bounded layout layer / shape / geometry / instance / net reads | NOT RUN | |
| Optional selected instances, including multiple and none | NOT RUN | |
| Retain last valid editor context after switching to DSH | NOT RUN | |
| GUI session identity and disconnect handling | NOT RUN | |
| DSH programmatic use of configured MCP | NOT RUN | |
| DSH per-user-turn ephemeral injection | NOT RUN | |
| Native read of related cell/view without changing active editor | NOT RUN | |
| DSH approval hook / enforceable tool dispatch boundary (later M5) | NOT RUN | |
| Approved ADS mutation, rejection and stale-state checks (later M5) | NOT RUN | |

Use [M0](tasks/M0-ads-live-context-probe.md) to gather evidence. Distinguish documented, observed, unsupported and blocked. Public documentation or mocked results alone do not establish a live capability. Record whether reads see live unsaved content, saved content only, or unknown provenance.
