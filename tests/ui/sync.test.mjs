// Syncing: the bridge script against a fake Toggl that fails in the ways the real one does.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startApp, until, sleep } from './harness.mjs';

const MIN = 60000;
const HOUR = 60 * MIN;

/** Runs `body` with a started app and closes it, failing on any script error in a page. */
export const withApp = (options, body) => async () => {
  const app = await startApp(options);
  try {
    await body(app);
    assert.deepEqual(app.shell.errors.filter((error) => !/Failed to load resource/.test(error)), []);
  } finally {
    await app.close();
  }
};

const state = (app) => app.shell.state;
const errors = (app) => app.shell.log.filter(([from, message]) => from === 'bridge' && message.type === 'error').map(([, message]) => message);
const writes = (app) => app.fake.requests.filter((request) => request.method !== 'GET');
const synced = (app) => until(() => state(app).sync && state(app).sync.pending === 0 && !state(app).sync.problem, 'everything to be sent');
/** Brings the network back, as the next poll of the shell would notice. */
const reconnect = async (app) => {
  app.fake.mode = 'ok';
  await app.poll();
  await synced(app);
};

test('a start shows at once, before Toggl has answered', withApp({}, async (app) => {
  app.fake.delay = 1500;
  const before = Date.now();
  await app.shell.bridge({ op: 'start', entry: { description: 'Instant', project_id: 11 } });
  await until(() => state(app).current && state(app).current.description === 'Instant', 'the optimistic state', 800);
  assert.ok(Date.now() - before < 800);
  assert.equal(state(app).current.unsynced, true);
  assert.equal(state(app).current.billable, true, 'billable as its project');
  app.fake.delay = 0;
  await synced(app);
  assert.ok(state(app).current.id > 0, 'the real id replaces the temporary one');
  assert.equal(state(app).current.unsynced, undefined);
}));

test('a timer started and stopped offline arrives as one finished entry with its own times', withApp({}, async (app) => {
  app.fake.mode = 'offline';
  const startedAt = app.now() - 20 * MIN;
  await app.shell.bridge({ op: 'start', entry: { description: 'On the train' }, start: startedAt });
  await until(() => state(app).sync.problem === 'offline', 'offline to be noticed');
  assert.equal(state(app).current.description, 'On the train', 'the timer runs on screen while offline');
  await app.shell.bridge({ op: 'stop' });
  await until(() => !state(app).current && state(app).todayEntries.length === 1, 'the stop on screen');
  assert.equal(app.fake.live().length, 0);
  await reconnect(app);
  const [entry, ...others] = app.fake.live();
  assert.equal(others.length, 0);
  assert.equal(entry.description, 'On the train');
  assert.ok(Math.abs(Date.parse(entry.start) - startedAt) < 1000);
  assert.ok(entry.stop && entry.duration >= 19 * 60);
}));

test('a timer started offline keeps its start time and keeps running', withApp({}, async (app) => {
  app.fake.mode = 'offline';
  await app.shell.bridge({ op: 'start', entry: { description: 'Offline focus' } });
  await until(() => state(app).sync.problem === 'offline', 'offline');
  const shownStart = state(app).current.start;
  await sleep(1200);
  await reconnect(app);
  assert.equal(app.fake.running().description, 'Offline focus');
  assert.ok(Math.abs(Date.parse(app.fake.running().start) - shownStart) < 1000);
}));

test('it retries by itself, without waiting for the next poll', withApp({}, async (app) => {
  app.fake.fail('offline', (method) => method === 'POST');
  await app.shell.bridge({ op: 'start', entry: { description: 'Blip' } });
  await until(() => app.fake.running(), 'the retry', 9000);
  await synced(app);
  assert.equal(app.fake.live().length, 1);
}));

test('an answer lost on the way does not make the entry twice', withApp({}, async (app) => {
  app.fake.fail('lost', (method) => method === 'POST');
  await app.shell.bridge({ op: 'add', entry: { description: 'Only once', project_id: 12 }, start: app.now() - 2 * HOUR, seconds: 1800 });
  await until(() => state(app).sync.problem, 'the lost answer');
  assert.equal(app.fake.live().length, 1, 'it did arrive');
  assert.equal(state(app).todayEntries.length, 1, 'and is not shown twice either');
  await reconnect(app);
  assert.equal(app.fake.live().length, 1);
  assert.equal(app.fake.count('POST', /time_entries$/), 1);
}));

