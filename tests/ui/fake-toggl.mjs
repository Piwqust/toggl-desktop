// An in-memory stand-in for the parts of the Toggl API v9 the bridge uses, with switches for the
// ways the real one fails: no network, quota (402), rate limit (429), server errors, a captive
// portal, and a request that went through but whose answer was lost.

const iso = (ms) => new Date(ms).toISOString().replace('.000Z', 'Z');

export const PROJECTS = [
  { id: 11, workspace_id: 100, name: 'Jupiter', color: '#0b83d9', client_name: 'Acme', billable: true, active: true },
  { id: 12, workspace_id: 100, name: 'Design Support', color: '#d94182', client_name: 'Acme', billable: false, active: true },
  { id: 13, workspace_id: 100, name: 'Internal', color: '#2da608', client_name: '', billable: false, active: true },
];

export class FakeToggl {
  constructor({ now = () => Date.now() } = {}) {
    this.now = now;
    this.me = { id: 1, default_workspace_id: 100, beginning_of_week: 1 };
    this.projects = PROJECTS.map((project) => ({ ...project }));
    this.preferences = { timeofday_format: 'H:mm' };
    this.goals = [];
    this.entries = [];
    this.nextId = 1000;
    this.requests = [];
    /** 'ok' | 'offline' | 'captive' | 'quota' | 'ratelimit' | 'server' | 'loggedout' */
    this.mode = 'ok';
    /** One-off faults: { match(method, path), kind, times } */
    this.faults = [];
    this.delay = 0;
  }

  /** Adds an entry directly, as if made on the website or a phone. `start`/`stop` in ms. */
  seed({ description = '', project_id = null, start, stop = null, billable = false, task_id = null, tags = [] }) {
    const entry = {
      id: this.nextId++, workspace_id: 100, user_id: 1, description, project_id, task_id, tags, tag_ids: [], billable,
      start: iso(start), stop: stop ? iso(stop) : null,
      duration: stop ? Math.round((stop - start) / 1000) : -1,
    };
    if (!stop) this.stopRunning(start);
    this.entries.push(entry);
    return entry;
  }

  running() { return this.entries.find((entry) => !entry.stop && !entry.server_deleted_at) || null; }
  live() { return this.entries.filter((entry) => !entry.server_deleted_at); }
  find(id) { return this.live().find((entry) => entry.id === id) || null; }

  stopRunning(at = this.now()) {
    const current = this.running();
    if (!current) return;
    const end = Math.max(Date.parse(current.start), at);
    current.stop = iso(end);
    current.duration = Math.round((end - Date.parse(current.start)) / 1000);
  }

  fail(kind, match = () => true, times = 1) { this.faults.push({ kind, match, times }); }
  count(method, pattern) { return this.requests.filter((r) => r.method === method && pattern.test(r.path)).length; }

  withMeta(entry) {
    const project = this.projects.find((item) => item.id === entry.project_id);
    return { ...entry, project_name: project ? project.name : '', project_color: project ? project.color : '' };
  }

  /** The API itself: returns [status, body]. */
  respond(method, url, body) {
    const path = url.pathname.replace('/api/v9', '');
    if (method === 'GET' && path === '/me') return [200, this.me];
    if (method === 'GET' && path === '/me/projects') return [200, this.projects];
    if (method === 'GET' && path === '/me/preferences') return [200, this.preferences];
    if (method === 'GET' && /^\/workspaces\/\d+\/goals$/.test(path)) return [200, this.goals];
    if (method === 'GET' && path === '/me/time_entries/current') {
      const current = this.running();
      return [200, current ? { ...current } : null];
    }
    const one = path.match(/^\/me\/time_entries\/(\d+)$/);
    if (method === 'GET' && one) {
      const entry = this.find(+one[1]);
      return entry ? [200, { ...entry }] : [404, 'Resource can not be found'];
    }
    if (method === 'GET' && path === '/me/time_entries') {
      const from = Date.parse(url.searchParams.get('start_date'));
      const to = Date.parse(url.searchParams.get('end_date'));
      const list = this.live()
        .filter((entry) => Date.parse(entry.start) >= from && Date.parse(entry.start) < to)
        .sort((a, b) => Date.parse(b.start) - Date.parse(a.start));
      return [200, list.map((entry) => this.withMeta(entry))];
    }
    let match = path.match(/^\/workspaces\/(\d+)\/time_entries$/);
    if (method === 'POST' && match) {
      const start = Date.parse(body.start);
      if (!Number.isFinite(start)) return [400, 'start is required'];
      const isRunning = body.duration < 0 || !body.stop;
      if (isRunning) this.stopRunning(this.now());
      const entry = {
        id: this.nextId++, workspace_id: +match[1], user_id: 1, description: body.description || '',
        project_id: body.project_id ?? null, task_id: body.task_id ?? null, tags: body.tags || [], tag_ids: [],
        billable: !!body.billable, created_with: body.created_with,
        start: iso(start), stop: isRunning ? null : iso(Date.parse(body.stop)),
        duration: isRunning ? -1 : body.duration,
      };
      this.entries.push(entry);
      return [200, { ...entry }];
    }
    match = path.match(/^\/workspaces\/\d+\/time_entries\/(\d+)\/stop$/);
    if (method === 'PATCH' && match) {
      const entry = this.find(+match[1]);
      if (!entry) return [404, 'Time entry not found'];
      if (entry.stop) return [409, 'Time entry already stopped'];
      this.stopRunning(this.now());
      return [200, { ...entry }];
    }
    match = path.match(/^\/workspaces\/\d+\/time_entries\/(\d+)$/);
    if (match) {
      const entry = this.find(+match[1]);
      if (!entry) return [404, 'Time entry not found'];
      if (method === 'DELETE') {
        entry.server_deleted_at = iso(this.now());
        return [200, null];
      }
      if (method === 'PUT') {
        const next = { ...entry };
        for (const key of ['description', 'project_id', 'task_id', 'billable', 'tags', 'tag_ids', 'workspace_id']) {
          if (body[key] !== undefined) next[key] = body[key];
        }
        if (body.start !== undefined) next.start = iso(Date.parse(body.start));
        if (body.stop !== undefined) next.stop = body.stop ? iso(Date.parse(body.stop)) : null;
        if (next.stop) {
          if (Date.parse(next.stop) < Date.parse(next.start)) return [400, 'stop must be after start'];
          next.duration = Math.round((Date.parse(next.stop) - Date.parse(next.start)) / 1000);
        } else next.duration = -1;
        Object.assign(entry, next);
        return [200, { ...entry }];
      }
    }
    return [404, `no such endpoint: ${method} ${path}`];
  }

