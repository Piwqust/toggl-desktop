// The windows as a person uses them: logging time after the fact, the keyboard, trouble with
// Toggl, and the prompts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startApp, until, sleep } from './harness.mjs';
import { seedWeek } from './fake-toggl.mjs';

process.env.TZ = 'Europe/London';
const MIN = 60000;
const HOUR = 60 * MIN;
const at = (day, hours, minutes = 0, month = 11) => new Date(2026, month - 1, day, hours, minutes).getTime();
const NOW = '2026-11-26T15:20:00'; // a Thursday afternoon

const withApp = (options, body) => async () => {
  const app = await startApp({ at: NOW, ...options });
  try {
    await body(app);
    assert.deepEqual(app.shell.errors.filter((error) => !/Failed to load resource/.test(error)), []);
  } finally {
    await app.close();
  }
};

const writes = (app) => app.fake.requests.filter((request) => request.method !== 'GET');
const named = (app, description) => app.fake.live().filter((entry) => entry.description === description);
const clockOf = (iso) => { const date = new Date(iso); return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`; };
const span = (entry) => `${clockOf(entry.start)}-${entry.stop ? clockOf(entry.stop) : ''}`;
const settled = (app) => until(() => app.shell.state.sync && !app.shell.state.sync.pending && !app.shell.state.sync.problem, 'sync to finish');
const written = async (app, count = 1) => { await until(() => writes(app).length >= count, `${count} write(s)`); await settled(app); await sleep(120); };
const popupValues = (page) => page.evaluate(() => ['from', 'to', 'len'].map((name) => document.querySelector(`.popup .${name}`).value));
const toastText = (page) => page.locator('.toast').allTextContents();
const row = (page, description) => page.locator('.erow:not(.gap)', { hasText: description }).first();
const openEditor = async (page, description) => { await row(page, description).locator('.text').click(); await page.waitForSelector('.popup'); };

// Logging time after the fact

test('a typed amount goes to the suggestion that is clicked', withApp({ seed: seedWeek }, async (app) => {
  await app.today.click('#desc');
  await app.today.keyboard.type('Land 40m');
  await app.today.click('.popdown .item >> nth=0');
  await written(app);
  const [post] = writes(app);
  assert.equal(post.body.description, 'Landing page hero');
  assert.equal(post.body.duration, 2400);
  assert.equal(app.fake.running(), null, 'no timer was started');
}));

test('suggestions work from the keyboard: arrows pick, Tab fills in', withApp({ seed: seedWeek }, async (app) => {
  await app.today.click('#desc');
  await app.today.keyboard.type('Motion 25m');
  await app.today.keyboard.press('ArrowDown');
  assert.equal(await app.today.locator('.popdown .item.on').count(), 1);
  await app.today.keyboard.press('Tab');
  assert.equal(await app.today.inputValue('#desc'), 'Motion tests for the promo 25m');
  assert.equal(writes(app).length, 0, 'Tab starts nothing');
  assert.match(await app.today.textContent('#projectSlot'), /Jupiter/);
  await app.today.keyboard.press('Enter');
  await written(app);
  assert.deepEqual([writes(app)[0].body.description, writes(app)[0].body.project_id, writes(app)[0].body.duration], ['Motion tests for the promo', 11, 1500]);
}));

test('quick entry: arrows and Enter add the typed time to the picked task', withApp({ seed: seedWeek, pages: ['quick'] }, async (app) => {
  await app.quick.evaluate(() => window.__ui.open());
  await app.quick.fill('#input', 'Land 40m');
  await app.quick.keyboard.press('ArrowDown');
  await app.quick.keyboard.press('Enter');
  await written(app);
  assert.deepEqual([writes(app)[0].body.description, writes(app)[0].body.duration], ['Landing page hero', 2400]);
  assert.equal(app.shell.sent('close').length, 1);
}));

test('a timer can be started as running since earlier', withApp({}, async (app) => {
  await app.today.click('#desc');
  await app.today.keyboard.type('Review 14:05-');
  assert.match(await app.today.textContent('.popdown .tip'), /running since 14:05/);
  await app.today.keyboard.press('Enter');
  await written(app);
  assert.equal(clockOf(app.fake.running().start), '14:05');
  await app.today.click('#desc');
  await app.today.keyboard.press('Control+a');
  await app.today.keyboard.type('Next thing -15m');
  await app.today.keyboard.press('Enter');
  await until(() => app.fake.running() && app.fake.running().description === 'Next thing', 'the second timer');
  await settled(app);
  assert.equal(clockOf(app.fake.running().start), '15:05');
  assert.equal(span(named(app, 'Review')[0]), '14:05-15:05', 'the one before stops where the new one begins');
}));

test('an entry that crosses midnight can be edited, and says it ends the next day', withApp({ seed: (fake) => fake.seed({ description: 'Late render', start: at(25, 23), stop: at(26, 1) }) }, async (app) => {
  await app.today.click('[data-page="list"]');
  await app.today.click('.row .text');
  assert.equal(await app.today.textContent('.popup .plus'), '+1');
  await app.today.fill('.popup .what', 'Late render v2');
  await app.today.keyboard.press('Enter');
  await written(app);
  const [entry] = named(app, 'Late render v2');
  assert.deepEqual([span(entry), entry.duration], ['23:00-01:00', 7200]);
}));

test('an end earlier than the start is a mistake unless it reads as a night', withApp({ seed: (fake) => fake.seed({ description: 'Typo', start: at(26, 14), stop: at(26, 15) }) }, async (app) => {
  await openEditor(app.today, 'Typo');
  await app.today.fill('.popup .to', '13:00');
  await app.today.keyboard.press('Enter');
  assert.match(await app.today.textContent('.popup .oops'), /end must be later/);
  await app.today.click('.dayhead .daytitle');
  assert.equal(await app.today.locator('.popup').count(), 1, 'a click elsewhere does not throw the change away');
  assert.equal(writes(app).length, 0);
  await app.today.click('.popup .x');
  assert.equal(await app.today.locator('.popup').count(), 0);
  assert.equal(writes(app).length, 0);
}));

test('a stretch dragged to midnight can be saved', withApp({ at: '2026-11-26T23:58:00' }, async (app) => {
  await app.today.click('[data-page="calendar"]');
  await sleep(300);
  await app.today.evaluate(() => { document.getElementById('calBody').scrollTop = 1e6; });
  await sleep(200);
  const box = await app.today.locator('.col[data-offset="0"]').boundingBox();
  await app.today.mouse.move(box.x + 20, box.y + box.height - box.height / 24);
  await app.today.mouse.down();
  await app.today.mouse.move(box.x + 20, box.y + box.height - 1, { steps: 5 });
  await app.today.mouse.up();
  await app.today.waitForSelector('.popup');
  await app.today.fill('.popup .what', 'Until midnight');
  await app.today.keyboard.press('Enter');
  await written(app);
  const [entry] = named(app, 'Until midnight');
  assert.equal(span(entry), '23:00-00:00');
  assert.equal(entry.duration, 3600);
}));

test('typing a duration moves the end', withApp({ seed: (fake) => fake.seed({ description: 'Stretch me', start: at(26, 10), stop: at(26, 10, 30) }) }, async (app) => {
  await openEditor(app.today, 'Stretch me');
  await app.today.fill('.popup .len', '1h 45m');
  await app.today.keyboard.press('Enter');
  await written(app);
  assert.equal(span(named(app, 'Stretch me')[0]), '10:00-11:45');
}));

test('arrow keys in a time field move it by five minutes', withApp({ seed: (fake) => fake.seed({ description: 'Nudge', start: at(26, 10), stop: at(26, 11) }) }, async (app) => {
  await openEditor(app.today, 'Nudge');
  await app.today.focus('.popup .from');
  await app.today.keyboard.press('ArrowUp');
  await app.today.keyboard.press('Shift+ArrowUp');
  assert.deepEqual(await popupValues(app.today), ['10:06', '11:00', '0:54:00']);
}));

test('a forgotten timer: say when it ended, and Undo sets it running again', withApp({ seed: (fake) => fake.seed({ description: 'Forgotten', start: at(25, 18) }) }, async (app) => {
  await app.today.waitForSelector('#banner:not([hidden])');
  assert.match(await app.today.textContent('#banner'), /running since yesterday 18:00/);
  await app.today.click('#banner button');
  await app.today.waitForSelector('.popup');
  assert.equal(await app.today.evaluate(() => document.activeElement.className), 'field to');
  await app.today.keyboard.type('19:30');
  await app.today.keyboard.press('Enter');
  await written(app);
  const [entry] = named(app, 'Forgotten');
  assert.equal(entry.duration, 5400);
  assert.ok((await toastText(app.today)).some((text) => /Stopped at 19:30/.test(text)));
  await app.today.click('.toast button');
  await until(() => app.fake.running() && app.fake.running().description === 'Forgotten', 'it to run again');
  assert.equal(Date.parse(app.fake.running().start), at(25, 18));
}));

test('a click elsewhere saves what was changed, with Undo', withApp({ seed: (fake) => fake.seed({ description: 'Before', start: at(26, 10), stop: at(26, 11) }) }, async (app) => {
  await openEditor(app.today, 'Before');
  await app.today.fill('.popup .what', 'After');
  await app.today.click('.daytitle');
  await written(app);
  assert.equal(await app.today.locator('.popup').count(), 0);
  assert.equal(named(app, 'After').length, 1);
  await app.today.keyboard.press('Control+z');
  await until(() => named(app, 'Before').length === 1, 'Ctrl+Z to put it back');
}));

test('an untouched popup closes without a request; Esc gives changes up', withApp({ seed: (fake) => fake.seed({ description: 'Leave me', start: at(26, 10), stop: at(26, 11) }) }, async (app) => {
  await openEditor(app.today, 'Leave me');
  await app.today.click('.daytitle');
  await openEditor(app.today, 'Leave me');
  await app.today.fill('.popup .what', 'Discarded');
  await app.today.keyboard.press('Escape');
  await sleep(500);
  assert.equal(writes(app).length, 0);
}));

test('an entry can be moved to another day in the popup', withApp({ seed: (fake) => fake.seed({ description: 'Wrong day', start: at(26, 10), stop: at(26, 11, 30) }) }, async (app) => {
  await openEditor(app.today, 'Wrong day');
  await app.today.click('.popup .dayrow .square >> nth=0');
  await app.today.click('.popup .primary');
  await written(app);
  const [entry] = named(app, 'Wrong day');
  assert.equal(new Date(entry.start).getDate(), 25);
  assert.deepEqual([span(entry), entry.duration], ['10:00-11:30', 5400]);
}));

test('the popup suggests earlier tasks and brings their project along', withApp({ seed: seedWeek }, async (app) => {
  await app.today.keyboard.press('a');
  await app.today.waitForSelector('.popup');
  await app.today.fill('.popup .what', 'Brand');
  await app.today.keyboard.press('ArrowDown');
  await app.today.keyboard.press('Enter');
  assert.equal(await app.today.inputValue('.popup .what'), 'Brand guidelines');
  assert.match(await app.today.textContent('.popup .tools'), /Design Support/);
  assert.equal(writes(app).length, 0, 'picking does not save yet');
  await app.today.keyboard.press('Enter');
  await written(app);
  assert.equal(writes(app)[0].body.project_id, 12);
}));

test('“A” offers the time since the last entry, and warns of overlaps', withApp({ seed: seedWeek }, async (app) => {
  await app.today.keyboard.press('a');
  await app.today.waitForSelector('.popup');
  assert.deepEqual((await popupValues(app.today)).slice(0, 2), ['14:50', '15:20']);
  assert.equal(await app.today.locator('.popup .heads:not([hidden])').count(), 0);
  await app.today.fill('.popup .from', '14:30');
  assert.match(await app.today.textContent('.popup .heads'), /Overlaps “469 - Design Support”, 14:00 – 14:50/);
  await app.today.click('.popup .chips .ghostbtn');
  assert.equal(await app.today.inputValue('.popup .from'), '14:50');
}));

test('a new entry pre-fills one task: its name, project and billing together', withApp({ seed: (fake, now) => {
  fake.seed({ description: 'Task of Jupiter', project_id: 11, billable: true, start: now - 24 * HOUR, stop: now - 23 * HOUR });
  fake.seed({ description: 'Standup', project_id: 13, start: now - 2 * HOUR, stop: now - HOUR });
} }, async (app) => {
  await app.today.click('#dayPrev');
  await sleep(300);
  const box = await app.today.locator('#track').boundingBox();
  await app.today.mouse.move(box.x + 100, box.y + 40);
  await app.today.mouse.down();
  await app.today.mouse.move(box.x + 220, box.y + 40, { steps: 4 });
  await app.today.mouse.up();
  await app.today.waitForSelector('.popup');
  assert.equal(await app.today.inputValue('.popup .what'), 'Task of Jupiter');
  assert.match(await app.today.textContent('.popup .tools'), /Jupiter/);
  assert.equal(await app.today.locator('.popup .billable.on').count(), 1);
}));

test('delete and Undo bring the entry back whole', withApp({ seed: (fake) => fake.seed({ description: 'With task', project_id: 11, task_id: 555, tags: ['deep'], start: at(26, 10), stop: at(26, 11) }) }, async (app) => {
  await row(app.today, 'With task').locator('.text').click({ button: 'right' });
  await app.today.click('.popdown.menu .item.danger');
  await written(app);
  await app.today.click('.toast button');
  await until(() => app.fake.live().length === 1, 'the entry to return');
  assert.deepEqual([app.fake.live()[0].task_id, app.fake.live()[0].tags], [555, ['deep']]);
}));

test('Undo after adding typed time removes it', withApp({}, async (app) => {
  await app.today.click('#desc');
  await app.today.keyboard.type('Mistake 10:00-11:00');
  await app.today.keyboard.press('Enter');
  await written(app);
  await app.today.click('.toast button');
  await until(() => app.fake.live().length === 0, 'it to be removed');
}));

test('on the day the clocks change, typed times stay as typed', withApp({ at: '2026-10-26T12:00:00' }, async (app) => {
  await app.today.click('#dayPrev');
  await sleep(300);
  await app.today.click('#desc');
  await app.today.keyboard.type('DST day 14:00-15:00');
  await app.today.keyboard.press('Enter');
  await written(app);
  assert.deepEqual([span(named(app, 'DST day')[0]), named(app, 'DST day')[0].duration], ['14:00-15:00', 3600]);
  await openEditor(app.today, 'DST day');
  assert.deepEqual((await popupValues(app.today)).slice(0, 2), ['14:00', '15:00']);
}));

test('an update arriving during a drag in the week view does not disturb it', withApp({ seed: seedWeek }, async (app) => {
  await app.today.click('[data-page="calendar"]');
  await sleep(500);
  // Free time of the day, 15:00 onwards, brought to the top of the week view.
  const column = app.today.locator('.col[data-offset="0"]');
  await app.today.evaluate(() => { document.getElementById('calBody').scrollTop = (document.getElementById('calGrid').offsetHeight / 24) * 15; });
  await sleep(200);
  const box = await column.boundingBox();
  const scale = box.height / 24; // px per hour
  const timeAt = (y) => { const minutes = Math.round(((y - box.y) / scale) * 12) * 5; return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`; };
  const from = box.y + scale * 15.25, to = box.y + scale * 16.25;
  await app.today.mouse.move(box.x + 20, from);
  await app.today.mouse.down();
  await app.today.mouse.move(box.x + 20, from + 30, { steps: 4 });
  app.fake.seed({ description: 'From the phone', start: at(25, 7), stop: at(25, 8) });
  await app.poll({ op: 'refresh', full: true });
  await app.today.evaluate(() => window.__ui.setState({ prefs: {} }));
  await sleep(500);
  await app.today.mouse.move(box.x + 20, to, { steps: 4 });
  await app.today.mouse.up();
  await app.today.waitForSelector('.popup');
  assert.deepEqual((await popupValues(app.today)).slice(0, 2), [timeAt(from), timeAt(to)]);
  assert.equal(await app.today.locator('.col .event', { hasText: 'From the phone' }).count(), 1, 'what arrived is drawn after the drag');
}));

