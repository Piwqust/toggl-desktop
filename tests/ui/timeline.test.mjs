// The Today timeline and the day it shows: entries over midnight, and a running timer that can be
// changed where it is drawn, without stopping it first.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startApp, until, sleep } from './harness.mjs';

process.env.TZ = 'Europe/London';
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
const settled = (app) => until(() => app.shell.state.sync && !app.shell.state.sync.pending && !app.shell.state.sync.problem, 'sync to finish');
const written = async (app, count = 1) => { await until(() => writes(app).length >= count, `${count} write(s)`); await settled(app); await sleep(120); };
const tracked = (page) => page.locator('.stat b').first().textContent();
const block = (page, description) => page.locator('#track .event', { hasText: description }).first();

/** Drags a timeline block by `dx` pixels from a point `fx` of the way along it. */
async function dragBlock(page, locator, fx, dx) {
  const box = await locator.boundingBox();
  const x = box.x + box.width * fx, y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + dx, y, { steps: 8 });
  await page.mouse.up();
}
const hourWidth = (page) => page.evaluate(() => {
  const ticks = [...document.querySelectorAll('#track .tick:not(.sub)')].map((node) => parseFloat(node.style.left));
  return ticks[1] - ticks[0];
});

// Midnight

test('an entry over midnight shows on both days, and each day counts its own part', withApp({ seed: (fake) => {
  fake.seed({ description: 'Night render', start: at(25, 23), stop: at(26, 1, 30) });
  fake.seed({ description: 'Morning', start: at(26, 9), stop: at(26, 10) });
} }, async (app) => {
  const page = app.today;
  await until(async () => (await block(page, 'Night render').count()) === 1, 'the night on today’s timeline');
  assert.match(await block(page, 'Night render').getAttribute('class'), /cut-start/);
  assert.match(await page.locator('.erow', { hasText: 'Night render' }).locator('.when').textContent(), /^23:00−1 – 01:30$/);
  assert.match(await tracked(page), /^2:30:/, 'today: 1:30 of the night and the hour in the morning');
  assert.equal(app.shell.state.today, 9000, 'the shell counts the same');
  assert.equal(await page.locator('.erow.gap', { hasText: '01:30' }).count(), 0, 'the sleep after the night is not “not tracked”');
  const left = await block(page, 'Night render').evaluate((node) => parseFloat(node.style.left));
  assert.ok(left >= -1, `the frame takes in the early hours (left ${left})`);

  await page.click('#dayPrev');
  await until(async () => (await block(page, 'Night render').count()) === 1, 'the night on yesterday’s timeline');
  assert.match(await block(page, 'Night render').getAttribute('class'), /cut-end/);
  assert.match(await page.locator('.erow', { hasText: 'Night render' }).locator('.when').textContent(), /^23:00 – 01:30\+1$/);
  assert.match(await tracked(page), /^1:00:/, 'yesterday: the hour before midnight');

  await page.click('[data-page="list"]');
  assert.equal(await page.locator('#allList .row', { hasText: 'Night render' }).count(), 1, 'History lists it once, on the day it began');
}));

test('a timer running since yesterday shows on both days', withApp({ seed: (fake) => fake.seed({ description: 'Long haul', start: at(25, 22) }) }, async (app) => {
  const page = app.today;
  await until(async () => (await block(page, 'Long haul').count()) === 1, 'the timer on today’s timeline');
  assert.match(await block(page, 'Long haul').getAttribute('class'), /running.*cut-start|cut-start.*running/);
  await page.click('#dayPrev');
  await until(async () => (await block(page, 'Long haul').count()) === 1, 'the timer on yesterday’s timeline');
  assert.match(await block(page, 'Long haul').getAttribute('class'), /cut-end/);
  assert.match(await tracked(page), /^2:00:/, 'yesterday: 22:00 to midnight');
}));

test('a night’s work moved on the timeline stays over midnight', withApp({ seed: (fake) => fake.seed({ description: 'Night shift', start: at(25, 23), stop: at(26, 1) }) }, async (app) => {
  const page = app.today;
  await page.click('#dayPrev');
  await until(async () => (await block(page, 'Night shift').count()) === 1, 'the block');
  await dragBlock(page, block(page, 'Night shift'), 0.5, -(await hourWidth(page)));
  await written(app);
  const [entry] = named(app, 'Night shift');
  assert.equal(`${clockOf(entry.start)}-${clockOf(entry.stop)}`, '22:00-00:00');
  assert.equal(entry.duration, 7200, 'its length is kept');
}));

// A running timer, changed where it is drawn

test('a running timer moved on the timeline gets an earlier start and keeps running', withApp({ seed: (fake) => fake.seed({ description: 'Ongoing', start: at(26, 14) }) }, async (app) => {
  const page = app.today;
  await dragBlock(page, block(page, 'Ongoing'), 0.5, -(await hourWidth(page)));
  await written(app);
  const running = app.fake.running();
  assert.ok(running, 'still running');
  assert.equal(clockOf(running.start), '13:00');
  assert.equal(await page.locator('.popup').count(), 0, 'a drag is not a click');
}));

test('pulling a running timer’s end back stops it there, and Undo sets it running again', withApp({ seed: (fake) => fake.seed({ description: 'Overran', start: at(26, 13) }) }, async (app) => {
  const page = app.today;
  const box = await block(page, 'Overran').boundingBox();
  await dragBlock(page, block(page, 'Overran'), (box.width - 2) / box.width, -(await hourWidth(page)));
  await written(app);
  assert.equal(app.fake.running(), null, 'stopped');
  const [entry] = named(app, 'Overran');
  assert.equal(`${clockOf(entry.start)}-${clockOf(entry.stop)}`, '13:00-14:20');
  assert.ok((await page.locator('.toast').allTextContents()).some((text) => /Stopped · Overran/.test(text)));
  await page.click('.toast button');
  await until(() => app.fake.running() && app.fake.running().description === 'Overran', 'it to run again');
  assert.equal(Date.parse(app.fake.running().start), at(26, 13));
}));