test('a timer started on the phone is not stopped by a late offline start', withApp({}, async (app) => {
  app.fake.mode = 'offline';
  const mine = app.now() - 30 * MIN;
  await app.shell.bridge({ op: 'start', entry: { description: 'Laptop, offline' }, start: mine });
  await until(() => state(app).sync.problem === 'offline', 'offline');
  // The change is old by the time it can be sent.
  await app.shell.bridgePage.clock.fastForward(2 * MIN);
  // Started on the phone after the laptop's timer was asked for.
  const phone = app.now();
  app.fake.seed({ description: 'Started on the phone', start: phone });
  await reconnect(app);
  assert.equal(app.fake.running().description, 'Started on the phone');
  const ours = app.fake.live().find((entry) => entry.description === 'Laptop, offline');
  assert.ok(Math.abs(Date.parse(ours.stop) - phone) < 1000, 'ours ends where the phone one begins');
}));

test('a late offline stop leaves alone a timer started elsewhere meanwhile', withApp({ seed: (fake, now) => fake.seed({ description: 'Morning', start: now - 2 * HOUR }) }, async (app) => {
  app.fake.mode = 'offline';
  await app.shell.bridge({ op: 'stop' });
  await until(() => state(app).sync.problem === 'offline', 'offline');
  await app.shell.bridgePage.clock.fastForward(2 * MIN);
  app.fake.seed({ description: 'Phone, later', start: app.now() - 10 * MIN });
  await reconnect(app);
  assert.equal(app.fake.running().description, 'Phone, later');
}));

test('stop means the timer that is running now, wherever it was started', withApp({ seed: (fake, now) => fake.seed({ description: 'Old', start: now - 2 * HOUR }) }, async (app) => {
  app.fake.seed({ description: 'Switched on the phone', start: app.now() - 10 * MIN });
  await app.shell.bridge({ op: 'stop' });
  await synced(app);
  await until(() => !app.fake.running(), 'the stop');
}));

test('the hotkey toggle looks at Toggl first', withApp({}, async (app) => {
  await app.shell.bridgePage.clock.fastForward(10000);
  app.fake.seed({ description: 'From the website', start: app.now() - 10 * MIN });
  await app.shell.bridge({ op: 'toggle' });
  await synced(app);
  await until(() => !app.fake.running(), 'toggle to stop it');
  assert.equal(app.fake.live().length, 1, 'nothing new was started');
}));

test('waiting changes survive a restart and are sent once', withApp({ seed: (fake, now) => fake.seed({ description: 'Seeded', start: now - 3 * HOUR, stop: now - 2 * HOUR }) }, async (app) => {
  app.fake.mode = 'offline';
  await app.shell.bridge({ op: 'add', entry: { description: 'Before restart' }, start: app.now() - HOUR, seconds: 600 });
  await until(() => state(app).sync.problem === 'offline', 'offline');
  await app.restartBridge();
  // Still offline: the cached day is shown, with the waiting change on it.
  await until(() => state(app).type === 'state' && state(app).todayEntries.length === 2, 'the cached state');
  await reconnect(app);
  assert.equal(app.fake.live().filter((entry) => entry.description === 'Before restart').length, 1);
}));

test('a refused edit is reported and dropped, and does not log the user out', withApp({ seed: (fake, now) => fake.seed({ description: 'Locked', start: now - 2 * HOUR, stop: now - HOUR }) }, async (app) => {
  const id = app.fake.entries[0].id;
  app.fake.fail('forbidden', (method) => method === 'PUT');
  await app.shell.bridge({ op: 'update', id, description: 'Changed' });
  await until(() => errors(app).length, 'the report');
  assert.match(errors(app)[0].message, /Could not save “Locked”/);
  assert.equal(errors(app)[0].lost, true);
  await synced(app);
  assert.equal(state(app).auth, true);
  await until(() => state(app).todayEntries[0].description === 'Locked', 'the screen to show what Toggl has');
}));

test('a rejected change does not hold up the ones behind it', withApp({}, async (app) => {
  app.fake.fail('rejected', (method) => method === 'POST');
  await app.shell.bridge({ op: 'add', entry: { description: 'Rejected' }, start: app.now() - 3 * HOUR, seconds: 600 });
  await app.shell.bridge({ op: 'add', entry: { description: 'Fine' }, start: app.now() - 2 * HOUR, seconds: 600 });
  await synced(app);
  await until(() => app.fake.live().length === 1, 'the second one');
  assert.equal(app.fake.live()[0].description, 'Fine');
  assert.equal(errors(app).length, 1);
}));