test('a planned entry later today leaves no “not tracked” stretch before it', withApp({ seed: (fake) => {
  fake.seed({ description: 'Morning', start: at(26, 9), stop: at(26, 10) });
  fake.seed({ description: 'Meeting later', start: at(26, 17), stop: at(26, 18) });
} }, async (app) => {
  const gaps = await app.today.locator('.erow.gap .when').allTextContents();
  for (const gap of gaps) assert.doesNotMatch(gap, /1[6-9]:00/, `a gap reaches into the future: ${gap}`);
}));

// Found by the independent review.

test('a slow click on a suggestion switches tasks instead of renaming the running one', withApp({ seed: (fake, now) => {
  fake.seed({ description: 'Landing page hero', project_id: 11, start: now - 3 * HOUR, stop: now - 2 * HOUR });
  fake.seed({ description: 'Running task', start: now - HOUR });
} }, async (app) => {
  await app.today.click('#desc');
  await app.today.keyboard.press('Control+a');
  await app.today.keyboard.type('Land');
  const box = await app.today.locator('.popdown .item >> nth=0').boundingBox();
  await app.today.mouse.move(box.x + 30, box.y + box.height / 2);
  await app.today.mouse.down();
  await sleep(400);
  await app.today.mouse.up();
  await until(() => app.fake.running() && app.fake.running().description === 'Landing page hero', 'the switch');
  await settled(app);
  assert.equal(named(app, 'Running task').length, 1, 'not renamed');
  assert.equal(named(app, 'Land').length, 0);
}));

