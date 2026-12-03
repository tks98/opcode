import { existsSync } from 'node:fs'
import { expect, test } from '@playwright/test'

// The Linux and Docker machines on the unkernel engine (?engine=unkernel): a
// Linux kernel compiled to WebAssembly, running arm64 Alpine. Their images
// are built by `npm run build:unkernel` (CI's machines job); without them,
// these tests are skipped.
const images = (kind) => existsSync(new URL(`../../public/unkernel/opcode-${kind}.erofs`, import.meta.url))

function terminal(page) {
  const rows = page.locator('.terminal-area .xterm-rows')
  return {
    rows,
    async type(text) {
      await page.locator('.terminal-area .xterm-helper-textarea').focus()
      await page.keyboard.type(text)
      await page.keyboard.press('Enter')
    },
  }
}

// What a browser does when the tab is hidden (another tab, another app).
function setVisibility(page, state) {
  return page.evaluate((state) => {
    Object.defineProperty(document, 'visibilityState', { value: state, configurable: true })
    document.dispatchEvent(new Event('visibilitychange'))
  }, state)
}

test('boots a Linux machine on unkernel, keeps its files, and resumes running programs', async ({ page }) => {
  test.skip(!images('linux'), 'needs the unkernel images: npm run build:unkernel')
  await page.goto('/?engine=unkernel')
  await page.getByRole('button', { name: /Learn the Linux terminal/ }).click()

  const term = terminal(page)
  await expect(term.rows).toContainText('student@opcode:~$', { timeout: 60_000 })
  await expect(page.locator('.linux-workspace .status')).toContainText('Running')

  await term.type('uname -m; id -un')
  await expect(term.rows).toContainText('aarch64')
  await term.type('clear; tutorial')
  await expect(term.rows).toContainText('Lesson 1 of 12')
  await term.type('clear; man ls | head -3')
  await expect(term.rows).toContainText('LS(1)')

  // Files are kept on the data disk: across a reload, which starts the machine again.
  await term.type('echo "kept across reloads" > memo.txt')
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(page.locator('.linux-workspace .saved')).toContainText('Saved', { timeout: 30_000 })
  await page.reload()
  await expect(term.rows).toContainText('student@opcode:~$', { timeout: 60_000 })
  await term.type('cat memo.txt')
  await expect(term.rows).toContainText('kept across reloads')

  // A hidden page saves the machine and holds it: a tab closed then comes
  // back as it was, with the same shell and its programs running.
  await term.type('clear; export MARK=same-shell; sleep 9999 &')
  await expect(term.rows).toContainText('[1]')
  const saved = page.waitForEvent('console', { predicate: (message) => message.text().includes('machine saved'), timeout: 60_000 })
  await setVisibility(page, 'hidden')
  await saved
  await page.reload()
  await expect(term.rows).toContainText('student@opcode:~$', { timeout: 60_000 })
  await term.type('clear; echo "mark=$MARK"; jobs')
  await expect(term.rows).toContainText('mark=same-shell')
  await expect(term.rows).toContainText('sleep 9999')
})

test('runs Docker on unkernel: containers, published ports in the preview, and builds', async ({ page }) => {
  test.skip(!images('docker'), 'needs the unkernel images: npm run build:unkernel')
  test.setTimeout(300_000)
  await page.goto('/?engine=unkernel')
  await page.getByRole('button', { name: /Learn Docker/ }).click()

  const term = terminal(page)
  await expect(term.rows).toContainText('student@opcode:~$', { timeout: 60_000 })
  await term.type('clear; docker run --rm hello-world | head -2')
  await expect(term.rows).toContainText('Hello from Docker!', { timeout: 180_000 })

  await term.type('clear; docker run -d --name web -p 8080:80 nginx:alpine-slim > /dev/null && sleep 2 && curl -s localhost:8080 | grep -o "Welcome to nginx"')
  await expect(term.rows).toContainText('Welcome to nginx', { timeout: 120_000 })
  const preview = page.frameLocator('.preview-panel iframe')
  await expect(preview.locator('h1')).toHaveText('Welcome to nginx!', { timeout: 60_000 })

  await term.type('clear; cd ~/hello-web && docker build -q -t hello-web . > /dev/null && docker run --rm hello-web grep -o "Hello from a container" /usr/share/nginx/html/index.html')
  await expect(term.rows).toContainText('Hello from a container', { timeout: 120_000 })
})