test('signed out: changes wait for the login', withApp({}, async (app) => {
  app.fake.mode = 'offline';
  await app.shell.bridge({ op: 'add', entry: { description: 'Kept through logout' }, start: app.now() - HOUR, seconds: 600 });
  await until(() => state(app).sync.problem === 'offline', 'offline');
  app.fake.mode = 'loggedout';
  await app.poll();
  await until(() => state(app).auth === false, 'signed out');
  assert.equal(state(app).sync.pending, 1);
  await reconnect(app);
  assert.equal(state(app).auth, true);
  assert.equal(app.fake.live().length, 1);
}));

test('the hourly limit is waited out instead of hammered', withApp({}, async (app) => {
  app.fake.mode = 'quota';
  await app.shell.bridge({ op: 'add', entry: { description: 'Limited' }, start: app.now() - HOUR, seconds: 600 });
  await until(() => state(app).sync.problem === 'quota', 'the quota notice');
  const wait = state(app).sync.retryAt - app.now();
  assert.ok(wait > 100000 && wait <= 121000, `waits what Toggl said, got ${wait}`);
  const before = app.fake.requests.length;
  await sleep(1500);
  assert.equal(app.fake.requests.length, before, 'no requests while waiting');
  assert.equal(state(app).todayEntries.length, 1, 'the change is on screen');
  await reconnect(app);
  assert.equal(app.fake.live().length, 1);
}));

for (const mode of ['captive', 'server', 'ratelimit']) {
  test(`a ${mode} answer keeps the change for later`, withApp({}, async (app) => {
    app.fake.mode = mode;
    await app.shell.bridge({ op: 'add', entry: { description: mode }, start: app.now() - HOUR, seconds: 600 });
    await until(() => state(app).sync.problem, 'the problem');
    assert.equal(state(app).sync.pending, 1);
    assert.equal(errors(app).length, 0);
    await reconnect(app);
    assert.equal(app.fake.live().length, 1);
  }));
}

test('a request that never answers does not block the rest', withApp({}, async (app) => {
  app.fake.delay = 60000;
  await app.poll();
  await sleep(300);
  app.fake.delay = 0;
  await app.shell.bridge({ op: 'start', entry: { description: 'After a hung request' } });
  await until(() => app.fake.running(), 'the command to get through', 25000);
}));

test('an entry deleted elsewhere: editing it says so, deleting it again is quiet', withApp({ seed: (fake, now) => { fake.seed({ description: 'Gone', start: now - 3 * HOUR, stop: now - 2 * HOUR }); fake.seed({ description: 'Also gone', start: now - 2 * HOUR, stop: now - HOUR }); } }, async (app) => {
  const [gone, also] = app.fake.entries.map((entry) => entry.id);
  for (const entry of app.fake.entries) entry.server_deleted_at = new Date().toISOString();
  await app.shell.bridge({ op: 'remove', id: also });
  await synced(app);
  assert.equal(errors(app).length, 0);
  await app.shell.bridge({ op: 'update', id: gone, description: 'Edit' });
  await until(() => errors(app).length, 'the report');
  assert.match(errors(app)[0].message, /no longer (exists|in the list)/);
}));

test('deleting and restoring keeps the task, the tags and a running timer running', withApp({ seed: (fake, now) => fake.seed({ description: 'With task', project_id: 11, task_id: 555, tags: ['deep'], start: now - HOUR }) }, async (app) => {
  const shown = state(app).current;
  await app.shell.bridge({ op: 'remove', id: shown.id });
  await until(() => !app.fake.running(), 'the delete');
  await app.shell.bridge({ op: 'restore', entry: shown, deletedAt: app.now() });
  await until(() => app.fake.running(), 'the timer to run again');
  const back = app.fake.running();
  assert.equal(back.task_id, 555);
  assert.deepEqual(back.tags, ['deep']);
  assert.ok(Math.abs(Date.parse(back.start) - shown.start) < 1000);
}));

