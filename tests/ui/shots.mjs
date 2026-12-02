// Screenshots of every window with a believable week, for looking at the UI by eye.
//   node tests/ui/shots.mjs [folder]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startApp, sleep } from './harness.mjs';
import { seedWeek } from './fake-toggl.mjs';

const folder = path.resolve(process.argv[2] || path.join(path.dirname(fileURLToPath(import.meta.url)), 'shots'));
fs.mkdirSync(folder, { recursive: true });

const app = await startApp({ seed: seedWeek, pages: ['today', 'quick', 'mini', 'tray'] });
const shot = async (page, name) => { await sleep(500); await page.screenshot({ path: path.join(folder, `${name}.png`), animations: 'disabled' }); };
const { today, quick, mini, tray } = app;

await shot(today, 'today');
await today.click('[data-page="calendar"]');
await shot(today, 'calendar');
await today.click('[data-page="list"]');
await shot(today, 'history');
await today.click('[data-page="sheet"]');
await shot(today, 'timesheet');
await today.click('[data-page="settings"]');
await shot(today, 'settings');
await today.click('[data-page="today"]');
await today.click('.erow .more >> nth=0');
await shot(today, 'edit-popup');
await today.keyboard.press('Escape');
await today.click('#desc');
await today.keyboard.type('Land 40m');
await shot(today, 'suggest');
await today.keyboard.press('Escape');
await today.setViewportSize({ width: 600, height: 640 });
await shot(today, 'today-narrow');
await quick.evaluate(() => window.__ui.open());
await shot(quick, 'quick');
await quick.evaluate(() => window.__ui.idle({ since: Date.now() - 23 * 60000, id: 1 }));
await shot(quick, 'idle');
await shot(mini, 'mini-idle');
await tray.evaluate(() => window.__ui.open());
await shot(tray, 'tray');
await app.shell.bridge({ op: 'start', entry: { description: 'Landing page hero', project_id: 11 } });
await sleep(800);
await shot(mini, 'mini-running');

console.log(app.shell.errors.length ? app.shell.errors.join('\n') : 'no page errors');
console.log(folder);
await app.close();
