# Product vision — an active-design-aware EDA agent

Status: user-confirmed product direction (2026-12-05); implementation and API feasibility are not yet verified.

## The problem

A conventional LLM with an EDA MCP can operate an EDA tool, but it may not know which design the engineer is currently editing. The engineer must explain the workspace, library, cell, view and relevant circuit contents before asking an engineering question. The project removes this friction without replacing the EDA editor.

## Product principle

Treat the EDA design as the active document, not the selection as the active document. Opening and working in a schematic or layout is sufficient. Selected objects are an optional narrower context. No manual attachment, export, copy/paste, instance naming or per-message target selection should be needed in the normal bound-session workflow.

| VS Code / Cursor concept | EDA equivalent |
|---|---|
| Active editor/file | Active schematic or layout design |
| File contents | Structured circuit topology or layout database |
| Selected code | Optional selected instances, nets, pins or shapes |
| Unsaved buffer | Live unsaved editor state, if supported |
| Open tabs | Open EDA design windows (on demand) |
| Go to definition | Navigate hierarchy / inspect child design (on demand) |
| Diagnostics | Check results, simulation or physical verification data (later) |
| Agent edits | Native EDA API changes, preview/approval and read-back |

This analogy describes behavior, not a requirement to clone VS Code, build a new EDA GUI or develop a text editor.

## Confirmed product decisions

| Decision | Product behavior | Out of scope |
|---|---|---|
| UI | Two independent windows: DSH Web on the desktop; ADS native GUI on the EDA server, reached using existing remote display access | Embedding chat inside ADS, rebuilding ADS editor |
| Context scope | Active design by default; related cells and views in the bound workspace read only when relevant to the current task | Automatic whole-workspace indexing, indiscriminate export, silent access to another workspace |
| Edit permission | Cursor-like collaboration: inspect and propose, then obtain explicit approval and directly modify ADS via official MCP | Suggestion-only workflow as the final product; unapproved autonomous mutation |

The engineer controls the active ADS window and asks questions in DSH. Normal context capture and permitted read-only inspection are automatic; actual design modifications are not. The user should not have to re-enter design identifiers between turns or manually reproduce approved edits in ADS. Approval is a review boundary, not a requirement to write scripts.

## Normal workflow (target)

First-time setup: configure a trusted SSH connection and the official ADS MCP, and explicitly bind a DSH session to the intended running ADS GUI instance. Bind the session, **not a particular design**. The binding remains valid while the engineer switches designs within that ADS session.

Per user turn:

1. Engineer opens or edits a design in the existing EDA GUI, with or without a selection.
2. Engineer sends a normal message in DSH. The plugin obtains the current active editor identity from the bound ADS session, captures a small context snapshot, and injects it automatically before the first model call.
3. The agent resolves "this circuit" or "this layout" to that view. For a question requiring design content, it proactively reads the actual design through native tools without asking the engineer to name or manually export it.
4. The agent explains, diagnoses or proposes changes grounded in the retrieved structure. It must not infer the circuit from a cell name alone. If data is incomplete, report the limitation.
5. For a requested change, show the proposed target and change, obtain explicit approval before any mutation, verify that the original design/objects have not changed, apply using official tools and read back the result. Do not silently redirect edits to a newly focused design. See [approved editing](approved-editing.md).
6. The next user turn captures fresh context. Switching focus during an ongoing turn does not silently retarget that turn.

## Interaction scenarios

These examples use fictitious designs. Each is an acceptance scenario or future target, not a demonstrated product feature.

### S1 — Current schematic, no selection (first release gate)

ADS shows `Example_lib:OTA:schematic`; nothing is selected.

Engineer: "Explain the structure of this circuit and how it works."

Agent: automatically identifies the OTA schematic, reads its devices, terminals, connectivity and relevant parameters from the correct view, and gives an evidence-based circuit explanation. It does not ask for the cell name or require the user to select anything. It must not simply echo the cell name or hallucinate a topology.