test('splitting keeps the task and survives being offline', withApp({ seed: (fake, now) => fake.seed({ description: 'Long one', project_id: 11, task_id: 7, start: now - 3 * HOUR, stop: now - HOUR }) }, async (app) => {
  const [entry] = state(app).todayEntries;
  app.fake.mode = 'offline';
  const middle = entry.start + HOUR;
  await app.shell.bridge({ op: 'split', id: entry.id, at: middle });
  await until(() => state(app).todayEntries.length === 2, 'both halves on screen');
  await reconnect(app);
  const halves = app.fake.live().sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
  assert.equal(halves.length, 2);
  assert.deepEqual(halves.map((half) => [half.task_id, half.duration]), [[7, 3600], [7, 3600]]);
}));

test('edits to an entry Toggl has not seen yet are folded into it', withApp({}, async (app) => {
  app.fake.mode = 'offline';
  await app.shell.bridge({ op: 'add', entry: { description: 'Draft' }, start: app.now() - 2 * HOUR, seconds: 600 });
  await until(() => state(app).sync.problem === 'offline' && state(app).todayEntries.length === 1, 'the draft');
  // The first try may have reached Toggl as far as the app knows, so these wait as their own changes.
  const temp = state(app).todayEntries[0].id;
  await app.shell.bridge({ op: 'update', id: temp, description: 'Final', project_id: 13 });
  await until(() => state(app).todayEntries[0].description === 'Final', 'the edit on screen');
  await reconnect(app);
  const [entry, ...others] = app.fake.live();
  assert.equal(others.length, 0);
  assert.deepEqual([entry.description, entry.project_id], ['Final', 13]);
}));

test('a temporary id still works after the entry has reached Toggl', withApp({}, async (app) => {
  await app.shell.bridge({ op: 'add', entry: { description: 'Quick' }, start: app.now() - 2 * HOUR, seconds: 600 });
  await synced(app);
  await app.shell.bridge({ op: 'remove', id: -1 });
  await until(() => app.fake.live().length === 0, 'the delete by the old id');
}));

test('a forgotten timer can be given the time it really ended', withApp({ seed: (fake, now) => fake.seed({ description: 'Forgot', start: now - 4 * HOUR }) }, async (app) => {
  const { id } = state(app).current;
  const ended = Math.floor((app.now() - 2 * HOUR) / MIN) * MIN;
  await app.shell.bridge({ op: 'update', id, stop: ended });
  await until(() => !app.fake.running(), 'the stop');
  assert.equal(Date.parse(app.fake.live()[0].stop), ended);
}));

test('changes made elsewhere show up on the next poll', withApp({}, async (app) => {
  app.fake.seed({ description: 'Running on phone', start: app.now() - 10 * MIN });
  await app.poll();
  await until(() => state(app).current && state(app).current.description === 'Running on phone', 'the phone timer');
  app.fake.stopRunning(app.now());
  await app.poll();
  await until(() => !state(app).current && state(app).todayEntries.length === 1, 'its finished entry, not only its absence');
}));

test('the API token never reaches local storage', withApp({}, async (app) => {
  app.fake.me.api_token = 'SECRET-TOKEN';
  await app.poll({ op: 'retry' });
  await sleep(800);
  const stored = await app.shell.bridgePage.evaluate(() => JSON.stringify(localStorage));
  assert.ok(stored.length > 100, 'something is cached');
  assert.ok(!stored.includes('SECRET-TOKEN'));
}));

// Found by the independent review.

test('a stop given while the start is still unconfirmed survives a restart', withApp({}, async (app) => {
  app.fake.fail('lost', (method) => method === 'POST');
  await app.shell.bridge({ op: 'start', entry: { description: 'Unconfirmed' } });
  await until(() => state(app).sync.problem, 'the lost answer');
  app.fake.fail('offline', (method) => method === 'PATCH' || method === 'PUT');
  await app.shell.bridge({ op: 'stop' });
  // The retry adopts the entry, then the stop itself fails, and the app restarts.
  await until(() => app.fake.faults.every((fault) => !fault.times), 'the stop to fail once', 12000);
  await sleep(200);
  await app.restartBridge();
  await until(() => !app.fake.running(), 'the stop to arrive after the restart', 12000);
  assert.equal(app.fake.live().length, 1);
}));

