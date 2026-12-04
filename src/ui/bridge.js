// Runs in a nearly empty page on the Toggl origin that the shell keeps in a hidden window.
// Being on that origin, it talks to the Toggl API with the same login as the web app, without
// the web app itself having to be loaded. It reports the timer state to the shell, and the shell
// sends commands back through cmd().
//
// Changes work offline. A command is turned into mutations at once, with the time it was given,
// and the state sent back already shows them. They wait in an outbox (kept in localStorage, so
// they survive a restart) until Toggl has taken them, in order.
(() => {
  if (window.top !== window || window.__togglDesktop) return;
  // Anything else here is an error page (no connection): the shell reloads it when it stays silent.
  if (location.hostname !== 'track.toggl.com') return;

  const send = (message) => {
    try { window.ipc.postMessage(JSON.stringify(message)); } catch (_) { /* shell not attached */ }
  };

  const SLOW_DATA_MAX_AGE_MS = 5 * 60 * 1000;
  const ENTRIES_MAX_AGE_MS = 2 * 60 * 1000;
  const REQUEST_TIMEOUT_MS = 15000;
  const RETRY_MS = [3000, 6000, 12000, 30000, 60000];
  const RECENT_LIMIT = 30;
  const HISTORY_DAYS = 14;
  const FUTURE_DAYS = 8;
  const STORE_KEY = 'toggl-desktop.sync.v1';
  /** A change older than this when it is sent was made while Toggl could not be reached. */
  const LATE_MS = 60 * 1000;
  /** One sent later than this after it was given had to wait: for the shell, or for the network. */
  const WAITED_MS = 5 * 1000;

  // What Toggl last told us.
  let me = null;               // only the fields used here: never the API token /me also returns
  let projectsById = new Map();
  let dailyGoalSeconds = null; // the user's daily goal in Toggl, when there is one
  let timeFormat = null;       // the user's time-of-day format in Toggl: 'h:mm A' or 'H:mm'
  let entries = [];
  let current = null;          // the running entry exactly as the API returned it
  let slowDataAt = 0;
  let entriesAt = 0;
  let loaded = false;          // there is something real to show (from Toggl or from the cache)

  // What is still to be told to Toggl.
  let outbox = [];
  let nextTemp = -1;           // ids of entries Toggl does not know yet are negative
  const realIds = new Map();   // temporary id -> the id Toggl gave

  let signedOut = false;
  let problem = null;          // null | 'offline' | 'server' | 'quota' | 'ratelimit'
  let retryAt = 0;
  let retryTimer = 0;
  let failures = 0;
  let lastSync = 0;
  let sentProjects = '';
  let lastStateSig = '';
  let emittedOnce = false;
  let pullWanted = null;       // null | { full }
  let giving = 0;              // when the command being carried out was given
  let fresh = false;           // Toggl has been read since this page loaded
  let deferred = [];           // commands that wait for a new look at Toggl
  let working = null;

  const clone = (value) => (value === null || value === undefined ? value : JSON.parse(JSON.stringify(value)));
  const iso = (ms) => new Date(ms).toISOString();
  const minuteFloor = (ms) => Math.floor(ms / 60000) * 60000;
  const midnight = (ms) => new Date(ms).setHours(0, 0, 0, 0);
  const resolveId = (id) => (realIds.has(id) ? realIds.get(id) : id);
  const named = (description) => `“${description || 'No description'}”`;

  // The outbox and the last known state survive restarts of the app.
  function persist() {
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify({
        outbox: outbox.map(({ sending, ...mutation }) => mutation),
        nextTemp,
        cache: me && !signedOut
          ? { me, projects: [...projectsById.values()], entries, current, goal: dailyGoalSeconds, timeFormat, lastSync }
          : null,
        // Kept while signed out: waiting changes belong to this account and no other.
        owner: me ? me.id : owner,
      }));
    } catch (_) { /* storage full or blocked: syncing still works while the app runs */ }
  }

  let owner = null;
  function restore() {
    try {
      const saved = JSON.parse(localStorage.getItem(STORE_KEY) || 'null');
      if (!saved) return;
      // A change that was being sent when the app closed may or may not have arrived.
      outbox = (saved.outbox || []).map((mutation) => (mutation.tried ? { ...mutation, unsure: true } : mutation));
      nextTemp = saved.nextTemp || -1;
      owner = saved.owner;
      const cache = saved.cache;
      if (!cache) return;
      me = cache.me;
      projectsById = new Map(cache.projects.map((project) => [project.id, project]));
      entries = cache.entries;
      current = cache.current;
      dailyGoalSeconds = cache.goal;
      timeFormat = cache.timeFormat;
      lastSync = cache.lastSync || 0;
      loaded = true;
    } catch (_) { /* an unreadable store is as good as none */ }
  }

  // The API

  function failure(kind, message, retryIn) {
    return Object.assign(new Error(message), { kind, retryIn });
  }

  async function api(method, path, body) {
    let response;
    let text;
    try {
      response = await fetch('/api/v9' + path, {
        method,
        credentials: 'include',
        headers: body ? { 'Content-Type': 'application/json' } : undefined,
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      text = await response.text();
    } catch (_) {
      throw failure('offline', 'Cannot reach Toggl');
    }
    const { status } = response;
    const said = text.replace(/^"|"\s*$/g, '').trim().slice(0, 160);
    if (status === 401) throw failure('auth', 'Log in to Toggl Track');
    // 403 is also what Toggl answers for one thing the user may not touch: only /me tells them apart.
    if (status === 403) throw failure(path === '/me' ? 'auth' : 'forbidden', said || 'Toggl did not allow this');
    if (status === 402) {
      const resets = Number(response.headers.get('X-Toggl-Quota-Resets-In'));
      const spent = response.headers.get('X-Toggl-Quota-Remaining') === '0' || /limit/i.test(text);
      if (spent) throw failure('quota', 'Toggl’s hourly request limit is used up', resets > 0 ? resets * 1000 : 5 * 60000);
      throw failure('rejected', said || 'This needs a paid Toggl plan');
    }
    if (status === 429) throw failure('ratelimit', 'Toggl asked to slow down', 10000);
    if (status >= 500) throw failure('server', `Toggl is having trouble (${status})`);
    if (status === 404 || status === 410) throw failure('gone', said || 'Not found');
    if (!response.ok) throw failure('rejected', said || `Toggl answered ${status}`);
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch (_) {
      // A sign-in page of a hotel or office network answers 200 with HTML.
      throw failure('offline', 'Cannot reach Toggl');
    }
  }

  async function loadSlowData() {
    const user = await api('GET', '/me');
    const projects = await api('GET', '/me/projects');
    // Another account signed in: what is cached or waiting belongs to the previous one.
    if (owner !== null && owner !== user.id) {
      if (outbox.length) {
        send({ type: 'error', lost: true, message: `Another account signed in: ${outbox.length} unsent ${outbox.length === 1 ? 'change' : 'changes'} of the previous one dropped` });
      }
      outbox = [];
      entries = [];
      current = null;
      entriesAt = 0;
    }
    owner = user.id;
    me = { id: user.id, default_workspace_id: user.default_workspace_id, beginning_of_week: user.beginning_of_week };
    projectsById = new Map((projects || []).map((project) => [project.id, project]));
    // Goals are a plan feature: no goal, or no access to goals, simply leaves the default target.
    try {
      const goals = await api('GET', `/workspaces/${me.default_workspace_id}/goals`);
      const daily = (goals || []).find((goal) =>
        goal.recurrence === 'daily' && goal.comparison === 'more_than' && goal.active !== false && goal.target_seconds > 0);
      dailyGoalSeconds = daily ? daily.target_seconds : null;
    } catch (_) {
      dailyGoalSeconds = null;
    }
    try {
      timeFormat = (await api('GET', '/me/preferences')).timeofday_format || null;
    } catch (_) {
      timeFormat = null;
    }
    slowDataAt = Date.now();
  }

  async function loadEntries() {
    // Two weeks back and one week ahead for planned entries.
    const now = new Date();
    const from = new Date(now.getFullYear(), now.getMonth(), now.getDate() - HISTORY_DAYS).toISOString();
    const until = new Date(now.getFullYear(), now.getMonth(), now.getDate() + FUTURE_DAYS).toISOString();
    entries = (await api('GET', `/me/time_entries?meta=true&start_date=${encodeURIComponent(from)}&end_date=${encodeURIComponent(until)}`)) || [];
    entriesAt = Date.now();
  }

  async function loadCurrent() {
    current = (await api('GET', '/me/time_entries/current')) || null;
    return current;
  }

  /** Puts an entry Toggl just returned into what we know, so the screen does not flick back. */
  function keep(entry) {
    if (!entry || !entry.id) return;
    const known = entries.find((candidate) => candidate.id === entry.id) || {};
    const project = projectsById.get(entry.project_id);
    const merged = { ...known, ...entry, project_name: project ? project.name : '', project_color: project ? project.color : '' };
    entries = [merged, ...entries.filter((candidate) => candidate.id !== entry.id)];
    if (!merged.stop) {
      // Whatever Toggl stopped to start this one: when it ended is only in the list.
      if (current && current.id !== merged.id) want(true);
      // Toggl runs one timer: whatever else we thought was running has been stopped.
      entries = entries.filter((candidate) => candidate.stop || candidate.id === merged.id);
      current = merged;
    } else if (current && current.id === merged.id) current = null;
  }

  function forget(id) {
    entries = entries.filter((entry) => entry.id !== id);
    if (current && current.id === id) current = null;
  }

  // What the screen shows: Toggl's state with the waiting changes applied on top.

  const sameStart = (a, b) => Math.abs(Date.parse(a) - b) < 1000;
  /** The entry a create made, when it did arrive although the answer was lost. */
  function alreadyThere(list, mutation) {
    return list.find((entry) => entry.id > 0 && !entry.server_deleted_at && sameStart(entry.start, mutation.start)
      && (entry.description || '') === mutation.fields.description && (entry.project_id || null) === mutation.fields.project_id);
  }

  function withLength(entry) {
    entry.duration = entry.stop ? Math.round((Date.parse(entry.stop) - Date.parse(entry.start)) / 1000) : -1;
    return entry;
  }

  function projected() {
    const map = new Map();
    for (const entry of entries) {
      // Only `current` says what is running: a running entry in the list may be an old picture.
      if (!entry.server_deleted_at && entry.stop) map.set(entry.id, { ...entry });
    }
    if (current) map.set(current.id, { ...current, stop: null, duration: -1 });
    const running = () => [...map.values()].filter((entry) => !entry.stop).sort((a, b) => Date.parse(b.start) - Date.parse(a.start))[0] || null;
    const end = (entry, at) => { entry.stop = iso(Math.max(at, Date.parse(entry.start) + 1000)); withLength(entry); entry.unsynced = true; };
    for (const mutation of outbox) {
      if (mutation.kind === 'create') {
        if (mutation.unsure && alreadyThere([...map.values()], mutation)) continue;
        if (!mutation.stop) { const other = running(); if (other) end(other, mutation.start); }
        map.set(mutation.tmp, withLength({
          ...mutation.fields, id: mutation.tmp, unsynced: true,
          start: iso(mutation.start), stop: mutation.stop ? iso(mutation.stop) : null,
        }));
      } else if (mutation.kind === 'stop') {
        let target = map.get(resolveId(mutation.id));
        if (!target || target.stop) {
          const other = running();
          target = !mutation.exact && other && Date.parse(other.start) <= mutation.at ? other : null;
        }
        if (target) end(target, mutation.at);
      } else if (mutation.kind === 'patch') {
        const target = map.get(resolveId(mutation.id));
        if (!target) continue;
        const { start, stop, ...fields } = mutation.changes;
        Object.assign(target, fields, { unsynced: true });
        if (start !== undefined) target.start = iso(start);
        if (stop !== undefined) target.stop = iso(stop);
        withLength(target);
      } else if (mutation.kind === 'delete') map.delete(resolveId(mutation.id));
    }
    const list = [...map.values()].sort((a, b) => Date.parse(b.start) - Date.parse(a.start));
    return { list, running: running(), find: (id) => map.get(resolveId(id)) || null };
  }

  // What the shell and its panels need to show an entry or to start a copy of it.
  // `start` and `stop` are milliseconds; a running entry has no stop.
  function view(entry) {
    const project = projectsById.get(entry.project_id);
    const result = {
      id: entry.id,
      workspace_id: entry.workspace_id,
      description: entry.description || '',
      project_id: entry.project_id || null,
      project_name: project ? project.name : entry.project_id ? entry.project_name || '' : '',
      project_color: project ? project.color : entry.project_id ? entry.project_color || '' : '',
      task_id: entry.task_id || null,
      tags: entry.tags || [],
      billable: !!entry.billable,
      start: Date.parse(entry.start),
      stop: entry.stop ? Date.parse(entry.stop) : null,
    };
    if (entry.unsynced) result.unsynced = true;
    return result;
  }

  function syncStatus() {
    return { problem, retryAt: problem ? retryAt : 0, pending: outbox.length, lastSync };
  }

  function projectView(project) {
    if (!project) return null;
    return {
      id: project.id,
      workspace_id: project.workspace_id,
      name: project.name,
      color: project.color || '',
      client_name: project.client_name || '',
      billable: !!project.billable,
    };
  }

  function snapshot(shown = projected()) {
    const now = Date.now();
    const dayStart = midnight(now);
    const startObj = new Date(dayStart);
    const dayEnd = new Date(startObj.getFullYear(), startObj.getMonth(), startObj.getDate() + 1).getTime();
    const seen = new Set();
    const recent = [];
    const todayEntries = [];
    const pastEntries = []; // finished entries outside today (past days and planned future days)
    let today = 0;
    for (const entry of shown.list) {
      // Finished entries only: the running one is reported separately as `current`.
      if (entry.stop && entry.duration >= 0) {
        const entryStart = Date.parse(entry.start);
        const entryStop = Date.parse(entry.stop);
        // An entry over midnight belongs to both days, and each counts only its own part of it.
        // Time planned for later today is not tracked yet: `today` counts up to `todayAt`.
        if (entryStart < dayEnd && entryStop > dayStart) {
          today += Math.round(Math.max(0, Math.min(entryStop, dayEnd, now) - Math.max(entryStart, dayStart)) / 1000);
          todayEntries.push(view(entry));
        } else {
          pastEntries.push(view(entry));
        }
      }
      const key = `${entry.description || ''}|${entry.project_id || 0}|${entry.task_id || 0}`;
      if (seen.has(key) || recent.length >= RECENT_LIMIT) continue;
      seen.add(key);
      recent.push(view(entry));
    }
    // New entries go to the project of the latest entry that had one, unless the user picks another.
    const latestWithProject = (shown.running && shown.running.project_id ? shown.running : null) ||
      shown.list.find((entry) => entry.project_id);
    return {
      type: 'state',
      auth: true,
      current: shown.running ? view(shown.running) : null,
      today,
      todayAt: now,
      todayEntries,
      pastEntries,
      dayStart,

      goal: dailyGoalSeconds,
      timeFormat,
      weekStart: me && Number.isInteger(me.beginning_of_week) ? me.beginning_of_week : 1, // 0 = Sunday
      defaultProject: latestWithProject ? projectView(projectsById.get(latestWithProject.project_id)) : null,
      recent,
      sync: syncStatus(),
    };
  }

  function stateFingerprint() {
    const cur = current ? `${current.id}|${current.start}|${current.description || ''}|${current.project_id || 0}|${!!current.billable}` : '';
    const list = entries.map((e) => `${e.id}|${e.start}|${e.stop || ''}|${e.description || ''}|${e.project_id || 0}|${!!e.billable}|${e.server_deleted_at || ''}`).join(';');
    const projectsKey = [...projectsById.values()]
      .filter((p) => p.active !== false && !p.server_deleted_at)
      .map((p) => `${p.id}|${p.name}|${p.color || ''}|${p.client_name || ''}|${!!p.billable}`)
      .join(';');
    return `${signedOut}|${midnight(Date.now())}|${cur}|${outbox.length}|${dailyGoalSeconds || ''}|${timeFormat || ''}|${me ? me.beginning_of_week : ''}|${projectsKey}|${list}`;
  }

  function emit() {
    if (signedOut) {
      lastStateSig = '';
      return send({ type: 'state', auth: false, sync: syncStatus() });
    }
    if (!loaded) return send({ type: 'sync', sync: syncStatus() });
    const state = snapshot();
    // The project list is big and rarely changes: it goes out only when it does.
    const projects = [...projectsById.values()].filter((project) => project.active !== false && !project.server_deleted_at).map(projectView);
    const key = JSON.stringify(projects);
    if (key !== sentProjects) {
      sentProjects = key;
      state.projects = projects;
    }
    lastStateSig = stateFingerprint();
    emittedOnce = true;
    send(state);
  }

  // Commands become mutations.

  function fieldsOf(entry) {
    const project = projectsById.get(entry.project_id);
    return {
      description: entry.description || '',
      project_id: entry.project_id || null,
      task_id: entry.task_id || null,
      tags: entry.tags || [],
      // A new entry on a billable project is billable, as in the web app; a copy keeps its own flag.
      billable: typeof entry.billable === 'boolean' ? entry.billable : !!(project && project.billable),
      workspace_id: (project && project.workspace_id) || entry.workspace_id || me.default_workspace_id,
    };
  }

  const create = (entry, start, stop) => ({ kind: 'create', tmp: nextTemp--, fields: fieldsOf(entry), start, stop });

  /** A change still waiting, not on its way: later changes to the same entry can be folded into it. */
  const waitingCreate = (id) => outbox.find((mutation) => mutation.kind === 'create' && mutation.tmp === id && !mutation.sending && !mutation.unsure);

  /** Whether `entry` was started after a command that had to wait was given: the command was not
      about it, and must leave it alone. (One carried out at once is about whatever runs, however
      Toggl's clock and this computer's differ.) */
  const overtaken = (entry, given) => Date.now() - given > WAITED_MS && Date.parse(entry.start) > given;

  function add(mutation) {
    // What the entry is called before this change, to name it if the change is refused.
    if (mutation.id !== undefined) mutation.name = (projected().find(mutation.id) || {}).description;
    const waiting = mutation.id !== undefined ? waitingCreate(resolveId(mutation.id)) : null;
    if (waiting) {
      // Toggl has not heard of this entry yet: change what it will hear. A timer started and
      // stopped offline then arrives as one finished entry, and disturbs no other timer.
      if (mutation.kind === 'delete') outbox = outbox.filter((other) => other !== waiting);
      else if (mutation.kind === 'stop') waiting.stop = Math.max(mutation.at, waiting.start + 1000);
      else {
        const { start, stop, ...fields } = mutation.changes;
        Object.assign(waiting.fields, fields);
        if (start !== undefined) waiting.start = start;
        if (stop !== undefined) waiting.stop = stop;
      }
      return;
    }
    outbox.push({ made: giving, ...mutation });
  }

  function plannedNow(shown, now) {
    if (shown.running) return null;
    return shown.list.find((entry) => entry.stop && Date.parse(entry.start) <= now && Date.parse(entry.stop) > now) || null;
  }

  function entryOf(shown, id) {
    const entry = shown.find(id);
    if (!entry) throw new Error('This time entry is no longer in the list');
    return entry;
  }

  const commands = {
    // Starts a task: { entry, start (ms, optional: backdated) }. The running timer stops where the new one begins.
    start(command, shown, now) {
      const start = Number.isFinite(command.start) ? command.start : now;
      if (start > now + 60000) throw new Error('A timer cannot start in the future');
      const running = shown.running;
      // Asked for before the timer that runs now was started: ours ends where that one begins.
      if (running && overtaken(running, now)) return add(create(command.entry || {}, start, Date.parse(running.start)));
      if (running) add({ kind: 'stop', id: running.id, at: start > Date.parse(running.start) ? start : now, switching: true });
      return add(create(command.entry || {}, start, null));
    },
    // Adds a finished block of time: { entry, start (ms), seconds }.
    add(command) {
      if (!(command.seconds > 0) || !Number.isFinite(command.start)) throw new Error('This time entry has no duration');
      // Added blocks sit on whole minutes, like the ones typed into the web app.
      const start = minuteFloor(command.start);
      add(create(command.entry || {}, start, start + Math.round(command.seconds) * 1000));
    },
    stop(command, shown, now) {
      if (shown.running && !overtaken(shown.running, now)) add({ kind: 'stop', id: shown.running.id, at: now });
    },
    // Stops the running timer, ends a planned entry, or continues the most recent entry.
    toggle(command, shown, now) {
      if (shown.running && overtaken(shown.running, now)) {
        return send({ type: 'notice', message: 'Nothing changed: the timer running now was started after the shortcut was pressed.' });
      }
      if (shown.running) return commands.stop(command, shown, now);
      const planned = plannedNow(shown, now);
      if (planned) return commands.endNow({ id: planned.id }, shown, now);
      const last = shown.list[0];
      if (!last) throw new Error('No previous time entry to continue');
      return add(create(view(last), now, null));
    },
    // Changes an entry: { id, description?, project_id?, billable?, start? (ms), stop? (ms) }.
    // A running entry keeps running unless it is given a stop (“I finished at 17:30”).
    update(command, shown, now) {
      const entry = entryOf(shown, command.id);
      const changes = {};
      if (typeof command.description === 'string') changes.description = command.description;
      // `project_id` given (a number, or null for none) moves the entry; left out, it stays.
      if (command.project_id !== undefined) {
        const project = projectsById.get(command.project_id);
        const id = command.project_id === null ? null : project ? project.id : command.project_id;
        if (id !== (entry.project_id || null)) {
          changes.project_id = id;
          changes.task_id = null; // a task belongs to its project
        }
      }
      if (typeof command.billable === 'boolean') changes.billable = command.billable;
      // Picked together with an earlier task: its Toggl task and tags come along.
      if (command.task_id !== undefined && command.task_id !== (changes.task_id !== undefined ? changes.task_id : entry.task_id || null)) changes.task_id = command.task_id;
      if (Array.isArray(command.tags) && JSON.stringify(command.tags) !== JSON.stringify(entry.tags || [])) {
        changes.tags = command.tags;
      }
      const start = Number.isFinite(command.start) ? command.start : Date.parse(entry.start);
      const stop = Number.isFinite(command.stop) ? command.stop : entry.stop ? Date.parse(entry.stop) : null;
      if (stop !== null && !(stop > start)) throw new Error('The end must be later than the start');
      if (stop === null && start > now) throw new Error('A running timer cannot start in the future');
      if (!entry.stop && stop !== null && stop > now + 60000) throw new Error('A timer cannot be stopped in the future');
      if (start !== Date.parse(entry.start)) changes.start = start;
      if (stop !== null && (!entry.stop || stop !== Date.parse(entry.stop))) changes.stop = stop;
      if (Object.keys(changes).length) add({ kind: 'patch', id: entry.id, changes });
    },
    // Ends a planned entry now: { id }.
    endNow(command, shown, now) {
      const entry = entryOf(shown, command.id);
      if (!entry.stop || Date.parse(entry.stop) <= now) throw new Error('This time entry has already ended');
      add({ kind: 'patch', id: entry.id, changes: { stop: Math.max(Date.parse(entry.start) + 60000, minuteFloor(now)) } });
    },
    remove(command, shown) {
      add({ kind: 'delete', id: entryOf(shown, command.id).id });
    },
    // Undo of a delete: { entry (as it was shown), deletedAt }. A timer that was running runs again,
    // unless another one has been started since.
    restore(command, shown, now) {
      const entry = command.entry;
      const stop = entry.stop || (shown.running ? command.deletedAt || now : null);
      add(create(entry, entry.start, stop));
    },
    // Cuts an entry in two at a moment (or carves an untracked break when resumeAt > at): { id, at, resumeAt? }.
    split(command, shown) {
      const entry = entryOf(shown, command.id);
      const stop = Date.parse(entry.stop);
      const at = command.at;
      const resumeAt = Number.isFinite(command.resumeAt) ? command.resumeAt : at;
      if (!(at > Date.parse(entry.start) && resumeAt >= at && resumeAt < stop)) {
        throw new Error('This entry is too short to split');
      }
      // The second half is made only once the first has been shortened: if Toggl refuses that,
      // adding the half would count its time twice.
      const rest = create(view(entry), resumeAt, stop);
      add({ kind: 'patch', id: entry.id, changes: { stop: at }, leads: rest.tmp });
      add(rest);
    },
    // Ends the running entry at a past moment (idle time is cut off): { id, at, resume }.
    stopAt(command, shown, now) {
      const running = shown.running;
      if (!running || resolveId(command.id) !== running.id) throw new Error('The timer has changed, nothing was discarded');
      if (!(command.at > Date.parse(running.start))) throw new Error('The timer started after you left, nothing was discarded');
      // The copy goes only with the stop: if that is refused because the timer has changed, a new
      // timer would stop whatever replaced it.
      const copy = command.resume ? { ...create(view(running), now, null), onlyIfIdle: true } : null;
      add({ kind: 'stop', id: running.id, at: command.at, exact: true, ...(copy ? { leads: copy.tmp } : {}) });
      if (copy) add(copy);
    },
  };

  // Sending the outbox

  // The whole entry goes back on every update, with only what changed replaced.
  function updateBody(entry, changes) {
    const body = {
      workspace_id: entry.workspace_id,
      description: entry.description || '',
      project_id: entry.project_id || null,
      task_id: entry.task_id || null,
      billable: !!entry.billable,
      tags: entry.tags || [],
      tag_ids: entry.tag_ids || [],
      start: entry.start,
      ...changes,
    };
    // New tag names replace the old tag ids, which would otherwise win.
    if (changes.tags) delete body.tag_ids;
    if (typeof body.start === 'number') body.start = iso(body.start);
    const stop = changes.stop !== undefined ? changes.stop : entry.stop;
    if (stop) {
      body.stop = typeof stop === 'number' ? iso(stop) : stop;
      body.duration = Math.round((Date.parse(body.stop) - Date.parse(body.start)) / 1000);
    }
    return body;
  }

  /** The entry as Toggl has it now. A change goes on top of this, never on top of what we had
      cached: that would undo whatever was changed on another device in the meantime. */
  async function serverEntry(id) {
    try {
      const entry = await api('GET', `/me/time_entries/${id}`);
      if (!entry || entry.server_deleted_at) throw failure('gone', 'Not found');
      return entry;
    } catch (error) {
      if (error.kind !== 'gone') throw error;
      // Look in the lists too before a change is given up on.
      await loadCurrent();
      await loadEntries();
      const entry = (current && current.id === id ? current : null)
        || entries.find((candidate) => candidate.id === id && !candidate.server_deleted_at);
      if (!entry) throw error;
      return entry;
    }
  }

  const put = async (entry, changes) =>
    keep(await api('PUT', `/workspaces/${entry.workspace_id}/time_entries/${entry.id}`, updateBody(entry, changes)));

  async function performStop(mutation, id) {
    const running = await loadCurrent();
    const age = Date.now() - mutation.made;
    const started = running ? Date.parse(running.start) : 0;
    // Stop means “stop my timer”: one started elsewhere before the button was pressed counts too,
    // one started after it does not. A stop that had to wait touches only the entry it was
    // meant for, since what runs now may have been started on purpose in the meantime.
    if (running && (running.id === id || (!mutation.exact && age <= LATE_MS && started <= mutation.at))) {
      if (age > WAITED_MS && started > mutation.at) return undefined; // its start was moved past this stop
      // Sent the moment it was given, a plain stop is timed by Toggl, whose clock may differ.
      if (age <= WAITED_MS && !mutation.exact && !mutation.switching) {
        return keep(await api('PATCH', `/workspaces/${running.workspace_id}/time_entries/${running.id}/stop`));
      }
      return put(running, { stop: Math.max(mutation.at, started + 1000) });
    }
    // The timer it was meant for is not running any more.
    let entry = null;
    try {
      entry = await serverEntry(id);
    } catch (error) {
      if (error.kind !== 'gone') throw error;
    }
    const start = entry ? Date.parse(entry.start) : 0;
    const end = entry && entry.stop ? Date.parse(entry.stop) : 0;
    if (mutation.exact) {
      // An earlier try of this very stop may have done it, with only the answer lost.
      if (mutation.unsure && end && Math.abs(end - Math.max(mutation.at, start + 1000)) < 1000) return keep(entry);
      throw failure('rejected', 'the timer had already changed');
    }
    // Ended elsewhere later than it was stopped here (while this computer was offline): the
    // user did stop it then, and what they tracked next would otherwise overlap it.
    if (end && start < mutation.at && end > mutation.at + 1000) return put(entry, { stop: mutation.at });
    return undefined;
  }

  async function perform(mutation) {
    if (mutation.kind === 'create') {
      let stop = mutation.stop;
      // The answer to an earlier try was lost: look before adding it twice.
      if (mutation.unsure) {
        await loadEntries();
        const there = alreadyThere(entries, mutation);
        if (there) return adopt(mutation, there);
      }
      if (!stop && (mutation.onlyIfIdle || Date.now() - mutation.made > WAITED_MS)) {
        // Only now being sent. A timer started elsewhere after the user asked for this one wins:
        // ours ends where that one begins instead of stopping it.
        const other = await loadCurrent();
        if (other && mutation.onlyIfIdle) {
          send({ type: 'notice', message: `Not continued: ${named(other.description)} is already running.` });
          outbox = outbox.filter((waiting) => waiting === mutation || waiting.id !== mutation.tmp);
          return undefined;
        }
        if (other && Date.parse(other.start) > Math.max(mutation.start, mutation.made)) stop = Date.parse(other.start);
      }
      const { workspace_id: workspace } = mutation.fields;
      const saved = await api('POST', `/workspaces/${workspace}/time_entries`, {
        created_with: 'toggl-desktop',
        ...mutation.fields,
        start: iso(mutation.start),
        stop: stop ? iso(stop) : null,
        duration: stop ? Math.round((stop - mutation.start) / 1000) : -1,
      });
      return adopt(mutation, saved);
    }
    const id = resolveId(mutation.id);
    // A temporary id with no real one: the entry it speaks of never reached Toggl.
    if (id < 0) {
      if (mutation.kind === 'delete') return undefined;
      throw failure('gone', 'Not found');
    }
    if (mutation.kind === 'stop') return performStop(mutation, id);
    const entry = await serverEntry(id);
    if (mutation.kind === 'delete') {
      await api('DELETE', `/workspaces/${entry.workspace_id}/time_entries/${entry.id}`);
      return forget(entry.id);
    }
    return put(entry, mutation.changes);
  }

  function adopt(mutation, saved) {
    realIds.set(mutation.tmp, saved.id);
    // What still waits for this entry is told its real id, so that it finds it after a restart.
    for (const waiting of outbox) if (waiting.id === mutation.tmp) waiting.id = saved.id;
    keep(saved);
  }

  function describe(mutation) {
    const description = mutation.kind === 'create' ? mutation.fields.description : mutation.name;
    const verb = { create: 'add', stop: 'stop', patch: 'save', delete: 'delete' }[mutation.kind];
    return `Could not ${verb} ${named(description)}`;
  }

  const transient = (kind) => kind === 'offline' || kind === 'server' || kind === 'quota' || kind === 'ratelimit';

  function stumbled(error) {
    problem = error.kind;
    const wait = error.retryIn || RETRY_MS[Math.min(failures, RETRY_MS.length - 1)];
    failures += 1;
    retryAt = Date.now() + wait;
    clearTimeout(retryTimer);
    retryTimer = setTimeout(() => { retryTimer = 0; want(false); kick(); }, wait);
  }

  function recovered() {
    problem = null;
    failures = 0;
    retryAt = 0;
    clearTimeout(retryTimer);
    retryTimer = 0;
  }

  async function lostAuth() {
    signedOut = true;
    recovered();
    persist();
    emit();
  }

  /** A 403 is a refusal of one thing, or the end of the session: asking who we are tells which. */
  async function sessionEnded() {
    try {
      await api('GET', '/me');
      return null;
    } catch (error) {
      return error;
    }
  }

  /** Sends what is waiting, oldest first. Stops at the first thing that has to be tried again. */
  async function flush() {
    const late = outbox.some((mutation) => Date.now() - mutation.made > LATE_MS);
    let sent = 0;
    while (outbox.length && !signedOut) {
      const mutation = outbox[0];
      mutation.sending = true;
      mutation.tried = true;
      persist();
      try {
        await perform(mutation);
        outbox.shift();
        sent += 1;
        recovered();
        lastSync = Date.now();
        persist();
        emit();
      } catch (error) {
        mutation.sending = false;
        let kind = error.kind;
        if (kind === 'forbidden') {
          const ended = await sessionEnded();
          kind = ended ? ended.kind : 'rejected';
        }
        if (kind === 'auth') return lostAuth();
        if (transient(kind)) {
          // The request may have reached Toggl even though no answer came back.
          if (kind === 'offline' || kind === 'server') mutation.unsure = true;
          else mutation.tried = false;
          stumbled(kind === error.kind ? error : failure(kind, error.message));
          persist();
          emit();
          return undefined;
        }
        // It will not work however often it is tried: say so and let it go, with what depends on it.
        const gone = kind === 'gone';
        if (!(gone && mutation.kind === 'delete')) {
          const reason = gone ? 'it no longer exists in Toggl' : error.message || 'Toggl refused';
          send({ type: 'error', lost: true, message: `${describe(mutation)}: ${reason}` });
        }
        outbox = outbox.filter((other) => other !== mutation
          && !(mutation.kind === 'create' && other.id === mutation.tmp)
          && !(mutation.leads !== undefined && other.tmp === mutation.leads));
        persist();
        // The picture may be out of date, which is often why it failed.
        want(true);
        emit();
      }
    }
    if (late && sent && !outbox.length) {
      send({ type: 'notice', message: `Back in sync: ${sent} ${sent === 1 ? 'change' : 'changes'} sent to Toggl` });
    }
    return undefined;
  }

  const signature = (entry) => (entry ? JSON.stringify([entry.id, entry.start, entry.description, entry.project_id]) : '');

  /** Reads Toggl's state. `full` reads everything again, as when a window is opened. */
  async function pull({ full }) {
    try {
      const wasSignedOut = signedOut;
      const wasInTrouble = !!problem;
      const age = Date.now();
      const slowStale = !slowDataAt || age - slowDataAt > SLOW_DATA_MAX_AGE_MS;
      if (slowStale || signedOut) await loadSlowData();
      const before = signature(current);
      await loadCurrent();
      // Something changed on another device: the finished entries may have too.
      if (full || slowStale || signedOut || signature(current) !== before || age - entriesAt > ENTRIES_MAX_AGE_MS) await loadEntries();
      // A running entry on a project we have not seen means the project list is out of date.
      if (current && current.project_id && !projectsById.has(current.project_id)) await loadSlowData();
      signedOut = false;
      loaded = true;
      fresh = true;
      recovered();
      lastSync = Date.now();
      if (!full && emittedOnce && !wasSignedOut && !wasInTrouble && !problem && !outbox.length && stateFingerprint() === lastStateSig) {
        send({ type: 'sync', sync: syncStatus() });
        return undefined;
      }
      persist();
      emit();
    } catch (error) {
      if (error.kind === 'auth') return lostAuth();
      if (error.kind === 'forbidden') {
        const ended = await sessionEnded();
        if (ended && ended.kind === 'auth') return lostAuth();
      }
      if (transient(error.kind)) stumbled(error);
      else send({ type: 'error', message: String(error.message || error) });
      emit();
    }
    return undefined;
  }

  /** Whether a waiting change can be sent now. */
  const sendable = () => outbox.length > 0 && !problem && !signedOut && fresh;

  async function work() {
    for (;;) {
      if (sendable()) await flush();
      else if (pullWanted) {
        const wanted = pullWanted;
        pullWanted = null;
        await pull(wanted);
        for (const { command, issued } of deferred.splice(0)) apply(command, issued);
      } else return;
    }
  }

  /** Does whatever is to be done, one thing at a time. */
  function kick() {
    if (working) return;
    working = work().catch((error) => send({ type: 'error', message: String((error && error.message) || error) }))
      .finally(() => {
        working = null;
        if (pullWanted || sendable()) kick();
      });
  }

  function apply(command, issued) {
    giving = issued;
    try {
      if (!me) throw new Error('Not connected to Toggl yet. Try again in a moment.');
      if (signedOut) throw new Error('Log in to Toggl Track');
      commands[command.op](command, projected(), issued);
      persist();
      emit();
    } catch (error) {
      send({ type: 'error', message: String(error.message || error) });
    }
    kick();
  }

  /** A command from the shell. `issued` is when the user gave it (set when it had to wait). */
  function cmd(command) {
    if (!command) return;
    const issued = Number.isFinite(command.issued) ? command.issued : Date.now();
    if (command.op === 'refresh' || command.op === 'retry') {
      want(!!command.full || command.op === 'retry');
      kick();
      return;
    }
    if (!commands[command.op]) return;
    // The hotkey may be pressed hours after the last look at Toggl: look again before deciding
    // between stopping and starting. Everything else is applied at once.
    if (command.op === 'toggle' && !outbox.length && !problem && Date.now() - lastSync > 5000) {
      deferred.push({ command, issued });
      want(false);
      kick();
      return;
    }
    apply(command, issued);
  }

  const want = (full) => { pullWanted = { full: full || !!(pullWanted && pullWanted.full) }; };

  window.addEventListener('online', () => cmd({ op: 'refresh', full: true }));
  window.__togglDesktop = { cmd };
  restore();
  cmd({ op: 'refresh', full: true });
  // Offline from the start: show what was known when the app last ran.
  if (loaded) emit();
})();
