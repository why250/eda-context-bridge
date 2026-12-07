// DSH Web client UI for `dsh-eda-context` (Milestone M3):
// - Compact current-view pill in `conversation.session.header.actions`
// - Right-sidebar tab (`sidebar.right.pane.tab` + `sidebarRightTabs`) showing:
//   * Per-session Auto-Context Enable / Disable toggle
//   * Connection & focus status (`connected`, `no_design`, `unavailable`,
//     `disconnected`, `timeout`, `ambiguous`, or `disabled` / `not yet captured`)
//   * Active design (`library:cell:view`), `modified` (`unsaved *` vs `saved`),
//     workspace name, bound ADS session ID, optional selection, and capture timestamp
//   * Manual fallback "Refresh Now" action
// - Clears state immediately on `props.sessionId` change so switching sessions
//   never flashes or retains another session's snapshot.

window.__ModuleLoader__.load({
  id: 'eda-context-bridge',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useCallback } = React

    const PLUGIN_NAME = 'dsh-eda-context'
    const TAB_ID = 'eda-context'
    const TAB_KIND = 'eda-context'
    const API_BASE = '/eda-context/api'

    let openRightTab = null

    function summarizeIndicator(data) {
      if (!data) return { badge: 'ADS: …', tone: 'muted' }
      if (!data.enabled) return { badge: 'ADS: off', tone: 'muted' }
      const snap = data.snapshot
      if (!snap) return { badge: 'ADS: ready', tone: 'neutral' }
      if (snap.status === 'connected' && snap.active_design) {
        const d = snap.active_design
        const star = snap.modified ? ' *' : ''
        return { badge: `ADS: ${d.cell}:${d.view}${star}`, tone: 'ok' }
      }
      if (snap.status === 'connected' && snap.active_dds) {
        const dds = snap.active_dds
        const star = snap.modified ? ' *' : ''
        const label = dds.file_name || `${dds.name}.dds`
        return { badge: `ADS: ${label}${star}`, tone: 'ok' }
      }
      if (snap.status === 'no_design') {
        return { badge: 'ADS: no design', tone: 'warn' }
      }
      return { badge: `ADS: ${snap.status}`, tone: 'err' }
    }

    function pillStyle(tone) {
      const palette = {
        ok: { border: '#2e7d32', bg: 'rgba(46,125,50,0.12)', fg: '#2e7d32' },
        warn: { border: '#ed6c02', bg: 'rgba(237,108,2,0.12)', fg: '#ed6c02' },
        err: { border: '#d32f2f', bg: 'rgba(211,47,47,0.12)', fg: '#d32f2f' },
        neutral: { border: '#1976d2', bg: 'rgba(25,118,210,0.10)', fg: '#1976d2' },
        muted: { border: '#888', bg: 'rgba(128,128,128,0.10)', fg: '#777' },
      }[tone] || { border: '#888', bg: 'transparent', fg: 'inherit' }
      return {
        display: 'inline-flex',
        alignItems: 'center',
        gap: '6px',
        padding: '2px 8px',
        borderRadius: '999px',
        border: `1px solid ${palette.border}`,
        background: palette.bg,
        color: palette.fg,
        fontSize: '12px',
        lineHeight: '18px',
        cursor: 'pointer',
        userSelect: 'none',
      }
    }

    async function apiGetStatus(sessionId) {
      const r = await fetch(`${API_BASE}/status?sessionId=${encodeURIComponent(sessionId)}`, {
        credentials: 'same-origin',
      })
      return r.json()
    }

    async function apiPost(path, payload) {
      const r = await fetch(`${API_BASE}${path}`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })
      return r.json()
    }

    function useSessionIndicator(sessionId, intervalMs = 2500) {
      const [state, setState] = useState(null)
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState(null)

      // Reset immediately on session switch so stale context never flashes!
      useEffect(() => {
        setState(null)
        setError(null)
        if (!sessionId) return undefined
        let cancelled = false

        const poll = () => {
          apiGetStatus(sessionId)
            .then((res) => {
              if (cancelled) return
              if (res?.ok && res.sessionId === sessionId) {
                setState(res)
                setError(null)
              } else if (!res?.ok) {
                setError(res?.error || 'Status request failed')
              }
            })
            .catch((e) => {
              if (!cancelled) setError(String(e?.message || e))
            })
        }

        poll()
        const timer = setInterval(poll, intervalMs)
        return () => {
          cancelled = true
          clearInterval(timer)
        }
      }, [sessionId, intervalMs])

      const toggle = useCallback(
        async (nextEnabled) => {
          if (!sessionId) return
          setBusy(true)
          try {
            const res = await apiPost('/toggle', { sessionId, enabled: Boolean(nextEnabled) })
            if (res?.ok && res.sessionId === sessionId) {
              setState(res)
              setError(null)
            } else {
              setError(res?.error || 'Toggle failed')
            }
          } catch (e) {
            setError(String(e?.message || e))
          } finally {
            setBusy(false)
          }
        },
        [sessionId]
      )

      const refresh = useCallback(async () => {
        if (!sessionId) return
        setBusy(true)
        try {
          const res = await apiPost('/refresh', { sessionId })
          if (res?.ok && res.sessionId === sessionId) {
            setState(res)
            setError(null)
          } else {
            setError(res?.error || 'Refresh failed')
          }
        } catch (e) {
          setError(String(e?.message || e))
        } finally {
          setBusy(false)
        }
      }, [sessionId])

      const decidePlan = useCallback(
        async (planId, decision) => {
          if (!sessionId || !planId) return
          setBusy(true)
          try {
            const res = await apiPost('/plan-decision', { sessionId, planId, decision })
            if (res?.ok && res.sessionId === sessionId) {
              setState(res)
              setError(null)
            } else {
              setError(res?.error || 'Plan decision failed')
            }
          } catch (e) {
            setError(String(e?.message || e))
          } finally {
            setBusy(false)
          }
        },
        [sessionId]
      )

      return { state, busy, error, toggle, refresh, decidePlan }
    }

    function HeaderIndicatorPill(props) {
      const sessionId = typeof props?.sessionId === 'string' ? props.sessionId : null
      const { state } = useSessionIndicator(sessionId, 3000)
      if (!sessionId) return null
      const { badge, tone } = summarizeIndicator(state)
      return h(
        'button',
        {
          type: 'button',
          title: 'Open EDA Active-Design Context Panel',
          style: pillStyle(tone),
          onClick: () => {
            if (openRightTab) openRightTab()
          },
        },
        badge
      )
    }

    function row(label, value) {
      return h(
        'div',
        {
          style: {
            display: 'flex',
            justifyContent: 'space-between',
            gap: '8px',
            padding: '4px 0',
            borderBottom: '1px solid rgba(128,128,128,0.15)',
            fontSize: '12px',
          },
        },
        h('span', { style: { opacity: 0.72 } }, label),
        h('span', { style: { fontFamily: 'monospace', textAlign: 'right', wordBreak: 'break-all' } }, value)
      )
    }

    function ContextPanelBody(props) {
      const sessionId = typeof props?.sessionId === 'string' ? props.sessionId : null
      const { state, busy, error, toggle, refresh, decidePlan } = useSessionIndicator(sessionId, 2000)

      if (!sessionId) {
        return h('div', { style: { padding: '12px', fontSize: '12px', opacity: 0.7 } }, 'Select or start a session to view ADS active-design context.')
      }

      const enabled = state ? Boolean(state.enabled) : true
      const snap = enabled ? state?.snapshot : null
      const ad = snap?.active_design
      const dds = snap?.active_dds
      const hasDoc = Boolean(ad || dds)

      let selectionSummary = '—'
      if (snap?.selection_status === 'known') {
        if (!snap.selection || snap.selection.length === 0) {
          selectionSummary = 'none (0 selected)'
        } else {
          const names = snap.selection.map((s) => `${s.type}:${s.name}`).join(', ')
          selectionSummary = snap.selection_truncated ? `${names} (truncated)` : names
        }
      } else if (snap?.selection_status === 'unavailable') {
        selectionSummary = 'unavailable'
      }

      return h(
        'div',
        { style: { padding: '12px', display: 'flex', flexDirection: 'column', gap: '10px', fontSize: '13px' } },
        h(
          'div',
          { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center' } },
          h('strong', null, 'ADS Live Context'),
          h(
            'div',
            { style: { display: 'flex', gap: '6px' } },
            h(
              'button',
              {
                type: 'button',
                disabled: busy || !state,
                onClick: () => { void toggle(!enabled) },
                style: { padding: '3px 8px', fontSize: '12px', cursor: 'pointer' },
              },
              enabled ? 'Disable for Session' : 'Enable for Session'
            ),
            h(
              'button',
              {
                type: 'button',
                disabled: busy || !enabled,
                onClick: () => { void refresh() },
                style: { padding: '3px 8px', fontSize: '12px', cursor: 'pointer' },
              },
              busy ? 'Working…' : 'Refresh Now'
            )
          )
        ),
        error && h('div', { style: { color: '#d32f2f', fontSize: '12px' } }, error),
        h(
          'div',
          null,
          row('Auto-capture', enabled ? 'Enabled (per user turn)' : 'Disabled for this session'),
          row(
            'Action Mode',
            state?.dangerFullAccessActive
              ? 'Danger full-access (auto-allow)'
              : state?.actionMode === 'approved-only'
                ? 'Approved-only (native prompt)'
                : 'Read-only'
          ),
          row('MCP Server', state?.boundServer || '—'),
          row('Bound ADS PID', state?.boundSessionId || snap?.session_id || '—'),
          row('Status', !enabled ? 'disabled' : snap?.status || 'awaiting first turn / refresh'),
          snap?.reason_code ? row('Reason', snap.reason_code) : null,
          snap?.workspace ? row('Workspace', snap.workspace) : null,
          ad ? row('Active Design', `${ad.library}:${ad.cell}:${ad.view}`) : null,
          dds ? row('Active DDS', dds.file_name || `${dds.name}.dds`) : null,
          dds?.current_page ? row('DDS Page', dds.current_page) : null,
          dds?.default_dataset ? row('Default Dataset', dds.default_dataset) : null,
          dds?.source_design
            ? row('Source Design', `${dds.source_design.library}:${dds.source_design.cell}:${dds.source_design.view}`)
            : null,
          typeof snap?.modified === 'boolean'
            ? row('Editor State', snap.modified ? 'Modified (unsaved *)' : 'Clean (saved)')
            : null,
          hasDoc ? row('Selection (optional)', selectionSummary) : null,
          snap?.captured_at ? row('Captured At', snap.captured_at) : null
        ),
        state?.unresolvedOutcome &&
          h(
            'div',
            {
              style: {
                padding: '8px',
                borderRadius: '6px',
                border: '1px solid rgba(211,47,47,0.55)',
                background: 'rgba(211,47,47,0.08)',
                display: 'flex',
                flexDirection: 'column',
                gap: '4px',
                fontSize: '12px',
              },
            },
            h('strong', null, `Unresolved Outcome (${state.unresolvedOutcome.outcome})`),
            h(
              'div',
              null,
              state.unresolvedOutcome.planKind === 'simulation_run'
                ? `Simulation ${state.unresolvedOutcome.planId.slice(0, 13)}… (${state.unresolvedOutcome.reasonCode}) requires ads_get_simulation_status reconciliation before another run or edit.`
                : `Plan ${state.unresolvedOutcome.planId.slice(0, 13)}… (${state.unresolvedOutcome.reasonCode}) requires read-only schematic inspection before further edits.`
            )
          ),
        state?.activeSimulation &&
          h(
            'div',
            {
              style: {
                padding: '8px',
                borderRadius: '6px',
                border: '1px solid rgba(237,108,2,0.55)',
                background: 'rgba(237,108,2,0.08)',
                display: 'flex',
                flexDirection: 'column',
                gap: '4px',
                fontSize: '12px',
              },
            },
            h('strong', null, `Running Simulation (${String(state.activeSimulation.runId || '').slice(0, 14)}…)`),
            h(
              'div',
              null,
              `Output: ${state.activeSimulation.simConfig?.dataset_name}.ds | Timeout: ${state.activeSimulation.simConfig?.timeout_seconds}s`
            )
          ),
        state?.pendingPlan &&
          h(
            'div',
            {
              style: {
                padding: '8px',
                borderRadius: '6px',
                border: '1px solid rgba(25,118,210,0.45)',
                background: 'rgba(25,118,210,0.06)',
                display: 'flex',
                flexDirection: 'column',
                gap: '6px',
                fontSize: '12px',
              },
            },
            h(
              'strong',
              null,
              state.pendingPlan.planKind === 'simulation_run'
                ? `Pending Simulation Run (${state.pendingPlan.planId.slice(0, 13)}…)`
                : `Pending Edit Plan (${state.pendingPlan.planId.slice(0, 13)}…)`
            ),
            h(
              'div',
              null,
              state.pendingPlan.planKind === 'simulation_run'
                ? `Testbench: ${state.pendingPlan.design.library}:${state.pendingPlan.design.cell}:${state.pendingPlan.design.view} | Output: ${state.pendingPlan.simConfig?.dataset_name}.ds | Save Required: NO`
                : `Target: ${state.pendingPlan.design.library}:${state.pendingPlan.design.cell}:${state.pendingPlan.design.view} | Save: ${state.pendingPlan.includeSave ? 'YES' : 'NO'}`
            ),
            state.pendingPlan.preconditions?.fingerprint_sha256 &&
              h(
                'div',
                { style: { fontFamily: 'monospace', opacity: 0.8 } },
                `State FP: ${String(state.pendingPlan.preconditions.fingerprint_sha256).slice(0, 16)}… | Expires: ${state.pendingPlan.expiresAt}`
              ),
            state.pendingPlan.planKind === 'simulation_run' &&
              state.pendingPlan.simConfig &&
              h(
                'div',
                { style: { fontFamily: 'monospace', opacity: 0.9 } },
                `Analyses: ${(state.pendingPlan.simConfig.analysis_controllers || []).map((c) => `${c.name}(${c.cell})`).join(', ') || 'none'} | Timeout: ${state.pendingPlan.simConfig.timeout_seconds}s | Overwrite: ${state.pendingPlan.simConfig.allow_overwrite ? 'YES' : 'NO'}`
              ),
            ...(state.pendingPlan.operations || []).map((op, i) =>
              h(
                'div',
                { key: `${op.instance}-${op.parameter}-${i}`, style: { fontFamily: 'monospace' } },
                `${op.instance}.${op.parameter}: "${op.current_value}" → "${op.proposed_value}"`
              )
            ),
            h(
              'div',
              { style: { fontSize: '11px', opacity: 0.8 } },
              'Execution requires approving the native DSH confirmation prompt.'
            ),
            h(
              'div',
              { style: { display: 'flex', gap: '6px', marginTop: '4px' } },
              h(
                'button',
                {
                  type: 'button',
                  disabled: busy,
                  onClick: () => { void decidePlan(state.pendingPlan.planId, 'reject') },
                  style: { padding: '3px 8px', fontSize: '12px', cursor: 'pointer' },
                },
                'Reject Plan'
              )
            )
          )
      )
    }

    function PanelIcon() {
      return h('span', { style: { fontSize: '13px', fontWeight: 600 } }, 'EDA')
    }

    function apply(ctx) {
      const slots = ctx.get('slots')
      slots.inject('sidebar.right.pane.tab', () =>
        slots.register({ name: 'sidebar.right.pane.tab', key: TAB_ID }, ContextPanelBody)
      )
      ctx.inject(['sidebarRightTabs'], (inner) => {
        const tabs = inner.get('sidebarRightTabs')
        inner.effect(
          () =>
            tabs.register({
              id: TAB_ID,
              kind: TAB_KIND,
              priority: 'extension',
              title: () => 'EDA Context',
              guide: [
                {
                  order: 25,
                  title: () => 'EDA Context',
                  description: () => 'Live ADS 2027 active-design indicator and per-session context toggle.',
                  icon: PanelIcon,
                },
              ],
            }),
          'eda-context sidebar tab'
        )
      })
      ctx.inject(['sidebarRight'], (inner) => {
        const right = inner.get('sidebarRight')
        openRightTab = () => {
          try {
            right.openTab(TAB_KIND)
          } catch {
            try {
              right.openTab(TAB_ID)
            } catch {}
          }
        }
        inner.effect(() => () => {
          openRightTab = null
        }, 'eda-context header handler')
        slots.inject('conversation.session.header.actions', () =>
          slots.register(
            { name: 'conversation.session.header.actions', id: 'eda-context-header-pill', order: 15 },
            HeaderIndicatorPill
          )
        )
      })
    }

    exports.name = PLUGIN_NAME
    exports.inject = ['slots', 'locale']
    exports.apply = apply
    return module.exports
  },
})
