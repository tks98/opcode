// Builds Opcode's Linux machine images for unkernel (a Linux kernel compiled
// to WebAssembly, https://github.com/pithings/unkernel): its Alpine image with
// what toolchains/linux gives the v86 machines (the command-line tools and
// their manuals, the student account, the tutorial and its files) and, for
// the Docker variant, Docker with its images.
//
//   node toolchains/unkernel/build.mjs [linux|docker]
//     -> public/unkernel/opcode-<variant>.erofs (not in git)
//
// Needs Node 24 or later (unkernel's JSPI) and
// network access. It boots unkernel's own Alpine image, installs the packages
// with Alpine's apk inside it, and writes out what that changed (the root
// overlay's upper layer) next to the image's own files; the new image is
// those two, packed again.

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createKernel, directBackend, fetchDistro, fetchRoutes, nodeFs, wispBackend } from 'unkernel'

const variant = process.argv[2] ?? 'linux'
if (!['linux', 'docker'].includes(variant)) throw new Error(`Unknown variant ${variant}: linux or docker`)
if (Number(process.versions.node.split('.')[0]) < 24) throw new Error('Needs Node 24 or later (unkernel uses JSPI)')

const here = dirname(fileURLToPath(import.meta.url))
const v86 = join(here, '..', 'linux') // the v86 image's files, shared
const out = join(here, 'out')
const work = join(out, `work-${variant}`)
rmSync(work, { recursive: true, force: true })
mkdirSync(work, { recursive: true })

// What students get: the v86 image's list (toolchains/linux/build.sh).
const PACKAGES = [
  'bash', 'bash-completion', 'coreutils', 'findutils', 'grep', 'sed', 'gawk', 'diffutils', 'patch',
  'less', 'nano', 'vim', 'tree', 'htop', 'procps-ng', 'psmisc', 'util-linux-misc',
  'shadow', 'sudo', 'tar', 'gzip', 'xz', 'zip', 'unzip', 'bzip2', 'tmux', 'git', 'figlet',
  'curl', 'ca-certificates', 'openssh-client-default', 'mandoc', 'man-pages',
  'bash-doc', 'coreutils-doc', 'findutils-doc', 'grep-doc', 'sed-doc', 'gawk-doc', 'diffutils-doc',
  'less-doc', 'nano-doc', 'tree-doc', 'htop-doc', 'procps-ng-doc', 'psmisc-doc', 'tar-doc',
  'gzip-doc', 'sudo-doc', 'tmux-doc', 'git-doc', 'shadow-doc', 'curl-doc',
]
// Docker: the engine, Compose, crun (runc needs bpf(2), which unkernel's
// kernel leaves out; see opcode-docker-runtime) and jq for its wrapper.
const DOCKER_PACKAGES = ['docker-engine', 'docker-cli', 'docker-cli-compose', 'docker-bash-completion', 'crun', 'jq']
// Images that come with the Docker machine (pulled through Google's Docker
// Hub mirror, which doesn't rate-limit shared addresses).
const DOCKER_IMAGES = ['hello-world', 'alpine', 'busybox', 'nginx:alpine-slim']

const distro = await fetchDistro('alpine')
const mirror = 'http://dl-cdn.alpinelinux.org/alpine/v3.24'
// apk's downloads go through this side's fetch(), and so through its proxy if
// it has one (NODE_USE_ENV_PROXY=1). Docker's pulls need TCP: this machine's
// sockets, or a Wisp relay (OPCODE_BUILD_WISP=ws://...) where they're blocked.
const tcp = process.env.OPCODE_BUILD_WISP ? wispBackend(process.env.OPCODE_BUILD_WISP) : directBackend()
const net = fetchRoutes(variant === 'docker' ? tcp : undefined, {
  'dl-cdn.alpinelinux.org': 'https://dl-cdn.alpinelinux.org',
})
let vm = await createKernel({
  distro,
  memoryMiB: variant === 'docker' ? 2048 : 1024,
  net,
  mounts: { '/out': nodeFs(work), '/src': nodeFs(v86) },
})