test('the popup saves only what was changed in it', withApp({ seed: (fake) => fake.seed({ description: 'Open here', start: at(26, 10), stop: at(26, 11) }) }, async (app) => {
  await openEditor(app.today, 'Open here');
  // While the popup is open, the end is moved on the phone and the app hears of it.
  Object.assign(app.fake.entries[0], { stop: new Date(at(26, 11, 30)).toISOString(), duration: 5400 });
  await app.poll({ op: 'refresh', full: true });
  await until(() => app.shell.state.todayEntries[0].stop === at(26, 11, 30), 'the new end');
  await app.today.fill('.popup .what', 'Renamed meanwhile ');
  await app.today.keyboard.press('Enter');
  await written(app);
  assert.equal(span(named(app, 'Renamed meanwhile')[0]), '10:00-11:30');
}));

test('moving only the start past the end makes it a night, end time kept', withApp({ seed: (fake) => fake.seed({ description: 'Becomes a night', start: at(25, 10), stop: at(25, 11) }) }, async (app) => {
  await app.today.click('#dayPrev');
  await sleep(300);
  await openEditor(app.today, 'Becomes a night');
  await app.today.fill('.popup .from', '23:00');
  await app.today.keyboard.press('Enter');
  await written(app);
  const [entry] = named(app, 'Becomes a night');
  assert.deepEqual([span(entry), entry.duration], ['23:00-11:00', 43200]);
}));

