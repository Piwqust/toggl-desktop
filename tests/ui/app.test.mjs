// The built app itself, end to end: the real exe with its real webviews, never showing a window
// (--headless), on a throwaway profile, with Toggl's API answered by the fake. Reached through
// WebView2's remote debugging port.
//
//   cargo build --release
//   TOGGL_EXE=target/release/toggl-desktop.exe npm test     (PowerShell: $env:TOGGL_EXE = '…'; npm test)
//
// Runs only for an exe named in TOGGL_EXE, so it never picks up an older build by accident.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { FakeToggl, seedWeek } from './fake-toggl.mjs';
import { until, sleep } from './harness.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const exe = process.env.TOGGL_EXE ? path.resolve(root, process.env.TOGGL_EXE) : '';
const PORT = 9300 + Math.floor(Math.random() * 500);
const PROFILE = `e2e-${process.pid}`;
const dataDir = path.join(process.env.LOCALAPPDATA || '', `toggl-desktop-${PROFILE}`);

test('the built app: windows load, talk to each other, and sync', { skip: !exe ? 'set TOGGL_EXE to run it' : !fs.existsSync(exe) && `no exe at ${exe}`, timeout: 90000 }, async () => {
  // The port goes in through the app's own flag: WebView2 ignores WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS
  // on GitHub's Windows runners.
  const child = spawn(exe, ['--headless', '--verbose', `--profile=${PROFILE}`, `--remote-debugging-port=${PORT}`], {
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', (chunk) => { log += chunk; });
  child.stderr.on('data', (chunk) => { log += chunk; });
  const exited = new Promise((resolve) => child.on('exit', resolve));
  let browser;
  try {
    await until(() => fetch(`http://127.0.0.1:${PORT}/json/version`).then((r) => r.ok, () => false), 'the debugging port', 30000);
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const pages = () => browser.contexts().flatMap((context) => context.pages());
    const titled = async (title) => {
      for (const page of pages()) if ((await page.title().catch(() => '')) === title) return page;
      return null;
    };
    const today = await until(() => titled('Today'), 'the day window', 20000);
    const quick = await until(() => titled('Quick entry'), 'the quick window', 20000);
    const mini = await until(() => titled('Mini timer'), 'the mini timer', 20000);
    const bridge = await until(() => pages().find((page) => page.url().startsWith('https://track.toggl.com/')), 'the bridge page', 20000);

    const fake = new FakeToggl();
    seedWeek(fake, Date.now() - 24 * 3600000);
    fake.seed({ description: 'Seen by the real app', project_id: 11, start: Date.now() - 3600000, stop: Date.now() - 1800000 });
    await bridge.route('https://track.toggl.com/api/**', fake.handle);
    const post = (page, message) => page.evaluate((raw) => window.ipc.postMessage(raw), JSON.stringify(message));

    // A click in a page goes through the shell to the bridge, and the answer comes back.
    await until(async () => {
      await post(today, { cmd: 'bridge', payload: { op: 'retry' } });
      await sleep(700);
      return today.evaluate(() => document.body.textContent.includes('Seen by the real app'));
    }, 'the seeded entry in the day window', 30000);

    // The settings the pages get, with what is new in them.
    await post(today, { cmd: 'settings', values: { reminder_weekends: true } });
    await today.click('[data-page="settings"]');
    await until(() => today.evaluate(() => document.getElementById('settings').textContent.includes('Stay out of full-screen apps')), 'the settings page');
    const saved = await until(() => {
      const file = path.join(dataDir, 'settings.json');
      return fs.existsSync(file) && JSON.parse(fs.readFileSync(file, 'utf8'));
    }, 'settings.json');
    assert.equal(saved.reminder_weekends, true);
    assert.equal(saved.hide_in_fullscreen, true);

    // A start from quick entry reaches Toggl and shows in the mini timer.
    await quick.evaluate(() => window.__ui.open());
    await quick.fill('#input', 'Started in quick entry');
    await quick.press('#input', 'Enter');
    await until(() => fake.running() && fake.running().description === 'Started in quick entry', 'the POST');
    await until(() => mini.evaluate(() => document.getElementById('title').textContent === 'Started in quick entry'), 'the mini timer');

    // Nothing may replace the app's own pages. The target is a server of the test's own, so a page
    // that got away would load at once, with no DNS or internet in the way. The check asks the page
    // itself: while the shell cancels a navigation, Playwright's page.title() can still report the
    // pending one ('' or "Loading <url>") for as long as the host takes to answer.
    // (WebView2 still sends the cancelled page's GET; only the page swap is blocked.)
    const away = http.createServer((request, response) => response.end('<title>Escaped</title>'));
    await new Promise((resolve) => away.listen(0, '127.0.0.1', resolve));
    try {
      await today.evaluate((url) => { location.href = url; }, `http://127.0.0.1:${away.address().port}/`);
      await sleep(1500);
      const state = await today.evaluate(() => ({ title: document.title, ui: !!window.__ui }));
      assert.deepEqual(state, { title: 'Today', ui: true }, 'navigation away is blocked');
    } finally {
      away.close();
    }

    // Nothing in any page failed on the way.
    await today.click('[data-page="today"]');
    assert.ok(await today.evaluate(() => !!window.__ui));

    await post(today, { cmd: 'quit' });
    const code = await Promise.race([exited, sleep(10000).then(() => 'still running')]);
    assert.equal(code, 0, `quits cleanly\n${log.slice(-2000)}`);
  } catch (error) {
    error.message += `\n--- app log ---\n${log.slice(-3000)}`;
    throw error;
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (child.exitCode === null) child.kill();
    await sleep(1500);
    // The throwaway profile this run made, and nothing else.
    if (path.basename(dataDir) === `toggl-desktop-${PROFILE}`) fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
  }
});