test('a planned entry going on now can be moved without ending it first', withApp({ seed: (fake) => fake.seed({ description: 'Meeting', start: at(26, 15), stop: at(26, 16) }) }, async (app) => {
  const page = app.today;
  await dragBlock(page, block(page, 'Meeting'), 0.5, (await hourWidth(page)) / 2);
  await written(app);
  const [entry] = named(app, 'Meeting');
  assert.equal(`${clockOf(entry.start)}-${clockOf(entry.stop)}`, '15:30-16:30');
}));

// Starting with a time, pausing, and what counts as tracked

test('the running task said to have begun earlier moves its start instead of counting time twice', withApp({ seed: (fake) => fake.seed({ description: 'Review', start: at(26, 15, 10) }) }, async (app) => {
  const page = app.today;
  await page.click('#desc');
  await page.keyboard.press('Control+a');
  await page.keyboard.type('Review -15m');
  assert.match(await page.textContent('.popdown .tip'), /move the start of the running Review to 15:05/);
  await page.keyboard.press('Enter');
  await written(app);
  assert.equal(named(app, 'Review').length, 1, 'one entry, not two');
  assert.equal(clockOf(app.fake.running().start), '15:05');
}));

test('a start time still to come is not read as yesterday', withApp({}, async (app) => {
  const page = app.today;
  await page.click('#desc');
  await page.keyboard.type('Review 16:00-');
  assert.match(await page.textContent('.popdown .tip'), /still to come/);
  await page.keyboard.press('Enter');
  await sleep(600);
  assert.equal(writes(app).length, 0, 'nothing started');
  assert.ok((await page.locator('.toast').allTextContents()).some((text) => /still to come/.test(text)));
}));

test('another task backdated past the running one’s start replaces it, with Undo', withApp({ seed: (fake) => fake.seed({ description: 'Wrong task', start: at(26, 14, 30) }) }, async (app) => {
  const page = app.today;
  await page.click('#desc');
  await page.keyboard.press('Control+a');
  await page.keyboard.type('Right task 14:00-');
  assert.match(await page.textContent('.popdown .tip'), /replaces “Wrong task”/);
  await page.keyboard.press('Enter');
  await written(app, 2);
  assert.equal(named(app, 'Wrong task').length, 0, 'no overlapping copy of the same minutes');
  assert.equal(clockOf(app.fake.running().start), '14:00');
  await page.locator('.toast', { hasText: 'Replaced' }).locator('button').click();
  await until(() => app.fake.running() && app.fake.running().description === 'Wrong task', 'the old timer back');
  assert.equal(clockOf(app.fake.running().start), '14:30');
  assert.equal(named(app, 'Right task').length, 0);
}));

test('a timer started elsewhere ends a pause, even one backdated to before it', withApp({ seed: (fake) => fake.seed({ description: 'Work', start: at(26, 14) }) }, async (app) => {
  const page = app.today;
  await page.keyboard.press('KeyP');
  await written(app);
  await until(async () => /paused/.test(await page.textContent('#until')), 'the pause');
  app.fake.seed({ description: 'Web timer', start: at(26, 15) });
  await app.poll({ op: 'refresh', full: true });
  await until(async () => (await page.inputValue('#desc')) === 'Web timer', 'the web timer in the bar');
  assert.equal(await page.locator('#until').isHidden(), true, 'not shown as paused');
}));

test('“A” with a timer running since the night offers a stretch that can be saved', withApp({ seed: (fake) => fake.seed({ description: 'All night', start: at(25, 22) }) }, async (app) => {
  const page = app.today;
  await page.keyboard.press('KeyA');
  await page.waitForSelector('.popup');
  await page.fill('.popup .what', 'Squeezed in');
  await page.keyboard.press('Enter');
  await written(app);
  assert.equal(named(app, 'Squeezed in').length, 1);
}));

test('time planned for later today is not counted as tracked yet', withApp({ seed: (fake) => {
  fake.seed({ description: 'Done', start: at(26, 9), stop: at(26, 15) });
  fake.seed({ description: 'Later', start: at(26, 17), stop: at(26, 18) });
}, pages: ['today', 'mini'] }, async (app) => {
  assert.match(await tracked(app.today), /^6:00:/);
  assert.equal(app.shell.state.today, 6 * 3600);
  assert.match(await app.mini.textContent('#daily'), /^6:00 /);
}));

// The entry popup

test('the popup of a running timer can stop it now, and names what each field is', withApp({ seed: (fake) => fake.seed({ description: 'Live one', start: at(26, 14) }) }, async (app) => {
  const page = app.today;
  await page.click('#duration');
  await page.waitForSelector('.popup');
  assert.deepEqual(await page.locator('.popup .tgrid label').allTextContents(), ['Start', 'End', 'Duration']);
  assert.match(await page.textContent('.popup .phead'), /Running timer/);
  await page.locator('.popup .note .ghostbtn', { hasText: 'Stop now' }).click();
  await page.click('.popup .primary');
  await written(app);
  assert.equal(app.fake.running(), null, 'stopped');
  assert.equal(clockOf(named(app, 'Live one')[0].stop), '15:20');
}));