// Keyboard

test('N, P, T and A work on a Russian keyboard layout', withApp({ seed: (fake) => fake.seed({ description: 'Pause me', start: at(26, 14) }) }, async (app) => {
  const press = (key, code) => app.today.evaluate(([k, c]) => window.dispatchEvent(new KeyboardEvent('keydown', { key: k, code: c, bubbles: true })), [key, code]);
  await app.today.evaluate(() => document.activeElement.blur());
  await press('т', 'KeyN');
  assert.equal(await app.today.evaluate(() => document.activeElement.id), 'desc');
  await app.today.evaluate(() => document.activeElement.blur());
  await sleep(250);
  await press('з', 'KeyP');
  await until(() => !app.fake.running(), 'P to pause');
  await press('ф', 'KeyA');
  await app.today.waitForSelector('.popup');
}));

test('a second Enter before Toggl answers does not start an empty timer', withApp({ seed: seedWeek }, async (app) => {
  app.fake.delay = 700;
  await app.today.click('#desc');
  await app.today.keyboard.type('New task');
  await app.today.keyboard.press('Enter');
  await app.today.click('#desc');
  await app.today.keyboard.press('Enter');
  await sleep(2500);
  assert.equal(app.fake.running().description, 'New task');
  assert.equal(writes(app).length, 1);
}));

