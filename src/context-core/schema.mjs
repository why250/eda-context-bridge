// Zero-dependency validator for `schemas/focus-context.schema.json` (draft v1).
// Cross-tested in CI/local tests against Python `jsonschema` Draft202012Validator
// to guarantee exact parity with the JSON Schema specification.

const ALLOWED_TOP_KEYS = new Set([
  'schema_version',
  'eda',
  'captured_at',
  'status',
  'session_id',
  'workspace',
  'active_design',
  'active_dds',
  'selection_status',
  'selection',
  'selection_truncated',
  'modified',
  'reason_code',
])

const VALID_STATUSES = new Set([
  'connected',
  'partial',
  'no_design',
  'unavailable',
  'disconnected',
  'timeout',
  'ambiguous',
])

const ERROR_STATUSES = new Set([
  'unavailable',
  'disconnected',
  'timeout',
  'ambiguous',
])

const VALID_SELECTION_STATUSES = new Set(['known', 'unavailable'])
const VALID_SELECTION_TYPES = new Set([
  'instance',
  'net',
  'pin',
  'shape',
  'plot',
  'trace',
  'marker',
  'equation',
  'other',
])
const REASON_CODE_RE = /^[a-z0-9_]{1,64}$/
const RFC3339_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/

function isPlainObject(val) {
  return val !== null && typeof val === 'object' && !Array.isArray(val)
}

function isBoundedString(val, min, max) {
  return typeof val === 'string' && val.length >= min && val.length <= max
}

function isValidDateTime(val) {
  if (typeof val !== 'string' || !RFC3339_RE.test(val)) return false
  const parsed = Date.parse(val)
  return !Number.isNaN(parsed)
}

/**
 * Validate an L0 focus snapshot object against `schemas/focus-context.schema.json`.
 * @param {unknown} snapshot
 * @returns {{ valid: boolean, errors: string[] }}
 */
