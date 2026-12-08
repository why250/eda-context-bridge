import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  buildL0FocusPythonQuery,
  configurePyReader,
  getConfiguredPyReader,
  normalizePyReader,
  probePyTemplateReadability,
} from '../src/provider-ads/index.mjs'
import { resolveProjectBindingConfig } from '../src/dsh-eda-context/mcp-bridge.mjs'

test('normalizePyReader validates allow-listed readers and rejects arbitrary commands', () => {
  assert.equal(normalizePyReader(null), null)
  assert.equal(normalizePyReader(undefined), null)
  assert.equal(normalizePyReader('  '), null)
  assert.equal(normalizePyReader('Python'), 'python')
  assert.equal(normalizePyReader('PowerShell'), 'powershell')
  assert.equal(normalizePyReader('pwsh'), 'pwsh')
  assert.throws(() => normalizePyReader('bash'), /Unsupported pyReader/)
  assert.throws(() => normalizePyReader('cmd /c calc'), /Unsupported pyReader/)
})

test('resolveProjectBindingConfig parses and validates pyReader from binding/plugin config', () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'edactx-pyreader-'))
  try {
    fs.writeFileSync(
      path.join(ws, '.mcp.json'),
      JSON.stringify({ mcpServers: { 'ads-synth': { command: 'node', args: ['-v'] } } }),
      'utf8'
    )
    fs.mkdirSync(path.join(ws, '.local'), { recursive: true })
    fs.writeFileSync(
      path.join(ws, '.local/eda-context-binding.json'),
      JSON.stringify({ serverName: 'ads-synth', pyReader: 'python' }),
      'utf8'
    )
    const okCfg = resolveProjectBindingConfig(ws)
    assert.equal(okCfg.ok, true)
    assert.equal(okCfg.pyReader, 'python')

    const overrideCfg = resolveProjectBindingConfig(ws, { pyReader: 'powershell' })
    assert.equal(overrideCfg.ok, true)
    assert.equal(overrideCfg.pyReader, 'powershell')

    fs.writeFileSync(
      path.join(ws, '.local/eda-context-binding.json'),
      JSON.stringify({ serverName: 'ads-synth', pyReader: 'invalid-shell' }),
      'utf8'
    )
    const badCfg = resolveProjectBindingConfig(ws)
    assert.equal(badCfg.ok, false)
    assert.equal(badCfg.reasonCode, 'invalid_py_reader')
  } finally {
    fs.rmSync(ws, { recursive: true, force: true })
  }
})

const PYTHON_READER = process.platform === 'win32' ? 'python' : 'python3'

test('configurePyReader loads all Python templates cleanly into cache', () => {
  const prevEnv = process.env.EDACTX_PY_READER
  try {
    const probe = probePyTemplateReadability('l0_focus.py', { pyReader: PYTHON_READER })
    assert.equal(probe.readerReadable, true)
    assert.equal(probe.readerError, null)

    configurePyReader(PYTHON_READER)
    const l0 = buildL0FocusPythonQuery()
    assert.ok(l0.includes('def _edactx_l0_probe():'))
    assert.equal(l0.includes('\0'), false)
  } finally {
    configurePyReader(prevEnv ? prevEnv : undefined)
  }
})
