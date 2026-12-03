// A Linux machine on unkernel (https://github.com/pithings/unkernel): a real
// Linux kernel compiled to WebAssembly, running unmodified arm64 Alpine Linux.
// An alternative to LinuxMachine's v86 PC, tried with ?engine=unkernel: it
// boots in under a second from an image read lazily over HTTP, and Docker
// runs 64-bit images on it.
//
// Same interface as LinuxMachine (attach, detach, input, resize, start,
// save, reset, close, servers, exposePort), so the workspace, the terminal
// and the preview work with either.
//
// - The image is toolchains/unkernel's build (public/unkernel/), served with
//   Range requests; only what a session reads is downloaded.
// - What the student changes is kept on a data disk of its own per project,
//   in the origin private file system (unkernel's data disk), and survives
//   reloads. Unlike v86's snapshots, running programs don't: a reload starts
//   the machine again with its files as they were.
// - The terminal is a session on the guest (kwtty: a pty and a login shell).
// - The preview reaches servers in the guest with the SDK's vm.fetch().

import { networkSettings } from '../stores/network.svelte.js'
import { MACHINES } from './machines.js'
import { exposeOnHost } from './httpBridge.js'

const AUTOSAVE_MS = 30 * 1000
const PORTS_MS = 2000
const style = {
  dim: (text) => `\x1b[2m${text}\x1b[0m`,
  red: (text) => `\x1b[31m${text}\x1b[0m`,
}
const url = (path) => new URL(path, document.baseURI).href
const textOf = (value) => (value == null ? '' : typeof value === 'string' ? value : new TextDecoder().decode(value))

// Headers that describe one connection rather than the message.
const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'te', 'trailer', 'host', 'content-length', 'content-encoding'])

/** Ports with a TCP server listening on every address, from /proc/net/tcp and tcp6. */
export function listeningPorts(procNetTcp) {
  const ports = new Set()
  for (const line of procNetTcp.split('\n')) {
    const fields = line.trim().split(/\s+/)
    if (fields[3] !== '0A') continue // LISTEN
    const [address, port] = fields[1]?.split(':') ?? []
    if (/^0+$/.test(address ?? '')) ports.add(parseInt(port, 16))
  }
  return [...ports].filter((port) => port > 0 && port < 65536).sort((a, b) => a - b)
}

export class UnkernelMachine {
  status = $state('idle') // idle | loading | running | stopped | error
  progress = $state(null)
  error = $state(null)
  savedAt = $state(null)
  saving = $state(false)
  offlineHardware = false
  servers = $state([])