async function root(script, label) {
  const started = performance.now()
  console.log(`--> ${label}`)
  const result = await Promise.race([
    vm.exec('sh', ['-ec', script], { user: 'root' }),
    new Promise((_, reject) => setTimeout(() => reject(new Error(`${label}: no answer in 15 minutes`)), 15 * 60_000)),
  ])
  const text = (v) => (typeof v === 'string' ? v : new TextDecoder().decode(v ?? new Uint8Array()))
  const output = (text(result.stdout) + text(result.stderr)).trim()
  console.log(`==> ${label} (${((performance.now() - started) / 1000).toFixed(1)} s)`)
  if (result.exitCode !== 0) {
    console.error(output)
    throw new Error(`${label} failed with ${result.exitCode}`)
  }
  return output
}

await root(
  `printf '%s/main\\n%s/community\\n' ${mirror} ${mirror} > /etc/apk/repositories
   apk update -q
   # The real sudo, as on the v86 machines, instead of doas's shim.
   apk del -q doas-sudo-shim
   apk add -q ${[...PACKAGES, ...(variant === 'docker' ? DOCKER_PACKAGES : [])].join(' ')}`,
  'Installing packages',
)

await root(
  `# The student account, as on the v86 machines (password: student).
   adduser -D -s /bin/bash -g Student student
   for g in wheel audio video input users; do addgroup student $g; done
   echo student:student | chpasswd
   sed -i 's#^root:x:0:0:root:/root:/bin/sh#root:x:0:0:root:/root:/bin/bash#' /etc/passwd
   cp /src/overlay/etc/sudoers.d/wheel /etc/sudoers.d/wheel
   # unkernel's poweroff and reboot ask sudo -n; let them through.
   echo '%wheel ALL=(ALL) NOPASSWD: /sbin/poweroff, /sbin/reboot, /sbin/halt' > /etc/sudoers.d/kw-power
   chmod 440 /etc/sudoers.d/*
   echo 'permit nopass student' > /etc/doas.d/opcode.conf; chmod 400 /etc/doas.d/opcode.conf
   echo opcode > /etc/hostname
   cp /src/overlay/etc/motd /etc/motd
   cp /src/overlay/etc/profile.d/opcode.sh /etc/profile.d/opcode.sh
   install -m 755 /src/overlay/usr/local/bin/tutorial /usr/local/bin/tutorial
   cp -a /src/home/. /home/student/
   sh /src/make-tutorial-files.sh /home/student/tutorial
   makewhatis /usr/share/man 2>/dev/null || true`,
  'Setting up the student account and the tutorial',
)

if (variant === 'docker') {
  const runtime = readFileSync(join(here, 'opcode-docker-runtime'))
  writeFileSync(join(work, 'opcode-docker-runtime'), runtime)
  writeFileSync(join(work, 'opcode-docker'), readFileSync(join(here, 'opcode-docker')))
  writeFileSync(join(work, 'docker-wrapper'), readFileSync(join(here, 'docker-wrapper')))
  await root(
    `install -D -m 755 /out/opcode-docker-runtime /usr/local/libexec/opcode-docker-runtime
     install -D -m 755 /out/opcode-docker /usr/local/sbin/opcode-docker
     install -D -m 755 /out/docker-wrapper /usr/local/bin/docker
     install -m 755 /src/overlay-docker/usr/local/bin/tutorial /usr/local/bin/tutorial
     cp -a /src/home-docker/. /home/student/
     addgroup student docker
     mkdir -p /etc/docker
     cat > /etc/docker/daemon.json <<'EOF'
{
  "registry-mirrors": ["https://mirror.gcr.io"],
  "runtimes": { "opcode": { "path": "/usr/local/libexec/opcode-docker-runtime" } },
  "default-runtime": "opcode",
  "default-cgroupns-mode": "host",
  "ip6tables": false
}
EOF
     # BuildKit needs bpf(2) too: builds use the classic builder.
     printf 'export DOCKER_BUILDKIT=0 COMPOSE_BAKE=false\\n' > /etc/profile.d/docker.sh
     /usr/local/sbin/opcode-docker
     for image in ${DOCKER_IMAGES.join(' ')}; do docker pull -q $image; done
     mkdir -p /var/lib/opcode
     docker save -o /var/lib/opcode/images.tar ${DOCKER_IMAGES.join(' ')}
     # Stop Docker: its state is in a tmpfs that the image doesn't keep.
     kill $(cat /run/docker.pid) 2>/dev/null; sleep 2`,
    'Installing Docker and its images',
  )
}

