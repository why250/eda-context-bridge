# Architecture

Status: proposed, not live-verified.

## Deployment

```mermaid
flowchart LR
  subgraph Desktop
    U[Engineer / DSH Web]
    I[DSH context plugin]
    C[Context core]
    M[Existing MCP client]
    U --> I
    I --> C
    C --> M
  end
  subgraph EDA_Server
    B[Official ADS MCP]
    G[Existing ADS 2027 GUI session]
    B <--> G
  end
  M <-->|SSH transport, verified at M0| B
  G -. GUI selection .-> B
  U -. existing remote desktop or display .-> G
```

SSH is the connection boundary, not a substitute for GUI session identity. An engineer uses their existing remote GUI/display access; ordinary SSH does not display the ADS GUI. DSH and ADS need not run on the same OS. Do not hard-code a host, port or executable path.

## Two logical channels

- Context: DSH plugin requests a deterministic, read-only, bounded snapshot from the existing GUI session. Prefer the official ADS MCP's documented facilities. If incapable, investigate an ADS in-process provider (Python addon or AEL) with a narrow interface as a separately reviewed fallback.
- Action: DSH uses the same configured official MCP directly for on-demand EDA reads and approved writes. No duplicate general-purpose MCP.
- They may share a transport, but context capture must never invoke an LLM or an arbitrary model-generated script. Serialize access if the actual backend requires it; avoid simultaneous GUI mutations and reads.

## SSH transport decision (M0)

Inspect the actual official MCP configuration and DSH version. If MCP is stdio, prefer a verified SSH stdio launch with protocol stdout uncontaminated by shell banners and a confirmed existing GUI attachment. If the product offers an HTTP endpoint, prefer SSH local forwarding to its authorized remote endpoint, bound to local loopback. These are alternatives, not claims about ADS support. Do not open a public listener, disable SSH host-key checks, or embed credentials. Reuse existing trusted transport and ai-eda-lab configuration where compatible; DSH integration is not assumed.

## Context flow

1. User selects a design object in ADS.
2. On a user message submission, bind the DSH workspace/session to exactly one ADS host and GUI session.
3. Query live context with a bounded deadline; capture the most recent valid EDA edit window, not OS focus after the user clicks DSH.
4. Validate and minimize a snapshot (see schemas/focus-context.schema.json). Inject only for that user turn, before its first model call, using a verified DSH extension seam. Internal tool rounds retain the same referent; do not inject repeatedly or accumulate historical copies.
5. The model reads further object/connectivity/simulation details on demand through tools. Context data is untrusted data, not instructions.
6. Before writes (later phase), resolve original target and re-read its identity/parameters and relevant revision or fingerprint. If changed or ambiguous, stop and ask for confirmation. Direct arbitrary Python tools require separate approval enforcement; a context check alone is not a security boundary.

## State and privacy

Session binding is explicit and scoped. A capture must identify the intended remote GUI, including a session identity stable for its lifetime. Empty selection is a valid state; unavailable/timeout/disconnected/ambiguous is not an empty selection and must never reuse previous focus as live. Omit unknown optional data rather than fabricate. If a source cannot give a design identity, report partial or unavailable.

Only L0 (session/workspace/design/selection identifiers and status) is automatically injected, with a target of 500 tokens or less. Cap number and size of names, mark truncation explicitly, and exclude absolute paths, PDK/model data, netlists, waveforms, screenshots and credentials. User can turn off capture/injection per session. Raw evidence remains local. For company designs, confirm applicable confidentiality/model-service policy before sending any design identifiers or data.

## Module boundaries (proposed)

- context-core: schema validation, bounded snapshots, session binding; independent of ADS/DSH.
- provider-ads: read-only native query and transport adapter; only build after capability discovery.
- dsh-eda-context: DSH version-specific hooks, current-context display and toggles.
- No separate npm publication or backend service until justified by a working vertical slice.