for (const op of ['start', 'stop', 'toggle']) {
  test(`a ${op} that had to wait leaves alone a timer started after it was given`, withApp({}, async (app) => {
    const phone = app.fake.seed({ description: 'Started on the phone later', start: app.now() - 10 * MIN });
    await app.poll({ op: 'refresh', full: true });
    await until(() => state(app).current, 'the phone timer on screen');
    const issued = app.now() - 20 * MIN;
    await app.shell.bridge({ op, entry: { description: 'Asked for earlier' }, issued });
    await sleep(1200);
    await synced(app);
    assert.equal(app.fake.running().id, phone.id, 'the phone timer still runs');
    const mine = app.fake.live().find((entry) => entry.description === 'Asked for earlier');
    if (op === 'start') {
      assert.deepEqual([Date.parse(mine.start), Date.parse(mine.stop)].map((time) => Math.round(time / 1000)),
        [issued, Date.parse(phone.start)].map((time) => Math.round(time / 1000)), 'ours ends where the later one begins');
    } else assert.equal(app.fake.live().length, 1);
  }));
}

test('an edit does not undo what another device changed in the meantime', withApp({ seed: (fake, now) => fake.seed({ description: 'Shared', start: now - 3 * HOUR, stop: now - 2 * HOUR }) }, async (app) => {
  const [entry] = app.fake.entries;
  const longer = new Date(Date.parse(entry.stop) + 30 * MIN).toISOString();
  // The phone moves the end; the bridge has not read it yet.
  Object.assign(entry, { stop: longer, duration: entry.duration + 1800, tags: ['from phone'] });
  await app.shell.bridge({ op: 'update', id: entry.id, description: 'Renamed here' });
  await until(() => app.fake.entries[0].description === 'Renamed here', 'the rename');
  assert.deepEqual([Date.parse(app.fake.entries[0].stop), app.fake.entries[0].tags], [Date.parse(longer), ['from phone']]);
}));

test('an offline edit still arrives after the entry has left the two-week list', withApp({ seed: (fake, now) => fake.seed({ description: 'Old', start: now - 13 * 24 * HOUR, stop: now - 13 * 24 * HOUR + HOUR }) }, async (app) => {
  const [entry] = app.fake.entries;
  app.fake.mode = 'offline';
  await app.shell.bridge({ op: 'update', id: entry.id, description: 'Old, renamed' });
  await until(() => state(app).sync.problem === 'offline', 'offline');
  await app.shell.bridgePage.clock.fastForward(3 * 24 * HOUR);
  await reconnect(app);
  assert.equal(app.fake.entries[0].description, 'Old, renamed');
  assert.equal(errors(app).length, 0);
}));

test('waiting changes never reach another account, even after restarts while signed out', withApp({}, async (app) => {
  app.fake.mode = 'offline';
  await app.shell.bridge({ op: 'add', entry: { description: 'Account A' }, start: app.now() - HOUR, seconds: 600 });
  await until(() => state(app).sync.problem === 'offline', 'offline');
  app.fake.mode = 'loggedout';
  await app.poll();
  await until(() => state(app).auth === false, 'signed out');
  for (let restart = 0; restart < 2; restart += 1) {
    await app.restartBridge();
    await until(() => state(app).auth === false, 'signed out after the restart');
  }
  app.fake.me.id = 2;
  app.fake.mode = 'ok';
  await app.poll();
  await until(() => state(app).auth === true, 'the other account');
  await synced(app);
  await sleep(300);
  assert.equal(app.fake.live().length, 0);
  assert.match(errors(app)[0].message, /Another account signed in: 1 unsent change/);
}));

test('a dropped change is named by its own entry, not by the running timer', withApp({ seed: (fake, now) => {
  fake.seed({ description: 'Edited one', start: now - 3 * HOUR, stop: now - 2 * HOUR });
  fake.seed({ description: 'Running one', start: now - HOUR });
} }, async (app) => {
  const [edited] = app.fake.entries;
  edited.server_deleted_at = new Date().toISOString();
  await app.shell.bridge({ op: 'update', id: edited.id, description: 'x' });
  await until(() => errors(app).length, 'the report');
  assert.match(errors(app)[0].message, /“Edited one”/);
}));

test('“discard and continue” starts nothing when the timer was changed elsewhere', withApp({ seed: (fake, now) => fake.seed({ description: 'Desk work', start: now - 2 * HOUR }) }, async (app) => {
  const { id } = state(app).current;
  app.fake.stopRunning(app.now() - 30 * MIN);
  const phone = app.fake.seed({ description: 'Phone task', start: app.now() - 20 * MIN });
  await app.shell.bridge({ op: 'stopAt', id, at: app.now() - HOUR, resume: true });
  await until(() => errors(app).length, 'the report');
  await synced(app);
  await sleep(300);
  assert.equal(app.fake.running().id, phone.id);
  assert.equal(app.fake.live().length, 2, 'no copy was made');
}));

