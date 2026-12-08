import test from 'node:test'
import assert from 'node:assert/strict'

import { sanitizeLosslessJson } from '../src/context-core/index.mjs'
import { defineReadTool } from '../src/dsh-eda-context/tool-helper.mjs'
import { EDACTX_JSON_PREFIX, extractPrefixedJson } from '../src/provider-ads/queries.mjs'

function assertStrictLosslessJson(value, path = '$') {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return
  if (typeof value === 'number') {
    assert.ok(Number.isFinite(value), `${path} must be finite`)
    assert.ok(!Object.is(value, -0), `${path} must not be -0`)
    return
  }
  assert.equal(typeof value, 'object', `${path} must be object/primitive`)
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      assert.ok(Object.hasOwn(value, i), `${path}[${i}] must not be sparse`)
      assertStrictLosslessJson(value[i], `${path}[${i}]`)
    }
    return
  }
  const proto = Object.getPrototypeOf(value)
  assert.ok(proto === Object.prototype || proto === null, `${path} must have plain object prototype`)
  for (const [k, v] of Object.entries(value)) {
    assertStrictLosslessJson(v, `${path}.${k}`)
  }
}

test('sanitizeLosslessJson normalizes -0, non-finite numbers, undefined, sparse holes, and cycles', () => {
  const shared = { val: -0 }
  const cyclic = { name: 'cycle' }
  cyclic.self = cyclic

  const sparse = []
  sparse[1] = -0
  sparse[2] = undefined

  const raw = {
    negZero: -0,
    nanVal: Number.NaN,
    infVal: Number.POSITIVE_INFINITY,
    ninfVal: Number.NEGATIVE_INFINITY,
    omitMe: undefined,
    fnMe: () => 1,
    big: 12345678901234567890n,
    date: new Date('2026-12-08T00:00:00.000Z'),
    nested: [-0, { re: -0, im: 1.5, drop: undefined }],
    sharedA: shared,
    sharedB: shared,
    sparse,
    cyclic,
  }

  const clean = sanitizeLosslessJson(raw)
  assertStrictLosslessJson(clean)

  assert.ok(Object.is(clean.negZero, 0))
  assert.equal(clean.nanVal, null)
  assert.equal(clean.infVal, null)
  assert.equal(clean.ninfVal, null)
  assert.equal(Object.hasOwn(clean, 'omitMe'), false)
  assert.equal(Object.hasOwn(clean, 'fnMe'), false)
  assert.equal(clean.big, '12345678901234567890')
  assert.equal(clean.date, '2026-12-08T00:00:00.000Z')
  assert.ok(Object.is(clean.nested[0], 0))
  assert.ok(Object.is(clean.nested[1].re, 0))
  assert.equal(Object.hasOwn(clean.nested[1], 'drop'), false)
  assert.ok(Object.is(clean.sharedA.val, 0))
  assert.ok(Object.is(clean.sharedB.val, 0))
  assert.deepEqual(clean.sparse, [null, 0, null])
  assert.deepEqual(clean.cyclic, { name: 'cycle', self: null })
  assert.equal(sanitizeLosslessJson(undefined), null)
})

test('defineReadTool sanitizes tool outputs against -0 and undefined fields', async () => {
  const tool = defineReadTool({
    name: 'ads_mock_lossless',
    description: 'Mock tool returning -0 and undefined',
    parameters: {},
    async execute() {
      return {
        ok: true,
        blocks: [
          {
            stats: { VIN: { first: { re: -0, im: 0 }, min: -0 } },
            samples: [{ VIN: { re: -0, phase_deg: -0 }, optionalField: undefined }],
          },
        ],
        absent: undefined,
      }
    },
  })

  const out = await tool.execute({}, {})
  assertStrictLosslessJson(out)
  assert.ok(Object.is(out.blocks[0].stats.VIN.first.re, 0))
  assert.ok(Object.is(out.blocks[0].stats.VIN.min, 0))
  assert.ok(Object.is(out.blocks[0].samples[0].VIN.re, 0))
  assert.ok(Object.is(out.blocks[0].samples[0].VIN.phase_deg, 0))
  assert.equal(Object.hasOwn(out.blocks[0].samples[0], 'optionalField'), false)
  assert.equal(Object.hasOwn(out, 'absent'), false)
})

test('extractPrefixedJson strips negative zero parsed from remote JSON stdout', () => {
  const stdout = `noise line\n${EDACTX_JSON_PREFIX}{"ok":true,"samples":[{"re":-0.0,"im":-0,"arr":[-0.0,1.25]}]}\n`
  const parsed = extractPrefixedJson(stdout)
  assertStrictLosslessJson(parsed)
  assert.ok(Object.is(parsed.samples[0].re, 0))
  assert.ok(Object.is(parsed.samples[0].im, 0))
  assert.ok(Object.is(parsed.samples[0].arr[0], 0))
  assert.equal(parsed.samples[0].arr[1], 1.25)
})