export function validateFocusSnapshot(snapshot) {
  const errors = []
  if (!isPlainObject(snapshot)) {
    return { valid: false, errors: ['Snapshot must be a JSON object'] }
  }

  for (const key of Object.keys(snapshot)) {
    if (!ALLOWED_TOP_KEYS.has(key)) {
      errors.push(`Additional property not allowed: ${key}`)
    }
  }

  for (const req of ['schema_version', 'eda', 'captured_at', 'status']) {
    if (!(req in snapshot)) {
      errors.push(`Missing required property: ${req}`)
    }
  }

  if ('schema_version' in snapshot && snapshot.schema_version !== 1) {
    errors.push('schema_version must equal 1')
  }
  if ('eda' in snapshot && snapshot.eda !== 'ads') {
    errors.push('eda must equal "ads"')
  }
  if ('captured_at' in snapshot && !isValidDateTime(snapshot.captured_at)) {
    errors.push('captured_at must be a valid RFC 3339 date-time string')
  }
  if ('status' in snapshot && !VALID_STATUSES.has(snapshot.status)) {
    errors.push(`Invalid status: ${String(snapshot.status)}`)
  }

  if ('session_id' in snapshot && !isBoundedString(snapshot.session_id, 1, 128)) {
    errors.push('session_id must be a string of length 1..128')
  }
  if ('workspace' in snapshot && !isBoundedString(snapshot.workspace, 1, 128)) {
    errors.push('workspace must be a string of length 1..128')
  }

  if ('active_design' in snapshot) {
    const ad = snapshot.active_design
    if (!isPlainObject(ad)) {
      errors.push('active_design must be an object')
    } else {
      for (const k of Object.keys(ad)) {
        if (k !== 'library' && k !== 'cell' && k !== 'view') {
          errors.push(`Additional property in active_design not allowed: ${k}`)
        }
      }
      if (!isBoundedString(ad.library, 1, 128)) {
        errors.push('active_design.library must be a string of length 1..128')
      }
      if (!isBoundedString(ad.cell, 1, 128)) {
        errors.push('active_design.cell must be a string of length 1..128')
      }
      if (!isBoundedString(ad.view, 1, 64)) {
        errors.push('active_design.view must be a string of length 1..64')
      }
    }
  }

  if ('active_dds' in snapshot) {
    const dds = snapshot.active_dds
    if (!isPlainObject(dds)) {
      errors.push('active_dds must be an object')
    } else {
      const allowedDdsKeys = new Set([
        'name',
        'file_name',
        'current_page',
        'default_dataset',
        'page_count',
        'source_design',
      ])
      for (const k of Object.keys(dds)) {
        if (!allowedDdsKeys.has(k)) {
          errors.push(`Additional property in active_dds not allowed: ${k}`)
        }
      }
      if (!isBoundedString(dds.name, 1, 128)) {
        errors.push('active_dds.name must be a string of length 1..128')
      }
      for (const optStr of ['file_name', 'current_page', 'default_dataset']) {
        if (optStr in dds && !isBoundedString(dds[optStr], 1, 128)) {
          errors.push(`active_dds.${optStr} must be a string of length 1..128`)
        }
      }
      if ('page_count' in dds && (!Number.isInteger(dds.page_count) || dds.page_count < 0)) {
        errors.push('active_dds.page_count must be a non-negative integer')
      }
      if ('source_design' in dds) {
        const sd = dds.source_design
        if (!isPlainObject(sd)) {
          errors.push('active_dds.source_design must be an object')
        } else {
          for (const k of Object.keys(sd)) {
            if (k !== 'library' && k !== 'cell' && k !== 'view') {
              errors.push(`Additional property in active_dds.source_design not allowed: ${k}`)
            }
          }
          if (!isBoundedString(sd.library, 1, 128)) {
            errors.push('active_dds.source_design.library must be a string of length 1..128')
          }
          if (!isBoundedString(sd.cell, 1, 128)) {
            errors.push('active_dds.source_design.cell must be a string of length 1..128')
          }
          if (!isBoundedString(sd.view, 1, 64)) {
            errors.push('active_dds.source_design.view must be a string of length 1..64')
          }
        }
      }
    }
  }

  if ('selection_status' in snapshot && !VALID_SELECTION_STATUSES.has(snapshot.selection_status)) {
    errors.push('selection_status must be "known" or "unavailable"')
  }

  if ('selection' in snapshot) {
    if (!Array.isArray(snapshot.selection)) {
      errors.push('selection must be an array')
    } else {
      if (snapshot.selection.length > 16) {
        errors.push('selection must contain at most 16 items')
      }
      snapshot.selection.forEach((item, idx) => {
        if (!isPlainObject(item)) {
          errors.push(`selection[${idx}] must be an object`)
          return
        }
        for (const k of Object.keys(item)) {
          if (k !== 'type' && k !== 'name') {
            errors.push(`selection[${idx}] has disallowed property: ${k}`)
          }
        }
        if (!VALID_SELECTION_TYPES.has(item.type)) {
          errors.push(`selection[${idx}].type is invalid`)
        }
        if (!isBoundedString(item.name, 1, 128)) {
          errors.push(`selection[${idx}].name must be a string of length 1..128`)
        }
      })
    }
  }

  if ('selection_truncated' in snapshot && typeof snapshot.selection_truncated !== 'boolean') {
    errors.push('selection_truncated must be a boolean')
  }
  if ('modified' in snapshot && typeof snapshot.modified !== 'boolean') {
    errors.push('modified must be a boolean')
  }
  if ('reason_code' in snapshot && (typeof snapshot.reason_code !== 'string' || !REASON_CODE_RE.test(snapshot.reason_code))) {
    errors.push('reason_code must match ^[a-z0-9_]{1,64}$')
  }

  // dependentRequired
  if ('selection' in snapshot) {
    if (!('selection_status' in snapshot)) errors.push('selection requires selection_status')
    if (!('selection_truncated' in snapshot)) errors.push('selection requires selection_truncated')
  }
  if ('selection_truncated' in snapshot) {
    if (!('selection' in snapshot)) errors.push('selection_truncated requires selection')
    if (!('selection_status' in snapshot)) errors.push('selection_truncated requires selection_status')
  }
  const hasTargetDoc = 'active_design' in snapshot || 'active_dds' in snapshot
  if ('selection_status' in snapshot && !hasTargetDoc) {
    errors.push('selection_status requires active_design or active_dds')
  }
  if ('modified' in snapshot && !hasTargetDoc) {
    errors.push('modified requires active_design or active_dds')
  }

  // Conditional allOf rules
  if (snapshot.status === 'connected') {
    for (const req of ['session_id', 'workspace']) {
      if (!(req in snapshot)) {
        errors.push(`status="connected" requires ${req}`)
      }
    }
    const hasDesign = 'active_design' in snapshot
    const hasDds = 'active_dds' in snapshot
    if (hasDesign === hasDds) {
      errors.push('status="connected" requires exactly one of active_design or active_dds')
    }
  }

  if (snapshot.selection_status === 'known') {
    if (!('selection' in snapshot)) errors.push('selection_status="known" requires selection')
    if (!('selection_truncated' in snapshot)) errors.push('selection_status="known" requires selection_truncated')
  }

  if (snapshot.selection_status === 'unavailable') {
    if ('selection' in snapshot) errors.push('selection_status="unavailable" forbids selection')
    if ('selection_truncated' in snapshot) errors.push('selection_status="unavailable" forbids selection_truncated')
  }

  if (snapshot.status === 'no_design') {
    if (!('session_id' in snapshot)) {
      errors.push('status="no_design" requires session_id')
    }
    for (const forbidden of ['active_design', 'active_dds', 'selection', 'selection_status', 'selection_truncated', 'modified']) {
      if (forbidden in snapshot) {
        errors.push(`status="no_design" forbids ${forbidden}`)
      }
    }
  }

  if (ERROR_STATUSES.has(snapshot.status)) {
    if (!('reason_code' in snapshot)) {
      errors.push(`status="${snapshot.status}" requires reason_code`)
    }
    for (const forbidden of ['active_design', 'active_dds', 'selection', 'workspace', 'selection_status', 'selection_truncated', 'modified']) {
      if (forbidden in snapshot) {
        errors.push(`status="${snapshot.status}" forbids ${forbidden}`)
      }
    }
  }

  return { valid: errors.length === 0, errors }
}