// Trouble with Toggl, as the windows show it

test('offline is said in every window, and the work goes on', withApp({ seed: seedWeek, pages: ['today', 'mini', 'tray', 'quick'] }, async (app) => {
  app.fake.mode = 'offline';
  await app.today.click('#desc');
  await app.today.keyboard.type('Offline work');
  await app.today.keyboard.press('Enter');
  await app.today.waitForSelector('#banner:not([hidden])');
  await until(async () => /Offline\. ?1 change saved/.test((await app.today.textContent('#banner')).replace(/\s+/g, ' ')), 'the banner');
  assert.equal(await app.today.inputValue('#desc'), 'Offline work', 'the timer is on screen');
  await until(async () => /Offline · 1 to sync/.test(await app.mini.textContent('#sub')), 'the mini timer');
  assert.match(await app.tray.textContent('#trouble'), /Offline/);
  await app.quick.evaluate(() => window.__ui.open());
  assert.match(await app.quick.textContent('#syncLine'), /Offline/);
  app.fake.mode = 'ok';
  await app.today.click('#banner button');
  await until(() => app.fake.running() && app.fake.running().description === 'Offline work', 'it to arrive');
  await until(async () => app.today.locator('#banner').isHidden(), 'the banner to go');
}));

test('a refused change is said in plain words and stays until dismissed', withApp({ seed: (fake) => fake.seed({ description: 'Locked entry', start: at(26, 10), stop: at(26, 11) }) }, async (app) => {
  app.fake.fail('rejected', (method) => method === 'PUT');
  await row(app.today, 'Locked entry').locator('.billable').click({ force: true });
  await app.today.waitForSelector('.toast.lost');
  assert.match(await app.today.textContent('.toast.lost'), /Could not save “Locked entry”: Workspace is locked/);
}));

