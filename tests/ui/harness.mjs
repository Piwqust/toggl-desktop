// Runs the app outside the shell: its own pages and its bridge script, unchanged, in headless
// Edge. `Shell` stands in for src/main.rs: it carries messages between the pages and the bridge
// and keeps what the real shell keeps (settings, prefs, the last state).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { FakeToggl } from './fake-toggl.mjs';

const UI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../src/ui');
const read = (name) => fs.readFileSync(path.join(UI, name), 'utf8');

/** A page as build_panel() in main.rs composes it. */
export function compose(name) {
  const css = read('inter.css') + read('toggl.css');
  return read(`${name}.html`).split('/*SHARED_CSS*/').join(css).split('/*SHARED_JS*/').join(read('toggl.js'));
}

/** The window sizes of main.rs, used as viewports. */
export const SIZES = {
  today: { width: 1240, height: 600 },
  quick: { width: 640, height: 440 },
  mini: { width: 380, height: 60 },
  tray: { width: 320, height: 470 },
};

class Shell {
  constructor(fake) {
    this.fake = fake;
    this.pages = new Map();
    this.bridgePage = null;
    this.settings = { goal_seconds: 0, idle_minutes: 5, remind_minutes: 0, reminder_weekends: false, mini: true, autostart: false, hide_in_fullscreen: true, hotkeys: { quick: true, toggle: true } };
    this.prefs = {};
    this.state = {};
    /** Every message that reached the shell: [from, message]. */
    this.log = [];
    this.errors = [];
  }

  async push(update) {
    await Promise.all([...this.pages.values()].map((page) =>
      page.evaluate((value) => window.__ui && window.__ui.setState(value), update).catch(() => {})));
  }

  async bridge(command) {
    if (!this.bridgePage) return;
    await this.bridgePage.evaluate((value) => window.__togglDesktop && window.__togglDesktop.cmd(value), command);
  }

  async receive(page, raw) {
    const message = JSON.parse(raw);
    if (page === this.bridgePage) {
      this.log.push(['bridge', message]);
      if (message.type === 'state') Object.assign(this.state, message);
      if (message.type === 'sync') this.state.sync = message.sync;
      await this.push(message);
      return;
    }
    this.log.push(['panel', message]);
    switch (message.cmd) {
      case 'ready':
        await this.push({ settings: this.settings });
        await this.push({ prefs: this.prefs });
        if (Object.keys(this.state).length) await this.push(this.state);
        break;
      case 'settings':
        Object.assign(this.settings, message.values);
        await this.push({ settings: this.settings });
        break;
      case 'prefs':
        Object.assign(this.prefs, message.values);
        await this.push({ prefs: this.prefs });
        break;
      case 'bridge':
        await this.bridge(message.payload);
        break;
      default:
        break;
    }
  }

  /** What the shell's panels asked of it, by command name. */
  sent(cmd) { return this.log.filter(([from, message]) => from === 'panel' && message.cmd === cmd).map(([, message]) => message); }
}

/**
 * Starts the app. `at` is the moment the pages think it is (their clock keeps running from it),
 * `seed(fake, now)` fills the fake account, `pages` are the app's windows to open.
 */
export async function startApp({ at = '2026-11-26T15:20:00', seed, pages = ['today'], timezone = 'Europe/London', storage } = {}) {
  process.env.TZ = timezone;
  const started = new Date(at).getTime();
  const real = Date.now();
  const now = () => started + (Date.now() - real);
  const fake = new FakeToggl({ now });
  if (seed) seed(fake, started);

  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  const context = await browser.newContext({ timezoneId: timezone, locale: 'en-GB', viewport: SIZES.today, storageState: storage });
  await context.clock.install({ time: started });
  const shell = new Shell(fake);
  await context.exposeBinding('__shellPost', ({ page }, raw) => shell.receive(page, raw));
  await context.addInitScript(() => { window.ipc = { postMessage: (raw) => window.__shellPost(raw) }; });
  await context.route('https://track.toggl.com/**', (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.startsWith('/api/')) return fake.handle(route);
    return route.fulfill({ contentType: 'text/plain', body: 'User-agent: *' });
  });
  await context.route('https://app.test/**', (route) => {
    const name = new URL(route.request().url()).pathname.slice(1);
    return route.fulfill({ contentType: 'text/html; charset=utf-8', body: compose(name) });
  });

  const openBridge = async () => {
    const page = await context.newPage();
    page.on('pageerror', (error) => shell.errors.push(`bridge: ${error.message}`));
    await page.addInitScript({ content: read('bridge.js') });
    shell.bridgePage = page;
    await page.goto('https://track.toggl.com/robots.txt');
    return page;
  };
  const open = async (name) => {
    const page = await context.newPage();
    page.on('pageerror', (error) => shell.errors.push(`${name}: ${error.message}`));
    page.on('console', (message) => { if (message.type() === 'error') shell.errors.push(`${name}: ${message.text()}`); });
    await page.setViewportSize(SIZES[name]);
    shell.pages.set(name, page);
    await page.goto(`https://app.test/${name}`);
    return page;
  };

  const opened = {};
  try {
    for (const name of pages) opened[name] = await open(name);
    await openBridge();
    await until(() => shell.state.type === 'state', 'the first state from the bridge');
  } catch (error) {
    await browser.close();
    throw error;
  }

  return {
    browser, context, fake, shell, now, open,
    ...opened,
    page: (name) => shell.pages.get(name),
    /** What the shell does every 30 seconds. */
    poll: (command = { op: 'refresh' }) => shell.bridge(command),
    /** Reloads the bridge page, as after the app restarts. */
    async restartBridge() {
      await shell.bridgePage.close();
      shell.state = {};
      await openBridge();
    },
    close: () => browser.close(),
  };
}

/** Waits until `check()` is truthy. */
export async function until(check, what = 'a condition', timeout = 8000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
