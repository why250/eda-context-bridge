// Zero-dependency DSH tool parameter compiler & wrapper matching the DSH
// `@deepseek-ai/dsh-tools` object-rooted JSON Schema contract (verified against
// DSH 0.2.1-rc.5 / 0.2.3-alpha.3). Works when loaded by absolute path via
// `--patch` without requiring external package resolution.

import { sanitizeLosslessJson } from '../context-core/index.mjs'

export { sanitizeLosslessJson }

const SCALAR_TYPES = new Set(['string', 'number', 'integer', 'boolean'])

export function compileToolParameters(spec = {}) {
  const properties = {}
  const required = []
  for (const [key, raw] of Object.entries(spec)) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error(`parameters.${key} must be a schema object`)
    }
    if (!SCALAR_TYPES.has(raw.type)) {
      throw new Error(`parameters.${key}.type must be string/number/integer/boolean`)
    }
    if (Object.hasOwn(raw, 'required')) {
      if (raw.required !== true) {
        throw new Error(`parameters.${key}.required must be true when present`)
      }
      required.push(key)
    }
    const prop = {}
    for (const [k, v] of Object.entries(raw)) {
      if (k !== 'required') prop[k] = v
    }
    properties[key] = prop
  }
  const schema = { type: 'object', properties }
  if (required.length > 0) schema.required = required
  return schema
}

export function validateToolArgs(schema, args) {
  const value = args && typeof args === 'object' && !Array.isArray(args) ? args : {}
  const errors = []
  for (const req of schema.required ?? []) {
    if (value[req] === undefined || value[req] === null) {
      errors.push(`missing required parameter "${req}"`)
    }
  }
  for (const [key, prop] of Object.entries(schema.properties ?? {})) {
    const v = value[key]
    if (v === undefined || v === null) continue
    if (prop.type === 'string' && typeof v !== 'string') errors.push(`"${key}" must be a string`)
    if (prop.type === 'integer' && !Number.isInteger(v)) errors.push(`"${key}" must be an integer`)
    if (prop.type === 'number' && (typeof v !== 'number' || !Number.isFinite(v))) errors.push(`"${key}" must be a number`)
    if (prop.type === 'boolean' && typeof v !== 'boolean') errors.push(`"${key}" must be a boolean`)
  }
  return errors
}

export function defineReadTool({ name, description, parameters = {}, execute }) {
  const compiled = compileToolParameters(parameters)
  return {
    name,
    description,
    parameters: compiled,
    output: {
      schema: {
        type: 'object',
        properties: { ok: { type: 'boolean' } },
        additionalProperties: true,
      },
      render: (_args, value) => [
        {
          type: 'text',
          text: typeof value === 'string' ? value : JSON.stringify(value, null, 2),
        },
      ],
    },
    async execute(args, exec) {
      const errors = validateToolArgs(compiled, args)
      if (errors.length > 0) {
        throw new Error(`Invalid arguments for ${name}: ${errors.join('; ')}`)
      }
      const result = await execute(args ?? {}, exec)
      return sanitizeLosslessJson(result)
    },
  }
}