test('before Toggl has answered, a window says it is connecting', withApp({}, async (app) => {
  // A page the shell has sent nothing to yet.
  const fresh = await app.context.newPage();
  await fresh.goto('https://app.test/mini');
  assert.match(await fresh.textContent('#title'), /Connecting to Toggl/);
}));

// Midnight

test('past midnight the window moves to the new day', withApp({ at: '2026-11-26T23:59:30', seed: (fake) => fake.seed({ description: 'Yesterday soon', start: at(26, 22), stop: at(26, 23) }) }, async (app) => {
  assert.equal(await row(app.today, 'Yesterday soon').count(), 1);
  await app.context.clock.fastForward(60000);
  await until(async () => (await row(app.today, 'Yesterday soon').count()) === 0, 'the list to empty');
  assert.match(await app.today.textContent('#dayDate'), /27 Nov/);
}));

test('a timer left overnight does not count yesterday toward today', withApp({ seed: (fake) => fake.seed({ description: 'Overnight', start: at(25, 15, 20) }), pages: ['today', 'mini'] }, async (app) => {
  await sleep(1200);
  const tracked = await app.today.locator('.stat b').first().textContent();
  assert.match(tracked, /^15:20:/, `tracked today: ${tracked}`);
  assert.match(await app.mini.textContent('#daily'), /^15:20 /);
}));

// Prompts

test('idle time: discard and continue cuts the timer back and starts a copy', withApp({ seed: (fake) => fake.seed({ description: 'Idle task', project_id: 11, start: at(26, 13) }), pages: ['quick'] }, async (app) => {
  const since = at(26, 14, 40);
  await app.quick.evaluate((info) => window.__ui.idle(info), { since, id: app.shell.state.current.id });
  assert.match(await app.quick.textContent('#idleText'), /away since 14:40 \(40 min\)/);
  await app.quick.click('#idleResume');
  await until(() => app.fake.live().length === 2, 'the copy');
  await settled(app);
  const [cut, copy] = app.fake.live().sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
  assert.equal(span(cut), '13:00-14:40');
  assert.deepEqual([copy.description, copy.stop], ['Idle task', null]);
  assert.equal(app.shell.sent('idleDone').length, 1);
}));

test('keeping idle time answers the question and changes nothing', withApp({ pages: ['quick'] }, async (app) => {
  await app.quick.evaluate((info) => window.__ui.idle(info), { since: app.now() - HOUR, id: 1 });
  await app.quick.keyboard.press('Escape');
  await sleep(200);
  assert.equal(app.shell.sent('idleDone').length, 1);
  assert.equal(writes(app).length, 0);
}));

test('a reminder during a pause offers to resume the paused task', withApp({ seed: (fake) => fake.seed({ description: 'On break', start: at(26, 13) }), pages: ['today', 'quick'] }, async (app) => {
  await app.today.click('#pause');
  await until(() => !app.fake.running(), 'the pause');
  await app.quick.evaluate(() => window.__ui.remind({ minutes: 20 }));
  assert.match(await app.quick.textContent('#remind h2'), /Still on a break/);
  await app.quick.click('#remindStart');
  await until(() => app.fake.running() && app.fake.running().description === 'On break', 'the resume');
}));

test('failures that come with no window open are listed in a notice', withApp({ pages: ['quick'] }, async (app) => {
  await app.quick.evaluate(() => window.__ui.notice({ messages: ['Could not add “A”', 'Could not add “B”'] }));
  assert.match(await app.quick.textContent('#noticeText'), /“A”\s+Could not add “B”/);
  await app.quick.click('#noticeOpen');
  await until(() => app.shell.sent('today').length === 1, 'the day window to be asked for');
  await until(() => app.shell.sent('noticeDone').length === 1, 'the notice to be marked as seen');
}));

// Settings

test('shortcuts another program holds are marked in the settings', withApp({}, async (app) => {
  app.shell.settings.hotkeys = { quick: false, toggle: true };
  await app.shell.push({ settings: app.shell.settings });
  await app.today.click('[data-page="settings"]');
  assert.equal(await app.today.locator('.keys .broken').count(), 1);
  assert.match(await app.today.textContent('.keys .broken'), /another program uses this shortcut/);
}));