  #projectId
  #kind
  #vm = null
  #pty = null
  #view = null
  #pending = []
  #cols = 80
  #rows = 24
  #startPromise = null
  #closed = false
  #timers = []
  #onVisibility = () => {
    if (document.visibilityState === 'hidden') this.save()
  }

  constructor(projectId, kind = 'linux') {
    this.#projectId = projectId
    this.#kind = kind
  }

  get projectId() {
    return this.#projectId
  }

  get kind() {
    return this.#kind
  }

  get info() {
    return MACHINES[this.#kind]
  }

  get engine() {
    return 'unkernel'
  }

  // The data disk that keeps this project's changes (see unkernel's
  // openDataDisk): one per project.
  get #diskName() {
    return `opcode-${this.#projectId}`
  }

  // --------------------------------------------------------------------
  // Terminal view interface
  // --------------------------------------------------------------------

  attach(view) {
    this.#view = view
    for (const chunk of this.#pending) view.write(chunk)
    this.#pending = []
  }

  detach(view) {
    if (this.#view === view) this.#view = null
  }

  #write(data) {
    if (this.#view) this.#view.write(data)
    else this.#pending.push(data)
  }

  input(data) {
    if (this.status === 'stopped') {
      this.#startPromise = null
      this.start()
      return
    }
    if (this.status === 'running') this.#pty?.write(data).catch(() => {})
  }

  resize(cols, rows) {
    this.#cols = cols
    this.#rows = rows
    // The foreground program gets SIGWINCH, as on a real terminal.
    if (this.#pty) this.#pty.resize(cols, rows)
  }

  handleOsc() {}

  // --------------------------------------------------------------------
  // Lifecycle
  // --------------------------------------------------------------------

  start() {
    this.#startPromise ??= this.#start()
    return this.#startPromise
  }

  async #start() {
    this.status = 'loading'
    this.error = null
    this.progress = { label: this.info.name, phase: 'loading', percent: null }
    try {
      const { createKernel } = await import('unkernel/web')
      const relay = networkSettings.relay
      const docker = this.#kind === 'docker'
      const started = performance.now()
      this.#vm = await createKernel({
        // In a worker: the page stays responsive, and the data disk can use
        // the origin private file system.
        worker: true,
        distro: url(`unkernel/opcode-${this.#kind}.erofs`),
        memoryMiB: docker ? 1024 : 512,
        disks: [{ kind: 'data', template: 'bundled', backend: 'opfs', name: this.#diskName }],
        net: relay ? { kind: 'net', backend: { kind: 'wisp', servers: relay } } : undefined,
      })
      if (this.#closed) return this.#vm.stop?.()
      console.info(`unkernel: ${this.info.name} booted in ${Math.round(performance.now() - started)} ms`)
      this.#vm.exited?.then(() => this.#onExit())
      this.status = 'running'
      // A reload ends the machine without a sync: write changes to the data
      // disk within about 2 s, not Linux's usual 30, so little is lost.
      this.#vm
        .exec('sysctl', ['-q', '-w', 'vm.dirty_expire_centisecs=200', 'vm.dirty_writeback_centisecs=100'], { user: 'root' })
        .catch((error) => console.error('Could not set the write-back delay:', error))
      if (docker) {
        // As root, in the background: the shell is ready at once, and the
        // docker command waits for Docker to finish starting (its wrapper,
        // toolchains/unkernel/docker-wrapper).
        this.#vm.exec('/usr/local/sbin/opcode-docker', [], { user: 'root' }).catch((error) => console.error('Docker did not start:', error))
      }
      await this.#openShell()
      this.#timers.push(setInterval(() => this.save(), AUTOSAVE_MS))
      this.#timers.push(setInterval(() => this.#checkServers(), PORTS_MS))
      document.addEventListener('visibilitychange', this.#onVisibility)
    } catch (error) {
      this.#fail(error)
    } finally {
      this.progress = null
    }
  }

  // The student's terminal: a login shell on a pty of its own. When it ends
  // (exit, Ctrl+D), another one starts, as a terminal window would.
  async #openShell() {
    const pty = await this.#vm.spawn('/bin/bash', ['-l'], {
      pty: true,
      user: 'student',
      cwd: '/home/student',
      cols: this.#cols,
      rows: this.#rows,
      term: 'xterm-256color',
    })
    this.#pty = pty
    this.#view?.focus?.()
    const reader = pty.output.getReader()
    ;(async () => {
      try {
        for (;;) {
          const { value, done } = await reader.read()
          if (done) break
          this.#write(value)
        }
      } catch {
        // The machine stopped.
      }
      if (this.#pty === pty && this.status === 'running' && !this.#closed) {
        this.#write(style.dim('\r\n[The shell ended. Starting a new one.]\r\n'))
        this.#openShell().catch((error) => this.#fail(error))
      }
    })()
  }

  async #checkServers() {
    if (this.status !== 'running') return
    try {
      const result = await this.#vm.exec('cat', ['/proc/net/tcp', '/proc/net/tcp6'])
      const ports = listeningPorts(textOf(result.stdout))
      if (ports.join() !== this.servers.join()) this.servers = ports
    } catch {
      // Busy or stopping: next time.
    }
  }

  /** Show the server on `port` in the machine at a preview host. Resolves with { url, close() }. */
  async exposePort(port, host) {
    await this.start()
    if (!this.#vm) throw new Error('The machine is not running.')
    return exposeOnHost(host, async ({ method, path, headers, body }) => {
      const response = await this.#vm.fetch(`http://localhost:${port}${path || '/'}`, {
        method,
        headers: headers.filter(([name]) => !HOP_BY_HOP.has(name.toLowerCase())),
        body: method === 'GET' || method === 'HEAD' ? undefined : body,
      })
      return {
        status: response.status,
        statusText: response.statusText,
        headers: [...response.headers].filter(([name]) => !HOP_BY_HOP.has(name.toLowerCase())),
        body: new Uint8Array(await response.arrayBuffer()),
      }
    })
  }

  #onExit() {
    if (this.#closed) return
    this.status = 'stopped'
    this.servers = []
    this.#pty = null
    this.#vm = null
    this.#write(`\r\n${style.dim('[The machine is powered off. Press any key to start it again.]')}\r\n`)
  }

  /** Throw away this machine's changes and start a fresh one. */
  async reset() {
    await this.#stop()
    const { resetDataDisk } = await import('unkernel/web')
    await resetDataDisk({ name: this.#diskName, backend: 'opfs' })
    this.savedAt = null
    this.#closed = false
    this.#startPromise = null
    this.#write('\x1b[H\x1b[2J\x1b[3J')
    return this.start()
  }

  async exportFile() {
    throw new Error('Downloading a machine is not available with the unkernel engine yet.')
  }

  /** Write the machine's changes to its data disk. */
  async save() {
    if (!this.#vm || this.status !== 'running') return
    this.saving = true
    try {
      await this.#vm.sync()
      this.savedAt = Date.now()
    } catch (error) {
      console.error('Could not save the Linux machine:', error)
    } finally {
      this.saving = false
    }
  }

  async #stop() {
    this.#closed = true
    for (const timer of this.#timers) clearInterval(timer)
    this.#timers = []
    document.removeEventListener('visibilitychange', this.#onVisibility)
    const vm = this.#vm
    this.#vm = null
    this.#pty = null
    if (!vm) return
    try {
      await vm.sync()
    } catch {
      // Already stopped.
    }
    try {
      await vm.stop()
    } catch {
      // Already stopped.
    }
  }

  async close() {
    await this.#stop()
  }

  #fail(error) {
    console.error(error)
    this.status = 'error'
    this.error = error?.message || String(error)
    this.progress = null
    this.#startPromise = null
    this.#write(`\r\n${style.red(`Could not start the ${this.info.name} machine: ${this.error}`)}\r\n`)
  }
}