  /** The Playwright route handler. */
  handle = async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();
    const path = url.pathname.replace('/api/v9', '');
    const body = request.postData() ? JSON.parse(request.postData()) : null;
    this.requests.push({ method, path, body, at: this.now() });
    if (this.delay) await new Promise((resolve) => setTimeout(resolve, this.delay));

    let kind = this.mode;
    const fault = this.faults.find((item) => item.times > 0 && item.match(method, path));
    if (fault) { fault.times -= 1; kind = fault.kind; }

    if (kind === 'offline') return route.abort('internetdisconnected');
    if (kind === 'captive') return route.fulfill({ status: 200, contentType: 'text/html', body: '<html>Sign in to the Wi-Fi</html>' });
    if (kind === 'quota') return route.fulfill({ status: 402, headers: { 'X-Toggl-Quota-Remaining': '0', 'X-Toggl-Quota-Resets-In': '120' }, body: 'You have hit your hourly limit for API calls.' });
    if (kind === 'ratelimit') return route.fulfill({ status: 429, body: 'Too Many Requests' });
    if (kind === 'server') return route.fulfill({ status: 502, body: 'Bad gateway' });
    if (kind === 'loggedout') return route.fulfill({ status: 403, body: '' });
    if (kind === 'forbidden') return route.fulfill({ status: 403, body: 'You are not allowed to edit this time entry' });
    if (kind === 'rejected') return route.fulfill({ status: 400, body: 'Workspace is locked for this period' });

    const [status, answer] = this.respond(method, url, body);
    // The change was made, but the answer never arrived.
    if (kind === 'lost') return route.abort('connectionreset');
    return route.fulfill({
      status,
      contentType: 'application/json',
      body: status === 200 ? JSON.stringify(answer) : String(answer),
    });
  };
}

/** A believable working week ending at `now`: used by tests and screenshots. */
export function seedWeek(fake, now) {
  const day = new Date(now);
  day.setHours(0, 0, 0, 0);
  const at = (offset, hours, minutes = 0) => new Date(day.getFullYear(), day.getMonth(), day.getDate() + offset, hours, minutes).getTime();
  const add = (offset, from, to, description, project_id, billable = project_id === 11) =>
    fake.seed({ description, project_id, billable, start: at(offset, ...from), stop: at(offset, ...to) });
  add(0, [9, 5], [10, 40], '469 - Design Support', 12);
  add(0, [10, 40], [11, 15], 'Daily standup', 13);
  add(0, [11, 45], [13, 0], 'Landing page hero', 11);
  add(0, [14, 0], [14, 50], '469 - Design Support', 12);
  add(-1, [9, 0], [12, 30], 'Landing page hero', 11);
  add(-1, [13, 15], [17, 45], 'Motion tests for the promo', 11);
  add(-2, [9, 30], [13, 0], 'Brand guidelines', 12);
  add(-2, [14, 0], [18, 10], 'Landing page hero', 11);
  add(-3, [10, 0], [16, 20], 'Motion tests for the promo', 11);
  add(-6, [9, 0], [15, 0], 'Brand guidelines', 12);
  add(-7, [9, 15], [17, 5], 'Quarterly planning', 13);
}