test('the reminder weekend switch shows only with reminders on', withApp({}, async (app) => {
  await app.today.click('[data-page="settings"]');
  assert.doesNotMatch(await app.today.textContent('#settings'), /weekends/);
  app.shell.settings.remind_minutes = 15;
  await app.shell.push({ settings: app.shell.settings });
  assert.match(await app.today.textContent('#settings'), /Remind at weekends too/);
}));

// Free 24h timeline UX

test('timeline zoom, pan and minimap navigate freely across 24 hours', withApp({ seed: seedWeek }, async (app) => {
  assert.equal(await app.today.textContent('#tlRange'), '08:00 – 18:00');
  await app.today.click('#tlZoomIn');
  assert.notEqual(await app.today.textContent('#tlRange'), '08:00 – 18:00');
  await app.today.click('#tlFull');
  assert.equal(await app.today.textContent('#tlRange'), '00:00 – 24:00');
  await app.today.click('#tlWork');
  assert.equal(await app.today.textContent('#tlRange'), '08:00 – 18:00');
  const box = await app.today.locator('#minimap').boundingBox();
  await app.today.mouse.click(box.x + box.width * 0.08, box.y + box.height / 2);
  assert.match(await app.today.textContent('#tlRange'), /^00:00/);
}));

test('dragging inside an untracked gap creates a sub-range, while clicking + fills the full gap', withApp({ seed: (fake) => {
  fake.seed({ description: 'Early', start: at(26, 9), stop: at(26, 10) });
  fake.seed({ description: 'Midday', start: at(26, 12), stop: at(26, 13) });
} }, async (app) => {
  const track = await app.today.locator('#track').boundingBox();
  // View is 08:00 - 18:00 (10h). 10:15 is 2.25/10 from left, 11:00 is 3.0/10 from left.
  const y = track.y + 50;
  await app.today.mouse.move(track.x + track.width * 0.225, y);
  await app.today.mouse.down();
  await app.today.mouse.move(track.x + track.width * 0.3, y, { steps: 4 });
  await app.today.mouse.up();
  await app.today.waitForSelector('.popup');
  const [fromSub, toSub] = await popupValues(app.today);
  assert.notDeepEqual([fromSub, toSub], ['10:00', '12:00']);
  assert.equal(fromSub, '10:15');
  assert.equal(toSub, '11:00');
  await app.today.keyboard.press('Escape');
  await app.today.click('.slot-fill >> nth=0');
  await app.today.waitForSelector('.popup');
  assert.deepEqual((await popupValues(app.today)).slice(0, 2), ['10:00', '12:00']);
}));

test('single-clicking empty timeline space opens a 30m entry popup at that time', withApp({ seed: seedWeek }, async (app) => {
  const track = await app.today.locator('#track').boundingBox();
  // 16:00 is 8/10 across 08:00-18:00.
  await app.today.mouse.click(track.x + track.width * 0.8, track.y + 60);
  await app.today.waitForSelector('.popup');
  const [from, to, len] = await popupValues(app.today);
  assert.equal(from, '16:00');
  assert.equal(to, '16:30');
  assert.equal(len, '0:30:00');
}));

test('right-clicking a block inserts an untracked break with Undo', withApp({ seed: (fake) => fake.seed({ description: 'Deep work', project_id: 11, start: at(26, 9), stop: at(26, 12) }) }, async (app) => {
  const block = await app.today.locator('#track .event').boundingBox();
  // Click around 10:00 (1/3 across 09:00-12:00).
  await app.today.mouse.click(block.x + block.width / 3, block.y + block.height / 2, { button: 'right' });
  await app.today.locator('.popdown.menu .item', { hasText: 'Insert 30m break' }).click();
  await written(app, 2);
  const parts = named(app, 'Deep work').sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
  assert.equal(parts.length, 2);
  assert.deepEqual(parts.map(span), ['09:00-09:45', '10:15-12:00']);
  assert.equal(await app.today.locator('.erow.gap', { hasText: '09:45' }).count(), 1);
  await app.today.click('.toast button');
  await until(() => named(app, 'Deep work').length === 1 && named(app, 'Deep work')[0].duration === 10800, 'Undo to restore single block');
}));