await root(
  `chown -R student:student /home/student
   rm -rf /var/cache/apk/* /root/.ash_history /root/.cache
   echo opcode${variant === 'docker' ? 'docker' : ''} > /usr/lib/kw-distro
   # What the build changed (the overlay's upper layer), and the image under it.
   u=/run/kw-lower/kw/tmp/upper
   cd $u
   find . -mindepth 1 -type c > /out/whiteouts
   find . -mindepth 1 ! -type c > /out/changed
   tar -cf /out/upper.tar --no-recursion --numeric-owner -T /out/changed
   tar -cf /out/distro.tar --numeric-owner -C /run/kw-lower/kw/distro .`,
  'Exporting the file system',
)
vm.write('poweroff\n')
await Promise.race([vm.exited, new Promise((resolve) => setTimeout(resolve, 10_000))])

// The new tree: the image's files, minus what the build deleted, plus what it
// added or changed. Then a fresh erofs, labelled kwroot as unkernel expects.
const stage = join(work, 'stage')
mkdirSync(stage)
execFileSync('tar', ['-xpf', join(work, 'distro.tar'), '-C', stage, '--numeric-owner'])
for (const path of readFileSync(join(work, 'whiteouts'), 'utf8').split('\n').filter(Boolean)) {
  rmSync(join(stage, path), { recursive: true, force: true })
}
execFileSync('tar', ['-xpf', join(work, 'upper.tar'), '-C', stage, '--numeric-owner'])
const id = createHash('sha256').update(readFileSync(join(work, 'upper.tar'))).digest('hex').slice(0, 12)
writeFileSync(join(stage, 'usr/lib/kw-image'), `opcode-${variant}-${id}\n`)

const images = join(here, '..', '..', 'public', 'unkernel')
mkdirSync(images, { recursive: true })
const image = join(images, `opcode-${variant}.erofs`)
rmSync(image, { force: true })
// Packed with zstd: the one compression unkernel's kernel reads in erofs (not
// lz4, lzma or deflate). Ubuntu's and Alpine's erofs-utils have no zstd, but
// Debian's has, so it runs in unkernel's Debian image, from a tar of the tree
// (which keeps its owners and modes). Browsers read the image lazily, in byte
// ranges: a session downloads what it touches.
execFileSync('tar', ['-cf', join(work, 'stage.tar'), '--numeric-owner', '-C', stage, '.'])
const packer = await createKernel({
  distro: await fetchDistro('debian'),
  memoryMiB: 1024,
  net: fetchRoutes(undefined, { 'deb.debian.org': 'https://deb.debian.org' }),
  mounts: { '/out': nodeFs(work) },
})
vm = packer
await root(
  `apt-get update -qq
   DEBIAN_FRONTEND=noninteractive apt-get install -y -qq erofs-utils > /dev/null
   mkfs.erofs --quiet -zzstd -C65536 -L kwroot -T 0 --tar=f /out/image.erofs /out/stage.tar`,
  'Packing the image (mkfs.erofs, zstd)',
)
execFileSync('mv', [join(work, 'image.erofs'), image])
console.log(`==> ${image}: ${(statSync(image).size / 1e6).toFixed(1)} MB (${readdirSync(stage).length} top-level entries)`)
if (!process.env.KEEP_WORK) rmSync(work, { recursive: true, force: true })
// The kernel keeps Node running after it powers off.
process.exit(existsSync(image) ? 0 : 1)
