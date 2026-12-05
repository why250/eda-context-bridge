// Zero-dependency stdio MCP JSON-RPC 2.0 client for standalone verification
// and non-DSH runners. Reads project-scoped `.mcp.json` configurations without
// hard-coding host aliases, ports, or installation paths.

import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

export class McpTransportError extends Error {
  constructor(message, cause) {
    super(message)
    this.name = 'McpTransportError'
    if (cause !== undefined) this.cause = cause
  }
}

/**
 * Load a single MCP server launch specification from a project `.mcp.json` file.
 * @param {string} mcpJsonPath
 * @param {string} serverName
 * @returns {{ serverName: string, command: string, args: string[], env?: Record<string, string> }}
 */
export function loadMcpServerConfig(mcpJsonPath, serverName) {
  const raw = JSON.parse(readFileSync(mcpJsonPath, 'utf8'))
  const entry = raw?.mcpServers?.[serverName]
  if (!entry || typeof entry.command !== 'string' || !entry.command.trim()) {
    throw new Error(`MCP server "${serverName}" not found or missing command in ${mcpJsonPath}`)
  }
  return {
    serverName,
    command: entry.command,
    args: Array.isArray(entry.args) ? entry.args.map(String) : [],
    ...(entry.env && typeof entry.env === 'object' ? { env: entry.env } : {}),
  }
}

export class StdioMcpClient {
  #config
  #proc = null
  #rl = null
  #nextId = 1
  #pending = new Map()
  #initialized = false
  #initPromise = null
  #closed = false
  #stderrTail = ''

  constructor(config) {
    if (!config || typeof config.command !== 'string') {
      throw new Error('StdioMcpClient requires { command, args }')
    }
    this.#config = config
  }

  #failAllPending(err) {
    for (const { reject, cleanup } of this.#pending.values()) {
      cleanup()
      reject(err)
    }
    this.#pending.clear()
  }

  async connect({ signal } = {}) {
    if (this.#closed) {
      throw new McpTransportError('StdioMcpClient is closed')
    }
    if (this.#initialized) return
    if (this.#initPromise) return this.#initPromise

    this.#initPromise = (async () => {
      this.#proc = spawn(this.#config.command, this.#config.args ?? [], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        env: this.#config.env ? { ...process.env, ...this.#config.env } : process.env,
      })

      this.#proc.stderr.on('data', (chunk) => {
        this.#stderrTail = (this.#stderrTail + chunk.toString('utf8')).slice(-1024)
      })

      this.#proc.on('error', (err) => {
        this.#initialized = false
        this.#failAllPending(new McpTransportError(`MCP spawn error: ${err.message}`, err))
      })

      this.#proc.on('exit', (code, sig) => {
        this.#initialized = false
        this.#proc = null
        this.#failAllPending(
          new McpTransportError(`MCP server exited (code=${code}, signal=${sig})`)
        )
      })

      this.#rl = createInterface({ input: this.#proc.stdout, crlfDelay: Infinity })
      this.#rl.on('line', (line) => {
        const trimmed = line.trim()
        if (!trimmed) return
        let msg
        try {
          msg = JSON.parse(trimmed)
        } catch {
          return
        }
        if (msg && (typeof msg.id === 'number' || typeof msg.id === 'string')) {
          const entry = this.#pending.get(msg.id)
          if (entry) {
            this.#pending.delete(msg.id)
            entry.cleanup()
            if (msg.error) {
              entry.reject(
                new McpTransportError(`MCP RPC error ${msg.error.code}: ${msg.error.message}`)
              )
            } else {
              entry.resolve(msg.result)
            }
          }
        }
      })

      await this.#request(
        'initialize',
        {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'eda-context-bridge', version: '0.1.0' },
        },
        { signal }
      )
      this.#notify('notifications/initialized', {})
      this.#initialized = true
    })()

    try {
      await this.#initPromise
    } catch (err) {
      this.#initPromise = null
      await this.close()
      throw err
    }
  }

  #notify(method, params) {
    if (!this.#proc || !this.#proc.stdin.writable) {
      throw new McpTransportError('MCP stdin is not writable')
    }
    const payload = JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n'
    this.#proc.stdin.write(payload)
  }

  #request(method, params, { signal } = {}) {
    if (!this.#proc || !this.#proc.stdin.writable) {
      return Promise.reject(new McpTransportError('MCP transport is not connected'))
    }
    if (signal?.aborted) {
      return Promise.reject(new McpTransportError('MCP request aborted before send'))
    }

    const id = this.#nextId++
    return new Promise((resolve, reject) => {
      let onAbort = null
      const cleanup = () => {
        if (signal && onAbort) {
          signal.removeEventListener('abort', onAbort)
        }
      }
      if (signal) {
        onAbort = () => {
          this.#pending.delete(id)
          cleanup()
          reject(new McpTransportError('MCP request aborted'))
        }
        signal.addEventListener('abort', onAbort, { once: true })
      }
      this.#pending.set(id, { resolve, reject, cleanup })
      const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'
      this.#proc.stdin.write(payload, (err) => {
        if (err) {
          this.#pending.delete(id)
          cleanup()
          reject(new McpTransportError(`Failed to write MCP request: ${err.message}`, err))
        }
      })
    })
  }

  async callTool(name, args = {}, { signal } = {}) {
    await this.connect({ signal })
    return this.#request('tools/call', { name, arguments: args }, { signal })
  }

  async close() {
    this.#closed = true
    this.#initialized = false
    if (this.#rl) {
      this.#rl.close()
      this.#rl = null
    }
    if (this.#proc) {
      const p = this.#proc
      this.#proc = null
      try {
        p.stdin.end()
      } catch {}
      await new Promise((resolve) => {
        const killTimer = setTimeout(() => {
          try {
            p.kill('SIGKILL')
          } catch {}
          resolve()
        }, 1500)
        p.once('exit', () => {
          clearTimeout(killTimer)
          resolve()
        })
        try {
          p.kill()
        } catch {
          clearTimeout(killTimer)
          resolve()
        }
      })
    }
  }
}
