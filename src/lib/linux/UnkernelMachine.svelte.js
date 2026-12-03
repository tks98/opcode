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
//   reloads.
// - Running programs survive too, when the page was hidden first (another
//   tab, another app, a closed tab or window): the machine is saved then
//   (a snapshot of its memory, next to the data disk) and waits. If the page
//   comes back, it goes on and the snapshot is thrown away; if not, the next
//   start resumes it. A reload without hiding the page starts the machine
//   again, with its files as they were.
// - The terminal is a session on the guest (kwtty: a pty and a login shell).
// - The preview reaches servers in the guest with the SDK's vm.fetch().

import { networkSettings } from '../stores/network.svelte.js'
import { MACHINES } from './machines.js'
import { exposeOnHost } from './httpBridge.js'

const AUTOSAVE_MS = 30 * 1000
const SNAPSHOTS = 'opcode-machine-snapshots' // a folder in the origin private file system
const PORTS_MS = 2000
const RETRY_MS = 45 * 1000 // how long the preview asks a server that doesn't answer yet
const style = {
  dim: (text) => `\x1b[2m${text}\x1b[0m`,
  red: (text) => `\x1b[31m${text}\x1b[0m`,
}
const url = (path) => new URL(path, document.baseURI).href
const textOf = (value) => (value == null ? '' : typeof value === 'string' ? value : new TextDecoder().decode(value))

// Headers that describe one connection rather than the message.
const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'te', 'trailer', 'host', 'content-length', 'content-encoding'])

// A machine's snapshot (unkernel's encodeSnapshot()), one file per project.
async function snapshotFolder() {
  const root = await navigator.storage.getDirectory()
  return root.getDirectoryHandle(SNAPSHOTS, { create: true })
}

async function readSnapshot(projectId) {
  try {
    const file = await (await (await snapshotFolder()).getFileHandle(projectId)).getFile()
    return new Uint8Array(await file.arrayBuffer())
  } catch {
    return null // none
  }
}

async function writeSnapshot(projectId, bytes) {
  const writable = await (await (await snapshotFolder()).getFileHandle(projectId, { create: true })).createWritable()
  await writable.write(bytes)
  await writable.close()
}

/** Forget a project's machine snapshot, if it has one. */
export async function deleteSnapshot(projectId) {
  try {
    await (await snapshotFolder()).removeEntry(projectId)
  } catch {
    // None.
  }
}

/** Forget what a project's unkernel machine keeps: its snapshot and its data disk. */
export async function forgetUnkernelMachine(projectId) {
  await deleteSnapshot(projectId)
  try {
    const { resetDataDisk } = await import('unkernel/web')
    await resetDataDisk({ name: `opcode-${projectId}`, backend: 'opfs' })
  } catch (error) {
    console.warn('Could not delete the machine\'s data disk:', error)
  }
}

