# Plan: Linux and Docker machines on unkernel

[unkernel](https://github.com/pithings/unkernel) is a real Linux kernel compiled to WebAssembly, running unmodified arm64 programs. It could replace v86, the emulated 32-bit PC that runs Opcode's Linux and Docker machines today. This page records what was tried in December 2026, what works, and what's left before it could become the default.

## Try it

```bash
npm run build:unkernel     # Node 24 and network access; about 10 minutes
npm run dev
```

Open `http://localhost:5173/?engine=unkernel`. The browser remembers the choice; `?engine=v86` switches back. The images go to `public/unkernel/` (not in git): 55 MB for Linux and 153 MB for Docker, erofs compressed with zstd. The browser reads them lazily, in byte ranges, so a session only downloads what it touches. The GitHub Pages workflow builds them (cached while `toolchains/unkernel`, `toolchains/linux` and unkernel's version stay the same) and publishes them with the site.

## What's built

- `toolchains/unkernel/build.mjs` builds the two images. It boots unkernel's own Alpine image in Node, installs what the v86 images have (`toolchains/linux`: the tools, their manuals, the `student` account, the tutorial and its files), and packs the result. The Docker image adds:
  - Docker Engine, Compose and crun;
  - the bundled images, pulled through `mirror.gcr.io`;
  - `opcode-docker`, which starts Docker at boot, with its data on the data disk;
  - a `docker` command that waits for Docker to finish starting, so the prompt doesn't wait for it;
  - `opcode-docker-runtime`, a crun wrapper.

  The images are packed with zstd by Debian's `mkfs.erofs`, run in unkernel's Debian image (Ubuntu's and Alpine's have no zstd).
- `src/lib/linux/UnkernelMachine.svelte.js` is the engine. It has the same interface as `LinuxMachine`:
  - The terminal is a login shell on a pty (unkernel's kwtty), as `student`.
  - Changes are kept on a per-project data disk, in the origin private file system.
  - The preview reaches guest servers with the SDK's `vm.fetch()`.
  - Internet goes through the relay, as with v86.
- `src/lib/stores/linux.svelte.js` chooses the engine.

## Measured

In Chromium, with the dev server:

| | unkernel | v86 today |
| --- | --- | --- |
| Linux machine: kernel booted | 0.64 s (0.19 s after a reload) | — |
| Linux machine: prompt, from opening the page | 4.1 s (2.7 s after a reload) | a 42 MB download, then ~2 s |
| Docker machine: prompt | 4.8 s (3.9 s after a reload); Docker is ready ~28 s after the prompt the first time (it loads its images), ~13 s after a reload | a 139 MB download, then ~2 s (a snapshot taken after Docker started) |
| `docker run hello-world`, Docker started | 2.2 s | ~10 s |
| nginx with `-p 8080:80`, in the preview | yes | yes |
| `docker build`, Compose | yes (the classic builder) | yes |
| Images | arm64: nearly all official images, Node.js's included | 32-bit x86 only |
| `apk add python3`, through the relay | 8.4 s | slower |
| Memory, Docker machine (1 GB guest) | ~1.1 GB | ~1.6 GB |

The Linux tutorial, `man`, `sudo` (password `student`), files kept across reloads, internet through the relay, and the web preview all work.

## What's different

- **Running programs survive when the page was hidden first, or the project was switched.** When the page is hidden (another tab or app, then a closed tab or window), the machine is saved: a snapshot of its memory, in the origin private file system, with `vm.snapshot({ commit, hold })`. Then it waits. If the page comes back, the machine goes on and the snapshot is deleted; if not, the next start resumes it, with the same shell (a detachable session) and its programs. Switching projects saves it the same way. Saving takes 0.25 s for Linux and 1.4 s for Docker; resuming takes 0.3 s and 1 s. A reload of a visible page (F5) starts the machine again, from its files.
- **A snapshot is valid only with the data disk it was taken with.** unkernel checks; a machine that can't resume (another image, kernel, or a disk that changed) starts again from its files.
- **A reload loses the last couple of seconds.** The machine ends without a `sync`, so the machine writes changes back to the data disk within about 2 s (`vm.dirty_expire_centisecs`) instead of Linux's 30. Docker's images, containers and volumes are kept (on `/data`), as are the student's files.
- **Docker limits.** Containers can reach any device node, and `--memory` has no effect. Both come from the crun wrapper: unkernel's kernel has no `bpf(2)` for the device filter (`opcode-docker-runtime`). BuildKit needs `bpf(2)` too, so builds use the classic builder. unkernel's SMP kernel has a `bpf(2)` for device filters, which may lift both.
- **Servers must answer Range requests.** unkernel refuses an image from a server that doesn't. GitHub Pages, Vite and `scripts/server.mjs` (the Docker image's server) do; `scripts/precompress.mjs` leaves the images alone, and a range is always served from the file itself, not a compressed copy.
- **Not available yet:**
  - *Download* and opening `.opcode-linux` files: the data disk would need exporting, with the SDK's data-disk export and import.
  - The "saved" state in the status bar, which means "written to the data disk", or "snapshot taken" when the page was hidden.
- **Browsers:** unkernel needs JSPI: Chrome, Edge and Firefox, and Safari 27. Not yet tried on an iPhone.

## Before it could be the default

Done:

- Docker's data on the data disk: fast starts, and lasting images and containers.
- zstd images: 55 MB and 153 MB, from 110 MB and 351 MB.
- The images built in CI and published with the site (`.github/workflows/unkernel-images.yml`, which CI and the Pages workflow call). The self-hosted Docker image doesn't build them yet: run `npm run build:unkernel` before `docker build`.
- Machine snapshots, so running programs survive (above).
- End-to-end tests for both machines (`tests/e2e/unkernel.spec.js`): the tutorial, files across a reload, a resumed shell, Docker with a published port in the preview, and a build.
- Deleting a project deletes its snapshot and data disk; leftovers are cleaned up at start, as v86's saved machines are.

Left:

1. *Download* and shared machines (`.opcode-linux`). unkernel can import a data disk (`importDataDisk`, a kwsparse image) but not export one, so the machine would export its own changes (the overlay's upper layer, with Docker's data) and a new machine would take them in.
2. Test on an iPhone and an iPad, and in Safari, Firefox and Edge.
3. Decide what happens to machines saved with v86: keep v86 for them, or start them fresh.