test('dragging a Quick Start task onto the timeline logs it at that time', withApp({ seed: seedWeek }, async (app) => {
  const qrow = await app.today.locator('#quick .qrow >> nth=0').boundingBox();
  const track = await app.today.locator('#track').boundingBox();
  await app.today.mouse.move(qrow.x + qrow.width / 2, qrow.y + qrow.height / 2);
  await app.today.mouse.down();
  await app.today.mouse.move(track.x + track.width * 0.85, track.y + 60, { steps: 6 });
  await app.today.mouse.up();
  await written(app);
  const added = named(app, 'Motion tests for the promo').find((e) => clockOf(e.start) === '16:30');
  assert.ok(added, 'added at dropped 16:30 slot');
  assert.equal(added.duration, 1800);
}));

test('snap toggle switches between 5m and free 1m positioning', withApp({}, async (app) => {
  assert.equal(await app.today.textContent('#tlSnap'), 'Snap 5m');
  await app.today.click('#tlSnap');
  assert.equal(await app.today.textContent('#tlSnap'), 'Free 1m');
  await app.today.click('#tlSnap');
  assert.equal(await app.today.textContent('#tlSnap'), 'Snap 5m');
}));

test('working hours setting updates the default timeline range', withApp({}, async (app) => {
  await app.today.click('[data-page="settings"]');
  // 0: goal, 1: idle, 2: remind, 3: workStart, 4: workEnd
  await app.today.locator('#settings input.field').nth(3).fill('10');
  await app.today.locator('#settings input.field').nth(3).press('Enter');
  await sleep(100);
  await app.today.locator('#settings input.field').nth(4).fill('20');
  await app.today.locator('#settings input.field').nth(4).press('Enter');
  await sleep(100);
  await app.today.click('[data-page="today"]');
  assert.equal(await app.today.textContent('#tlRange'), '10:00 – 20:00');
}));

test('calendar positions the now indicator immediately on switch', withApp({ seed: seedWeek }, async (app) => {
  await app.today.click('[data-page="calendar"]');
  await sleep(80);
  const top = await app.today.evaluate(() => parseFloat(document.querySelector('#calGrid .nowbar')?.style.top || '0'));
  assert.ok(top > 0, `expected positive nowbar top, got ${top}`);
}));

test('timesheet clickable cells open quick-add or cell actions', withApp({ seed: seedWeek }, async (app) => {
  await app.today.click('[data-page="sheet"]');
  await sleep(80);
  const emptyCell = app.today.locator('#sheetBox .cell.clickable.none').first();
  await emptyCell.click();
  await app.today.waitForSelector('.popup');
  await app.today.keyboard.press('Escape');

  const filledCell = app.today.locator('#sheetBox .cell.clickable:not(.none)').first();
  await filledCell.click();
  await app.today.waitForSelector('.popdown.cellpop');
  await app.today.keyboard.press('Escape');
}));

test('history search, billable filter, and context menu work', withApp({ seed: seedWeek }, async (app) => {
  await app.today.click('[data-page="list"]');
  await sleep(80);
  const before = await app.today.locator('#allList .row').count();
  assert.ok(before >= 2, `expected at least 2 rows, got ${before}`);
  await app.today.fill('#histSearch', 'standup');
  await sleep(60);
  const filtered = await app.today.locator('#allList .row').count();
  assert.ok(filtered >= 1 && filtered < before, `expected filtered count < ${before}, got ${filtered}`);
  await app.today.fill('#histSearch', '');
  await app.today.click('#histBillable');
  await sleep(60);
  const billableCount = await app.today.locator('#allList .row').count();
  assert.ok(billableCount >= 1 && billableCount < before, `expected billable count < ${before}, got ${billableCount}`);
  await app.today.click('#histBillable');
  await sleep(60);
  await app.today.locator('#allList .row:not(:has(.count))').first().click({ button: 'right' });
  await app.today.waitForSelector('.popdown.menu');
}));

test('signed-out state shows hero CTA that opens Toggl login', withApp({}, async (app) => {
  await app.today.evaluate(() => {
    window.__posted = [];
    const orig = window.ipc.postMessage;
    window.ipc.postMessage = (raw) => { try { window.__posted.push(JSON.parse(raw)); } catch {} return orig(raw); };
    window.__ui.setState({ type: 'state', auth: false });
  });
  await app.today.waitForSelector('.signin-hero .primary');
  await app.today.click('.signin-hero .primary');
  await sleep(60);
  const cmds = await app.today.evaluate(() => window.__posted.map((m) => m.cmd));
  assert.ok(cmds.includes('open'), `expected open cmd, got ${JSON.stringify(cmds)}`);
}));