/** Forget the unkernel machines of projects that no longer exist (not in `projectIds`). */
export async function pruneUnkernelMachines(projectIds) {
  try {
    const root = await navigator.storage.getDirectory()
    const gone = new Set()
    for await (const name of (await snapshotFolder()).keys()) if (!projectIds.has(name)) gone.add(name)
    // The data disks: unkernel keeps them in kwdisk/<name>-<version>.
    const disks = await root.getDirectoryHandle('kwdisk').catch(() => null)
    if (disks) {
      for await (const name of disks.keys()) {
        const id = /^opcode-(.+)-v\d+$/.exec(name)?.[1]
        if (id && !projectIds.has(id)) gone.add(id)
      }
    }
    for (const id of gone) await forgetUnkernelMachine(id)
  } catch (error) {
    console.warn('Could not clean up saved machines:', error)
  }
}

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
  #held = null // while saved and waiting: { resume() }
  #onVisibility = () => {
    if (document.visibilityState === 'hidden') this.#suspend()
    else this.#resume()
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
      const { createKernel, decodeSnapshot } = await import('unkernel/web')
      const relay = networkSettings.relay
      const docker = this.#kind === 'docker'
      const started = performance.now()
      const options = {
        // In a worker: the page stays responsive, and the data disk can use
        // the origin private file system.
        worker: true,
        distro: url(`unkernel/opcode-${this.#kind}.erofs`),
        memoryMiB: docker ? 1024 : 512,
        disks: [{ kind: 'data', template: 'bundled', backend: 'opfs', name: this.#diskName }],
        net: relay ? { kind: 'net', backend: { kind: 'wisp', servers: relay } } : undefined,
      }
      // Resume the machine saved when the page was last hidden. One is used
      // once: whatever happens, the machine runs on past it.
      const saved = await readSnapshot(this.#projectId)
      let snapshot = null
      if (saved) {
        await deleteSnapshot(this.#projectId)
        try {
          snapshot = decodeSnapshot(saved)
          this.#vm = await createKernel({ ...options, restore: snapshot })
        } catch (error) {
          // Another image or kernel, or a data disk that changed since: start afresh.
          console.warn('unkernel: could not resume the saved machine, starting it again:', error)
          snapshot = null
        }
      }
      this.#vm ??= await createKernel(options)
      if (this.#closed) return this.#vm.stop?.()
      console.info(`unkernel: ${this.info.name} ${snapshot ? 'resumed' : 'booted'} in ${Math.round(performance.now() - started)} ms`)
      this.#vm.exited?.then(() => this.#onExit())
      this.status = 'running'
      document.addEventListener('visibilitychange', this.#onVisibility)
      if (snapshot) {
        await this.#reattach(snapshot)
        this.#startTimers()
        return
      }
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
      this.#startTimers()
    } catch (error) {
      this.#fail(error)
    } finally {
      this.progress = null
    }
  }

  #startTimers() {
    this.#timers.push(setInterval(() => this.save(), AUTOSAVE_MS))
    this.#timers.push(setInterval(() => this.#checkServers(), PORTS_MS))
  }

  // The student's terminal: a login shell on a pty of its own. When it ends
  // (exit, Ctrl+D), another one starts, as a terminal window would. It is
  // detachable: it lives on in a snapshot, for #reattach().
  async #openShell() {
    const pty = await this.#vm.spawn('/bin/bash', ['-l'], {
      pty: true,
      user: 'student',
      cwd: '/home/student',
      cols: this.#cols,
      rows: this.#rows,
      term: 'xterm-256color',
      detachable: true,
    })
    this.#read(pty)
  }

  // A resumed machine: take its terminal session back, or open another.
  async #reattach(snapshot) {
    const session = snapshot.ttys?.[0]
    if (session) {
      try {
        const pty = await this.#vm.attach(session)
        pty.resize(this.#cols, this.#rows)
        this.#read(pty)
        return
      } catch (error) {
        console.warn('unkernel: could not take the terminal back:', error)
      }
    }
    await this.#openShell()
  }

  #read(pty) {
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

  // The page was hidden: save the machine (a snapshot, written next to its
  // data disk) and keep it waiting, so that a closed tab resumes it as it
  // was. Coming back goes on; the snapshot is stale then and is removed first.
  #suspend() {
    if (this.status !== 'running' || this.#held || !this.#vm) return
    const projectId = this.#projectId
    let release
    const decision = new Promise((resolve) => (release = resolve))
    const held = {
      resume: async () => {
        await deleteSnapshot(projectId)
        release('continue')
      },
    }
    this.#held = held
    this.saving = true
    import('unkernel/web')
      .then(({ encodeSnapshot }) =>
        this.#vm.snapshot({
          commit: async (snapshot) => {
            const started = performance.now()
            await writeSnapshot(projectId, encodeSnapshot(snapshot))
            this.savedAt = Date.now()
            console.info(`unkernel: machine saved in ${Math.round(performance.now() - started)} ms`)
            this.saving = false
          },
          hold: (_, signal) => {
            signal.addEventListener('abort', () => release('stop'))
            // Back already while the snapshot was taken.
            if (document.visibilityState === 'visible') held.resume()
            return decision
          },
        }),
      )
      .catch((error) => console.warn('unkernel: could not save the machine:', error))
      .finally(() => {
        if (this.#held === held) this.#held = null
        this.saving = false
      })
  }

  #resume() {
    this.#held?.resume()
  }

  async #checkServers() {
    if (this.status !== 'running' || this.#held) return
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
      const safe = method === 'GET' || method === 'HEAD'
      const request = () =>
        this.#vm.fetch(`http://localhost:${port}${path || '/'}`, {
          method,
          headers: headers.filter(([name]) => !HOP_BY_HOP.has(name.toLowerCase())),
          body: safe ? undefined : body,
        })
      // A server that's starting (nginx behind docker run -p: Docker's proxy
      // listens before nginx does) refuses or drops the first connections:
      // ask again for a while, as v86's bridge does (fetchFromMachine).
      const deadline = Date.now() + RETRY_MS
      let response
      for (;;) {
        try {
          response = await request()
          break
        } catch (error) {
          if (!safe || !this.#vm || Date.now() + 500 >= deadline) throw error
          await new Promise((resolve) => setTimeout(resolve, 500))
        }
      }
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
    await deleteSnapshot(this.#projectId)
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
    if (!this.#vm || this.status !== 'running' || this.#held) return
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

  // `keep`: save the machine first (a snapshot it stops at), so that its
  // next start resumes it.
  async #stop({ keep = false } = {}) {
    this.#closed = true
    for (const timer of this.#timers) clearInterval(timer)
    this.#timers = []
    document.removeEventListener('visibilitychange', this.#onVisibility)
    const vm = this.#vm
    const running = this.status === 'running' && !this.#held
    this.#vm = null
    this.#pty = null
    if (!vm) return
    if (keep && running) {
      try {
        const { encodeSnapshot } = await import('unkernel/web')
        await vm.snapshot({ commit: (snapshot) => writeSnapshot(this.#projectId, encodeSnapshot(snapshot)) })
        return
      } catch (error) {
        console.warn('unkernel: could not save the machine:', error)
      }
    }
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

  /** Stop the machine. `save: false`: without saving it (a deleted project). */
  async close({ save = true } = {}) {
    await this.#stop({ keep: save })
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
