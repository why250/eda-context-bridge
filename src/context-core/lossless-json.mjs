// Lossless JSON normalization matching DSH's strict `snapshotJsonValue`
// boundary (rejects `-0`, non-finite numbers, `undefined`, sparse holes, and
// non-plain objects/prototypes).

function sanitizeInner(value, ancestors) {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    return value
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null
    return Object.is(value, -0) ? 0 : value
  }
  if (typeof value === 'bigint') {
    return value.toString()
  }
  if (typeof value !== 'object') {
    return null
  }
  if (ancestors.has(value)) {
    return null
  }
  if (typeof value.toJSON === 'function') {
    const jsonVal = value.toJSON()
    if (jsonVal !== value) {
      return sanitizeInner(jsonVal, ancestors)
    }
  }

  ancestors.add(value)
  try {
    if (Array.isArray(value)) {
      const out = new Array(value.length)
      for (let i = 0; i < value.length; i++) {
        if (!Object.hasOwn(value, i)) {
          out[i] = null
          continue
        }
        const item = value[i]
        out[i] =
          item === undefined || typeof item === 'function' || typeof item === 'symbol'
            ? null
            : sanitizeInner(item, ancestors)
      }
      return out
    }

    const out = {}
    for (const key of Object.keys(value)) {
      const prop = value[key]
      if (prop === undefined || typeof prop === 'function' || typeof prop === 'symbol') {
        continue
      }
      out[key] = sanitizeInner(prop, ancestors)
    }
    return out
  } finally {
    ancestors.delete(value)
  }
}

/**
 * Recursively normalize a value so it satisfies strict lossless JSON rules
 * (`-0` -> `0`, non-finite numbers -> `null`, `undefined` object keys omitted,
 * `undefined`/sparse array items -> `null`, plain `{}` / `[]` containers).
 */
export function sanitizeLosslessJson(value) {
  if (value === undefined || typeof value === 'function' || typeof value === 'symbol') {
    return null
  }
  return sanitizeInner(value, new Set())
}
