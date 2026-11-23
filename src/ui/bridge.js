// Runs in a nearly empty page on the Toggl origin that the shell keeps in a hidden window.
// Being on that origin, it talks to the Toggl API with the same login as the web app, without
// the web app itself having to be loaded. It reports the timer state to the shell, and the shell
// sends commands back through cmd().
(() => {
  if (window.top !== window || window.__togglDesktop) return;
  // Anything else here is an error page (no connection): the shell reloads it when it stays silent.
  if (location.hostname !== 'track.toggl.com') return;

  const send = (message) => {
    try { window.ipc.postMessage(JSON.stringify(message)); } catch (_) { /* shell not attached */ }
  };

  const SLOW_DATA_MAX_AGE_MS = 5 * 60 * 1000;
  const RECENT_LIMIT = 30;
  const HISTORY_DAYS = 14;

  let me = null;
  let projectsById = new Map();
  let dailyGoalSeconds = null; // the user's daily goal in Toggl, when there is one
  let timeFormat = null;       // the user's time-of-day format in Toggl: 'h:mm A' or 'H:mm'
  let entries = [];
  let current = null; // the running entry exactly as the API returned it
  let slowDataAt = 0;
  let queue = Promise.resolve();

  async function api(method, path, body) {
    const response = await fetch('/api/v9' + path, {
      method,
      credentials: 'include',
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    if (response.status === 401 || response.status === 403) {
      throw Object.assign(new Error('Log in to Toggl Track'), { auth: true });
    }
    const text = await response.text();
    if (!response.ok) throw new Error(`Toggl answered ${response.status}: ${text.slice(0, 160)}`);
    return text ? JSON.parse(text) : null;
  }

  async function loadSlowData() {
    const [user, projects] = await Promise.all([api('GET', '/me'), api('GET', '/me/projects')]);
    me = user;
    projectsById = new Map((projects || []).map((project) => [project.id, project]));
    slowDataAt = Date.now();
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
  }

  async function loadEntries() {
    // Two weeks back, so that last week is complete whatever day it is today.
    const now = new Date();
    const from = new Date(now.getFullYear(), now.getMonth(), now.getDate() - HISTORY_DAYS).toISOString();
    const until = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 2).toISOString();
    entries = (await api('GET', `/me/time_entries?meta=true&start_date=${encodeURIComponent(from)}&end_date=${encodeURIComponent(until)}`)) || [];
  }

  async function loadCurrent() {
    current = await api('GET', '/me/time_entries/current');
  }

  // What the shell and its panels need to show an entry or to start a copy of it.
  // `start` and `stop` are milliseconds; a running entry has no stop.
  function view(entry) {
    const project = projectsById.get(entry.project_id);
    return {
      id: entry.id,
      workspace_id: entry.workspace_id,
      description: entry.description || '',
      project_id: entry.project_id || null,
      project_name: project ? project.name : entry.project_name || '',
      project_color: project ? project.color : entry.project_color || '',
      task_id: entry.task_id || null,
      tags: entry.tags || [],
      billable: !!entry.billable,
      start: Date.parse(entry.start),
      stop: entry.stop ? Date.parse(entry.stop) : null,
    };
  }

  function snapshot(withProjects) {
    const dayStart = new Date().setHours(0, 0, 0, 0);
    const seen = new Set();
    const recent = [];
    const todayEntries = [];
    const pastEntries = []; // finished entries of the earlier days the list covers, for logging after the fact
    let today = 0;
    const newestFirst = [...entries].sort((a, b) => Date.parse(b.start) - Date.parse(a.start));
    for (const entry of newestFirst) {
      if (entry.server_deleted_at) continue;
      // Finished entries only: the running one is reported separately as `current`.
      if (entry.duration > 0 && entry.stop) {
        if (Date.parse(entry.start) >= dayStart) {
          today += entry.duration;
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
    const latestWithProject = (current && current.project_id ? current : null) ||
      newestFirst.find((entry) => !entry.server_deleted_at && entry.project_id);
    const state = {
      type: 'state',
      auth: true,
      current: current ? view(current) : null,
      today,
      todayEntries,
      pastEntries,
      goal: dailyGoalSeconds,
      timeFormat,
      weekStart: me && Number.isInteger(me.beginning_of_week) ? me.beginning_of_week : 1, // 0 = Sunday
      defaultProject: latestWithProject ? projectView(projectsById.get(latestWithProject.project_id)) : null,
      recent,
    };
    if (withProjects) {
      state.projects = [...projectsById.values()]
        .filter((project) => project.active && !project.server_deleted_at)
        .map(projectView);
    }
    return state;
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

  async function refresh(reloadEntries) {
    const slowDataStale = !slowDataAt || Date.now() - slowDataAt > SLOW_DATA_MAX_AGE_MS;
    if (slowDataStale) await loadSlowData();
    if (slowDataStale || reloadEntries) await loadEntries();
    await loadCurrent();
    // A running entry on a project we have not seen means the project list is out of date.
    if (current && current.project_id && !projectsById.has(current.project_id)) await loadSlowData();
    send(snapshot(slowDataStale));
  }

  // Creates an entry: running from now, or a finished block when `block` gives start and seconds.
  // A new entry on a billable project is billable, as in the web app; a copy keeps its own flag.
  async function create(entry, block) {
    if (!me) await loadSlowData();
    const project = projectsById.get(entry.project_id);
    const workspaceId = (project && project.workspace_id) || entry.workspace_id || me.default_workspace_id;
    const body = {
      created_with: 'toggl-desktop',
      description: entry.description || '',
      project_id: entry.project_id || null,
      task_id: entry.task_id || null,
      tags: entry.tags || [],
      billable: typeof entry.billable === 'boolean' ? entry.billable : !!(project && project.billable),
      workspace_id: workspaceId,
    };
    if (block) {
      if (!(block.seconds > 0) || !Number.isFinite(block.start)) throw new Error('This time entry has no duration');
      // Added blocks sit on whole minutes, like the ones typed into the web app.
      const start = Math.floor(block.start / 60000) * 60000;
      body.start = new Date(start).toISOString();
      body.duration = Math.round(block.seconds);
      body.stop = new Date(start + body.duration * 1000).toISOString();
    } else {
      body.start = new Date().toISOString();
      body.duration = -1;
      body.stop = null;
    }
    await api('POST', `/workspaces/${workspaceId}/time_entries`, body);
  }

  async function stop() {
    await loadCurrent();
    if (current) await api('PATCH', `/workspaces/${current.workspace_id}/time_entries/${current.id}/stop`);
  }

  // The entry as the API gave it, by id. Entries older than the loaded list cannot be edited here.
  async function rawEntry(id) {
    await loadCurrent();
    const entry = (current && current.id === id ? current : null) || entries.find((candidate) => candidate.id === id);
    if (!entry) throw new Error('This time entry is no longer in the list');
    return entry;
  }

  // The whole entry goes back on every update, with only the times or the description changed.
  function updateBody(entry, changes) {
    return {
      workspace_id: entry.workspace_id,
      description: entry.description || '',
      project_id: entry.project_id,
      task_id: entry.task_id,
      billable: entry.billable,
      tags: entry.tags || [],
      tag_ids: entry.tag_ids || [],
      start: entry.start,
      ...changes,
    };
  }

  const operations = {
    refresh: () => refresh(false),
    start: async (command) => { await create(command.entry || {}, null); await refresh(true); },
    // Adds a finished block of time: { entry, start (ms), seconds }.
    add: async (command) => {
      await create(command.entry || {}, { start: command.start, seconds: command.seconds });
      await refresh(true);
    },
    stop: async () => { await stop(); await refresh(true); },
    // Stops the running timer, or continues the most recent entry when nothing runs.
    toggle: async () => {
      await loadCurrent();
      if (current) {
        await stop();
      } else {
        if (!entries.length) await loadEntries();
        const last = snapshot(false).recent[0];
        if (!last) throw new Error('No previous time entry to continue');
        await create(last, null);
      }
      await refresh(true);
    },
    // Changes an entry's description and times: { id, description, start (ms), stop (ms) }.
    // A running entry keeps running; only its description and start can change.
    update: async (command) => {
      const entry = await rawEntry(command.id);
      const start = Number.isFinite(command.start) ? command.start : Date.parse(entry.start);
      const changes = { start: new Date(start).toISOString() };
      if (typeof command.description === 'string') changes.description = command.description;
      // `project_id` given (a number, or null for none) moves the entry; left out, it stays.
      if (command.project_id !== undefined) {
        const project = projectsById.get(command.project_id);
        changes.project_id = project ? project.id : null;
      }
      if (typeof command.billable === 'boolean') changes.billable = command.billable;
      if (entry.stop) {
        const end = Number.isFinite(command.stop) ? command.stop : Date.parse(entry.stop);
        if (!(end > start)) throw new Error('The end must be later than the start');
        changes.stop = new Date(end).toISOString();
        changes.duration = Math.round((end - start) / 1000);
      } else if (!(start < Date.now())) {
        throw new Error('A running timer cannot start in the future');
      }
      await api('PUT', `/workspaces/${entry.workspace_id}/time_entries/${entry.id}`, updateBody(entry, changes));
      await refresh(true);
    },
    remove: async (command) => {
      const entry = await rawEntry(command.id);
      await api('DELETE', `/workspaces/${entry.workspace_id}/time_entries/${entry.id}`);
      await refresh(true);
    },
    // Ends the running entry at a past moment (idle time is cut off); `resume` starts a copy now.
    stopAt: async (command) => {
      await loadCurrent();
      if (!current || current.id !== command.id) throw new Error('The timer has changed, nothing was discarded');
      const startedAt = Date.parse(current.start);
      if (!(command.at > startedAt)) throw new Error('The timer started after you left, nothing was discarded');
      const template = view(current);
      await api('PUT', `/workspaces/${current.workspace_id}/time_entries/${current.id}`, updateBody(current, {
        stop: new Date(command.at).toISOString(),
        duration: Math.round((command.at - startedAt) / 1000),
      }));
      if (command.resume) await create(template, null);
      await refresh(true);
    },
  };

  function cmd(command) {
    const operation = command && operations[command.op];
    if (!operation) return;
    // One at a time: a refresh must not interleave with a start or a stop.
    queue = queue.then(() => operation(command)).catch((error) => {
      if (error && error.auth) send({ type: 'state', auth: false });
      else send({ type: 'error', message: String((error && error.message) || error) });
    });
  }

  window.__togglDesktop = { cmd };
  cmd({ op: 'refresh' });
})();