### S2 — Switch between designs (first release gate)

Engineer switches to a different schematic without selecting anything and asks "Check the main signal path in this circuit."

Agent: automatically targets the new schematic, not the previous OTA, reads the relevant connectivity and analyzes it. No manual context rebinding within the same GUI session.

### S3 — Optional selection (enhancement)

Engineer selects two instances and asks "Why are these different?"

Agent: resolves the instances within the active view if selection is supported. With no selection, design-level questions still work. If selection cannot be read, explicitly distinguish unknown from known empty.

### S4 — Current layout (product target, independent capability gate)

Engineer opens a layout and asks "Explain the layout structure and check this signal path."

Agent: automatically identifies the active layout instead of assuming a schematic, obtains bounded geometry/layer/instance/net information where supported, and states what cannot be established. No selection is required. It must not claim LVS, EM or DRC correctness without appropriate evidence. Layout data may be too large to read in full; use spatial or hierarchical queries as needed.

### S5 — Human-AI editing (later gate)

Engineer: "Change the input differential-pair width to the proposed value."

Agent: inspects the actual schematic to identify the pair, proposes the exact target/parameters, obtains approval, checks live identity and current state, performs the change using the official MCP and verifies the read-back. The engineer remains in the same GUI; saving is not implicit.

### S6 — Inspect a related cell without switching focus

Engineer is viewing a top-level amplifier schematic and asks: "Trace the bias signal through its child bias circuit."

Agent: reads the current schematic and follows the relevant instance to the child cell/view in the same workspace using native reads. It does not enumerate or ingest every cell. It identifies which observations came from the top level and which came from the child. The active document remains the original editor unless the engineer actually switches it. A later explicit edit to the child must name it in the approval plan.

### S7 — Reject or invalidate an edit

Engineer requests a bias change. DSH presents the target and before/after values; the engineer rejects it, or edits the same parameter in ADS before approval is applied.

Agent: makes no change on rejection. If the state or active target changes after planning, it stops, refreshes evidence and requests new approval rather than applying the obsolete plan.

## Context levels

- L0 — active document: session, workspace, library/cell/view, focus status, optional selection and dirty state. Inject automatically, target <= 500 tokens.
- L1 — document contents: schematic instances, parameters, terminals, nets and connectivity; layout instances, layers, shapes and relevant geometry. Read on demand, scoped to the captured design, paginated or bounded; use a small overview first.
- L2 — related design: child views, hierarchy, local connectivity, selected-object details. Expand only as the question requires.
- L3 — engineering state: specifications, simulation setup/results, verification data and design history, later and only when available.

The model should receive the minimum data necessary for the current task, not an entire flattened netlist, full layout, screenshots or project tree on every turn. Live editor contents are preferred where supported; saved-only reads must be labeled, especially if the GUI has unsaved changes. If current contents cannot be observed, the agent must not claim it understands the unsaved design.

## UX requirements

DSH and ADS remain independent windows throughout this workflow. The DSH plugin should eventually display a compact active-design indicator (connection, current view and optional selection), whether automatic context is enabled, and capture freshness/errors. It is not a required user input. The first vertical slice may run without a finished panel. A manual refresh/explicit target may be a fallback, not the normal workflow. If no design is open, the GUI session is disconnected, or the target is ambiguous, show the state and do not fabricate a design or reuse old focus.

## Scope and non-goals

Desktop DSH plus remote ADS 2027 over SSH is the initial deployment. Schematic design awareness is the first functional gate; layout is a subsequent supported view, not assumed available from the same API. The plugin orchestrates context, not a new LLM or general EDA tool stack. Reuse official ADS MCP for on-demand reads and actions. No new EDA GUI, no autonomous design benchmark, no PDK ingestion, no obligatory continuous polling, no all-project indexing in the first release. A later adapter for Virtuoso may follow the same product contract.
