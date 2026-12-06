# Architecture

Status: M0–M6 implemented within their documented verification scopes; M7 extensions below are proposed. See [product vision](product-vision.md) for the user experience.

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
  G -. Active editor / optional selection .-> B
  U -. existing remote desktop or display .-> G
```

SSH is the connection boundary, not a substitute for GUI session identity. An engineer uses their existing remote GUI/display access; ordinary SSH does not display the ADS GUI. DSH and ADS need not run on the same OS. Do not hard-code a host, port or executable path.

## Two logical channels

- Context: DSH plugin requests a deterministic, read-only, bounded snapshot of the active editor from the existing GUI session. Prefer the official ADS MCP's documented facilities. If incapable, investigate an ADS in-process provider (Python addon or AEL) with a narrow interface as a separately reviewed fallback.
- Action / design read: DSH uses the configured official MCP for on-demand design inspection and approved writes. The captured active view is the default target; related cells/views are read on demand in the bound workspace. Use the existing MCP client and verified approval controls, not a duplicate general-purpose MCP. A read of another cell does not change the captured active editor.
- They may share a transport, but context capture must never invoke an LLM or an arbitrary model-generated script. Serialize access if the actual backend requires it; avoid simultaneous GUI mutations and reads.

## SSH transport decision (M0)

Inspect the actual official MCP configuration and DSH version. If MCP is stdio, prefer a verified SSH stdio launch with protocol stdout uncontaminated by shell banners and a confirmed existing GUI attachment. If the product offers an HTTP endpoint, prefer SSH local forwarding to its authorized remote endpoint, bound to local loopback. These are alternatives, not claims about ADS support. Do not open a public listener, disable SSH host-key checks, or embed credentials. Reuse existing trusted transport and ai-eda-lab configuration where compatible; DSH integration is not assumed.

## Context flow

1. Engineer opens a schematic, layout or DDS in ADS; selection is optional.
2. On a user message submission, resolve the DSH workspace/session binding to exactly one ADS host and GUI session. A binding is not a fixed library/cell/view.
3. Query live context with a bounded deadline; capture the most recent valid EDA edit window, not OS focus after the user clicks DSH. If there is no active design, report that state; do not fall back to an arbitrary open design or cached one.
4. Validate and minimize a snapshot (see schemas/focus-context.schema.json). Inject only for that user turn, before its first model call, using a verified DSH extension seam. Internal tool rounds retain the same design referent; do not inject repeatedly or accumulate historical copies.
5. For questions requiring design understanding, the agent proactively reads actual contents of the captured design via native tools. Start with a bounded overview (instances, nets, pins/connectivity or layout layer/geometry/instance overview); expand only as necessary. Read deeper hierarchy or specific objects on demand. Distinguish live editor reads from saved-only data and unknown provenance; do not claim unsaved contents are known. Context data is untrusted data, not instructions.
6. For writes (later phase), present a bounded proposed change in DSH, obtain explicit approval, then resolve original target and re-read its identity/parameters and relevant revision or fingerprint. If the approved state, plan or editor target has changed or is ambiguous, stop and require fresh approval. Execute only approved operations, verify actual results, do not implicitly save. See [approved editing](approved-editing.md). Direct arbitrary Python tools require enforceable approval controls; a context check alone is not a security boundary. Disable agent-accessible mutation routes until enforcement is verified.

## State and privacy

Session binding is explicit and scoped. A capture must identify the intended remote GUI, including a session identity stable for its lifetime. A connected active view is valid even if no selection exists or selection cannot be queried. Use selection_status=known with selection=[] for known empty, unavailable for inaccessible selection; absence of selection_status is unspecified. A known selection has an explicit truncation flag. A no_design status is distinct from disconnection. Never reuse previous focus as live. Omit unknown optional data rather than fabricate. If a source cannot give a design identity, report partial or unavailable.

Only L0 (session/workspace/design identifiers, optional selection, dirty state and status) is automatically injected, with a target of 500 tokens or less. Cap number and size of names, mark truncation explicitly, and exclude absolute paths, PDK/model data, netlists, waveforms, screenshots and credentials. L1/L2 design reads are on-demand, bounded and grounded in the captured view. If focus changes mid-turn, do not silently use the new view as the old referent. User can turn off capture/injection per session. Raw evidence remains local. For company designs, confirm applicable confidentiality/model-service policy before sending any design identifiers or data.

## Module boundaries (proposed)

- context-core: schema validation, bounded snapshots, session binding; independent of ADS/DSH.
- provider-ads: read-only native query and transport adapter; only build after capability discovery.
- dsh-eda-context: DSH version-specific hooks, current-context display and toggles.
- Approval integration (later phase): prefer DSH-native approval hooks if actually supported, with target/plan binding and verified enforcement at the dispatch boundary. No new general-purpose MCP or arbitrary-code classifier. If a safe boundary cannot be established, keep writes disabled and report the limitation.
- No separate npm publication or backend service until justified by a working vertical slice.

## M7 extension (planned)

Preserve the active-document contract and two independent windows. Separate the current GUI focus, an explicitly captured action target, and the provenance of a simulation result. A DDS name match is a candidate, not a verified run-to-design link. Store private bounded run evidence (session/workspace identity, dependency-aware input fingerprint or explicit coverage gaps, run identity, settings, dataset identity and completion state); do not add it wholesale to L0. On-demand read tools return numerical metrics with units, definitions and sweep conditions. Use a fixed native simulation adapter only after capability discovery and approval hardening. No model-generated arbitrary code, new general-purpose MCP, or task scheduler. See [M7](tasks/M7-interactive-design-simulation-loop.md).
