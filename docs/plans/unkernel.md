# Plan: Linux and Docker machines on unkernel

[unkernel](https://github.com/pithings/unkernel) is a real Linux kernel compiled to WebAssembly, running unmodified arm64 programs. It could replace v86, the emulated 32-bit PC that runs Opcode's Linux and Docker machines today. This page records what was tried in December 2026, what works, and what's left before it could become the default.

## Try it

```bash
npm run build:unkernel     # Node 24 and mkfs.erofs (erofs-utils); a few minutes
npm run dev
```

Open `http://localhost:5173/?engine=unkernel`. The browser remembers the choice; `?engine=v86` switches back. The images go to `public/unkernel/` (not in git): 110 MB for Linux and 350 MB for Docker, uncompressed. The browser reads them lazily, in byte ranges, so a session only downloads what it touches.

## What's built

- `toolchains/unkernel/build.mjs` builds the two images. It boots unkernel's own Alpine image in Node, installs what the v86 images have (`toolchains/linux`: the tools, their manuals, the `student` account, the tutorial and its files), and packs the result. The Docker image adds:
  - Docker Engine, Compose and crun;
  - the bundled images, pulled through `mirror.gcr.io`;
  - `opcode-docker`, which starts Docker at boot;
  - `opcode-docker-runtime`, a crun wrapper.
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
| Docker machine: prompt | 24 s (Docker starting and loading its images) | a 139 MB download, then ~2 s (a snapshot taken after Docker started) |
| `docker run hello-world` | 2.2 s | ~10 s |
| nginx with `-p 8080:80`, in the preview | yes | yes |
| `docker build`, Compose | yes (the classic builder) | yes |
| Images | arm64: nearly all official images, Node.js's included | 32-bit x86 only |
| `apk add python3`, through the relay | 8.4 s | slower |
| Memory, Docker machine (1 GB guest) | ~1.1 GB | ~1.6 GB |

The Linux tutorial, `man`, `sudo` (password `student`), files kept across reloads, internet through the relay, and the web preview all work.

## What's different

- **Running programs don't survive a reload.** v86 saves a snapshot of the whole machine, so a student comes back to a running `nano` or server. unkernel keeps the files, and the machine starts again. unkernel can snapshot too (`vm.snapshot()`), which could bring this back.
- **Docker's images and containers last until the machine stops.** Docker's data is in a tmpfs, because overlay can't stack on the root overlay. The bundled images are loaded again at each start, which is most of the 24 s. unkernel's Debian image keeps Docker's data on the data disk instead, which would make later starts fast and keep students' images.
- **Docker limits.** Containers can reach any device node, and `--memory` has no effect. Both come from the crun wrapper: unkernel's kernel has no `bpf(2)` for the device filter (`opcode-docker-runtime`). BuildKit needs `bpf(2)` too, so builds use the classic builder. unkernel's SMP kernel has a `bpf(2)` for device filters, which may lift both.
- **The images are uncompressed.** unkernel's kernel reads erofs's zstd but not lz4 or lzma, and Ubuntu's erofs-utils has no zstd. A zstd build of mkfs.erofs (unkernel's own build makes one) would roughly halve them.
- **Not available yet:**
  - *Download* and opening `.opcode-linux` files: the data disk would need exporting, with the SDK's data-disk export and import.
  - The "saved" state in the status bar, which now means "written to the data disk".
- **Browsers:** unkernel needs JSPI: Chrome, Edge and Firefox, and Safari 27. Not yet tried on an iPhone.

## Before it could be the default

1. Build the images in CI and publish them with the site. They're too big for git. The Pages workflow would need Node 24 and erofs-utils, with a cache keyed on `toolchains/unkernel`.
2. Keep Docker's data on the data disk, for fast starts and lasting images.
3. Machine snapshots (`vm.snapshot()`), so running programs survive reloads; then *Download* and shared machines.
4. Test on an iPhone and an iPad, and in Safari, Firefox and Edge.
5. An end-to-end test for each machine on the new engine.
6. zstd images.
7. Decide what happens to machines saved with v86: keep v86 for them, or start them fresh.