test('“discard and continue” still continues when only the answer to the cut was lost', withApp({ seed: (fake, now) => fake.seed({ description: 'Desk work', start: now - 2 * HOUR }) }, async (app) => {
  const { id } = state(app).current;
  app.fake.fail('lost', (method) => method === 'PUT');
  await app.shell.bridge({ op: 'stopAt', id, at: app.now() - HOUR, resume: true });
  await until(() => app.fake.live().length === 2, 'the copy', 12000);
  await synced(app);
  assert.equal(app.fake.running().description, 'Desk work');
  assert.equal(errors(app).length, 0);
}));

test('a time stopped offline holds even if another device ended the entry later', withApp({ seed: (fake, now) => fake.seed({ description: 'R', start: now - 3 * HOUR }) }, async (app) => {
  app.fake.mode = 'offline';
  const switched = app.now();
  await app.shell.bridge({ op: 'start', entry: { description: 'B, on the laptop' } });
  await until(() => state(app).sync.problem === 'offline', 'offline');
  await app.shell.bridgePage.clock.fastForward(2 * HOUR);
  app.fake.seed({ description: 'P, on the phone', start: switched + HOUR });
  await reconnect(app);
  const by = (name) => app.fake.live().find((entry) => entry.description === name);
  assert.ok(Math.abs(Date.parse(by('R').stop) - switched) < 5000, 'R ends when the laptop switched');
  assert.ok(Math.abs(Date.parse(by('B, on the laptop').stop) - (switched + HOUR)) < 1000);
  assert.equal(app.fake.running().description, 'P, on the phone');
}));

test('a split Toggl refuses does not count the second half twice', withApp({ seed: (fake, now) => fake.seed({ description: 'Locked split', start: now - 3 * HOUR, stop: now - HOUR }) }, async (app) => {
  const [entry] = state(app).todayEntries;
  app.fake.fail('rejected', (method) => method === 'PUT');
  await app.shell.bridge({ op: 'split', id: entry.id, at: entry.start + HOUR });
  await until(() => errors(app).length, 'the report');
  await synced(app);
  await sleep(300);
  assert.equal(app.fake.live().length, 1);
  assert.equal(app.fake.live()[0].duration, 7200);
}));

test('a stop sent at once is timed by Toggl, not by this computer', withApp({ seed: (fake, now) => fake.seed({ description: 'Server timed', start: now - HOUR }) }, async (app) => {
  await app.shell.bridge({ op: 'stop' });
  await until(() => !app.fake.running(), 'the stop');
  assert.deepEqual([app.fake.count('PATCH', /stop$/), app.fake.count('PUT', /time_entries/)], [1, 0]);
}));

test('splitting with resumeAt carves an untracked break and survives offline', withApp({ seed: (fake, now) => fake.seed({ description: 'Deep block', project_id: 11, task_id: 9, start: now - 4 * HOUR, stop: now - HOUR }) }, async (app) => {
  const [entry] = state(app).todayEntries;
  app.fake.mode = 'offline';
  const at = entry.start + HOUR;
  const resumeAt = at + 30 * MIN;
  await app.shell.bridge({ op: 'split', id: entry.id, at, resumeAt });
  await until(() => state(app).todayEntries.length === 2, 'two entries around the break');
  await reconnect(app);
  const halves = app.fake.live().sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
  assert.equal(halves.length, 2);
  assert.deepEqual(halves.map((h) => [h.task_id, h.duration]), [[9, 3600], [9, 5400]]);
}));

test('planned entries on future days do not inflate today total', withApp({ seed: (fake, now) => {
  fake.seed({ description: 'Done today', start: now - 2 * HOUR, stop: now - HOUR });
  fake.seed({ description: 'Planned tomorrow', start: now + 24 * HOUR, stop: now + 27 * HOUR });
} }, async (app) => {
  await until(() => state(app).type === 'state', 'initial state');
  assert.equal(state(app).today, 3600);
  assert.equal(state(app).todayEntries.length, 1);
  assert.equal(state(app).pastEntries.length, 1);
}));
