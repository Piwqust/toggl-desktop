// Shared by the app's panels: Toggl's icons, its project colours and its live theme.
const Toggl = (() => {
  // Theme keys sent by the bridge -> CSS variables of toggl.css.
  const THEME_VARIABLES = {
    background: '--bg', hover: '--bg-hover', text: '--fg', muted: '--muted', faint: '--faint',
    stroke: '--stroke', stroke2: '--stroke-2', accent: '--accent', accentHover: '--accent-hover',
    stop: '--stop', stopHover: '--stop-hover', onAccent: '--on-accent', error: '--error',
    success: '--success', navBackground: '--nav-bg', navText: '--nav-fg',
    navSelectedBackground: '--nav-on-bg', navSelectedText: '--nav-on-fg',
  };
  // The timer button artwork of the web app.
  const ICON_PLAY = '<svg viewBox="0 0 36 36"><rect class="disc" width="36" height="36" rx="18"/><path class="mark" d="M13 11.994c0-1.101.773-1.553 1.745-.997l10.51 6.005c.964.55.972 1.439 0 1.994l-10.51 6.007c-.964.55-1.745.102-1.745-.997V11.994z"/></svg>';
  const ICON_STOP = '<svg viewBox="0 0 36 36"><rect class="disc" width="36" height="36" rx="18"/><rect class="mark" width="14" height="14" x="11" y="11" rx="1.5"/></svg>';
  // Two bars, for the round pause button beside the timer button.
  const ICON_PAUSE = '<svg viewBox="0 0 12 14"><rect x="1" y="1" width="3.6" height="12" rx="1"/><rect x="7.4" y="1" width="3.6" height="12" rx="1"/></svg>';

  let dark = true;
  let background = [27, 27, 27];

  function parseHex(hex) {
    const match = /^#?([0-9a-f]{6})$/i.exec((hex || '').trim());
    if (!match) return null;
    const value = parseInt(match[1], 16);
    return [value >> 16, (value >> 8) & 255, value & 255];
  }

  function applyTheme(theme) {
    if (!theme) return;
    const root = document.documentElement;
    for (const [key, variable] of Object.entries(THEME_VARIABLES)) {
      if (theme[key]) root.style.setProperty(variable, theme[key]);
    }
    const rgb = parseHex(theme.background);
    if (rgb) {
      background = rgb;
      dark = (rgb[0] * 299 + rgb[1] * 587 + rgb[2] * 114) / 1000 < 128;
      root.style.colorScheme = dark ? 'dark' : 'light';
    }
  }

  // On the dark theme Toggl shows each project colour in a lighter variant. These are the pairs
  // the web app uses for its palette; #d92b2b follows the rule of the other 0xd9-topped colours.
  const DARK_PROJECT_COLORS = {
    '#06a893': '#57efdb', '#0b83d9': '#31a9ff', '#2da608': '#7dee5b', '#34c8fe': '#35c9ff',
    '#465bb3': '#8b9ff2', '#525266': '#c8c8d9', '#566614': '#cbd993', '#80a716': '#caee67',
    '#990099': '#ea5dea', '#9e5bd9': '#c481ff', '#bf7000': '#f6aa3e', '#c7af14': '#f9e24a',
    '#c9806b': '#fab29e', '#d94182': '#ff67a8', '#e36a00': '#ff861c', '#fedc01': '#ffdd02',
    '#d92b2b': '#ff5151',
  };

  function projectColor(hex) {
    const rgb = parseHex(hex);
    if (!rgb) return 'var(--faint)';
    if (!dark) return hex;
    const known = DARK_PROJECT_COLORS[hex.trim().toLowerCase()];
    if (known) return known;
    // A custom colour: same hue and saturation, raised to the lightness the palette pairs sit at.
    const [r, g, b] = rgb.map((channel) => channel / 255);
    const max = Math.max(r, g, b), min = Math.min(r, g, b), delta = max - min;
    let hue = 0;
    if (delta) {
      if (max === r) hue = ((g - b) / delta) % 6;
      else if (max === g) hue = (b - r) / delta + 2;
      else hue = (r - g) / delta + 4;
    }
    const lightness = (max + min) / 2;
    const saturation = delta ? delta / (1 - Math.abs(2 * lightness - 1)) : 0;
    const lighter = Math.min(0.9, Math.max(lightness + 0.15, 0.62));
    return `hsl(${Math.round(hue * 60 + 360) % 360} ${(saturation * 100).toFixed(1)}% ${(lighter * 100).toFixed(1)}%)`;
  }
  // A project's colour mixed into the background: 20% for the box in the timer bar,
  // 8% for a block in the calendar.
  function projectTint(hex, share = 0.2) {
    const rgb = parseHex(hex);
    if (!rgb) return share < 0.2 ? 'var(--bg)' : 'var(--bg-hover)';
    return `rgb(${rgb.map((channel, i) => Math.round(channel * share + background[i] * (1 - share))).join(' ')})`;
  }

  // Tints a panel with the project being worked on: --work-tint (a wash of the project's colour,
  // strong at the start and fading out) and --work-line (the project's colour itself). `entry` null
  // or without a project takes the tint away; CSS fades it in and out.
  function tintWith(element, entry) {
    const color = entry && entry.project_color && parseHex(entry.project_color) ? entry.project_color : null;
    element.classList.toggle('tinted', !!color);
    if (!color) return;
    element.style.setProperty('--work-tint', `linear-gradient(90deg, ${projectTint(color, 0.2)}, ${projectTint(color, 0.07)} 55%, ${projectTint(color, 0)})`);
    element.style.setProperty('--work-line', projectColor(color));
  }

  // Builds the "dot + name" element for anything with a project name and colour.
  function projectElement(name, color, chip) {
    const element = document.createElement('span');
    element.className = chip ? 'project chip' : 'project';
    const dot = document.createElement('span');
    dot.className = 'dot';
    dot.style.background = projectColor(color);
    const label = document.createElement('span');
    label.className = 'name';
    label.textContent = name;
    element.style.color = projectColor(color);
    if (chip) element.style.background = projectTint(color);
    element.append(dot, label);
    return element;
  }

  const pad = (n) => String(n).padStart(2, '0');
  // 0:15:34, as the web app shows durations.
  const clock = (seconds) => {
    const s = Math.max(0, Math.floor(seconds));
    return `${Math.floor(s / 3600)}:${pad(Math.floor(s / 60) % 60)}:${pad(s % 60)}`;
  };

  // 4:12, hours and minutes of a total.
  const hoursMinutes = (seconds) => {
    const minutes = Math.max(0, Math.floor(seconds / 60));
    return `${Math.floor(minutes / 60)}:${pad(minutes % 60)}`;
  };
  // The user's time-of-day format in Toggl: 'h:mm A' (9:58 AM) or 'H:mm' (9:58).
  let timeFormat = 'H:mm';
  const setTimeFormat = (format) => { if (format) timeFormat = format; };
  const twelveHour = () => /A$/i.test(timeFormat);
  // 9:58 AM or 09:58: the time of day of a moment, the way the user has Toggl show it.
  const timeOfDay = (ms) => {
    const date = new Date(ms);
    if (!twelveHour()) return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
    return `${date.getHours() % 12 || 12}:${pad(date.getMinutes())} ${date.getHours() < 12 ? 'AM' : 'PM'}`;
  };
  // The label of a full hour on a time axis: 9:00 AM or 9:00.
  const hourLabel = (hour) => (twelveHour() ? `${hour % 12 || 12}:00 ${hour % 24 < 12 ? 'AM' : 'PM'}` : `${hour}:00`);
  // '9:58', '0958', '9.58', '9:58 pm' or '2pm' as minutes of the day, or null.
  function parseTime(text) {
    const match = text.trim().toLowerCase().match(/^(\d{1,2})(?:[:.]?(\d{2}))?\s*(am|pm|a|p)?$/);
    if (!match) return null;
    let hours = +match[1];
    const minutes = +(match[2] || 0);
    if (match[3]) {
      if (hours < 1 || hours > 12) return null;
      hours = (hours % 12) + (match[3][0] === 'p' ? 12 : 0);
    }
    return hours > 24 || minutes > 59 || hours * 60 + minutes > 24 * 60 ? null : hours * 60 + minutes;
  }
  /** The daily target used until Toggl reports the user's own goal: 7.5 hours. */
  const DEFAULT_GOAL_SECONDS = 27000;

  // Wall-clock time on a day. Counting minutes from midnight in milliseconds is an hour off on the
  // two days a year the clocks change, so both directions go through the calendar.
  function atMinutes(dayStart, minutes) {
    const day = new Date(dayStart);
    return new Date(day.getFullYear(), day.getMonth(), day.getDate(), 0, Math.round(minutes)).getTime();
  }
  /** Minutes on the clock from the midnight that starts `dayStart` to `ms` (more than 1440 the next day). */
  const minutesInto = (dayStart, ms) =>
    (ms - dayStart) / 60000 + new Date(dayStart).getTimezoneOffset() - new Date(ms).getTimezoneOffset();

  /** The longest an end earlier than its start is read as running over midnight. */
  const OVERNIGHT_LIMIT = 16 * 60;

  // Reads what was typed as a task plus, optionally, a time:
  // "469" -> just the task; "469 40m", "469 1:30", "469 1.5h" -> an amount to add;
  // "469 14:00-15:30" -> a range to add; "469 14:00-" -> a timer that has been running since 14:00;
  // "469 -15m" -> one that started 15 minutes ago.
  // Returns { description, seconds, range: { from, to } | null, since: minutes of the day | null,
  // ago: seconds }.
  const CLOCK = String.raw`\d{1,2}[:.]\d{2}(?:\s*(?:am|pm))?`;
  function parseEntry(text) {
    const value = text.trim();
    const result = (match, more) => ({ description: value.slice(0, match.index).trim(), seconds: 0, range: null, since: null, ago: 0, ...more });
    const range = value.match(new RegExp(String.raw`(?:^|\s)(${CLOCK})\s*[-–—]\s*(${CLOCK})$`, 'i'));
    if (range) {
      const from = parseTime(range[1]), to = parseTime(range[2]);
      if (from !== null && to !== null && to !== from) {
        // An end earlier than the start means the next day, up to a long night's work.
        const end = to > from ? to : to + 24 * 60;
        if (to > from || end - from <= OVERNIGHT_LIMIT) return result(range, { seconds: (end - from) * 60, range: { from, to: end } });
      }
    }
    const since = value.match(new RegExp(String.raw`(?:^|\s)(${CLOCK})\s*[-–—]$`, 'i'));
    if (since && parseTime(since[1]) !== null) return result(since, { since: parseTime(since[1]) });
    const ago = value.match(/(?:^|\s)[-–—](\d{1,3})\s*(m|min|м|мин|h|ч)$/i);
    if (ago) {
      const seconds = +ago[1] * (/^(h|ч)$/i.test(ago[2]) ? 3600 : 60);
      if (seconds >= 60 && seconds <= 24 * 3600) return result(ago, { ago: seconds });
    }
    const amounts = [
      [/(?:^|\s)(\d{1,2}):(\d{2})$/, (m) => +m[1] * 3600 + +m[2] * 60],
      [/(?:^|\s)(\d+(?:[.,]\d+)?)\s*(?:h|ч)\s*(?:(\d{1,2})\s*(?:m|min|м|мин)?)?$/i,
        (m) => parseFloat(m[1].replace(',', '.')) * 3600 + (m[2] ? +m[2] * 60 : 0)],
      [/(?:^|\s)(\d{1,3})\s*(?:m|min|м|мин)$/i, (m) => +m[1] * 60],
    ];
    for (const [pattern, toSeconds] of amounts) {
      const match = value.match(pattern);
      if (!match) continue;
      const seconds = Math.round(toSeconds(match));
      if (seconds >= 60 && seconds <= 24 * 3600) return result(match, { seconds });
    }
    return { description: value, seconds: 0, range: null, since: null, ago: 0 };
  }

  /** When a timer typed with "14:00-" or "-15m" started; null for a plain start, NaN for a time
      that is still to come (a timer cannot start later than now). */
  function startedAt(parsed, now) {
    if (parsed.ago) return now - parsed.ago * 1000;
    if (parsed.since === null) return null;
    const today = new Date(now).setHours(0, 0, 0, 0);
    const at = atMinutes(today, parsed.since);
    if (at <= now + 60000) return Math.min(at, now);
    // A time still to come today was meant for last night ("23:30-" typed at 00:10), but only for
    // a night's length: "16:00-" typed at 15:20 is not a timer that has run for a day.
    const night = atMinutes(today, parsed.since - 24 * 60);
    return now - night <= OVERNIGHT_LIMIT * 60000 ? night : NaN;
  }

  // Where an added block goes on a day's timeline: { start (ms), seconds }. A range goes exactly
  // where it says. An amount typed for today ends now, or where the running timer started, and
  // moves earlier past any entries in its way, so blocks added one after another line up without
  // overlapping. On an earlier day it follows that day's last entry (9:00 on an empty day).
  function placeBlock(parsed, entries, current, now, dayStart) {
    const today = new Date(now).setHours(0, 0, 0, 0);
    const day = dayStart === undefined ? today : dayStart;
    if (parsed.range) {
      const start = atMinutes(day, parsed.range.from);
      return { start, seconds: (atMinutes(day, parsed.range.to) - start) / 1000 };
    }
    const { seconds } = parsed;
    const length = seconds * 1000;
    if (day !== today) {
      const lastEnd = Math.max(0, ...entries.map((entry) => entry.stop || 0));
      return { start: Math.max(day, Math.min(lastEnd || atMinutes(day, 9 * 60), atMinutes(day, 24 * 60) - length)), seconds };
    }
    const limit = Math.floor((current ? Math.min(current.start, now) : now) / 60000) * 60000;
    let end = limit;
    const latestFirst = entries.filter((entry) => entry.stop).sort((a, b) => b.start - a.start);
    for (const entry of latestFirst) {
      if (entry.start < end && entry.stop > end - length) end = entry.start;
    }
    // No free room left today: next to the limit, overlapping, rather than on yesterday.
    return { start: end - length >= day ? end - length : Math.max(day, limit - length), seconds };
  }
  // The entry being worked on now: the running timer, or an entry made ahead of time whose time
  // has come (it has started and ends later than now), as a meeting put in the calendar. Such an
  // entry keeps its `stop`, which tells the two apart.
  // While paused, only work that began after the pause counts (the timer being stopped by the
  // pause may still be reported for a moment).
  function activeEntry(state, now = Date.now()) {
    if (!state.auth) return null;
    const paused = pausedOf(state);
    const after = paused ? paused.at : -Infinity;
    if (state.current && !(paused && isPausedTimer(state.current, paused))) return state.current;
    return (state.todayEntries || []).find((entry) => entry.stop && entry.start <= now && entry.stop > now && entry.start > after) || null;
  }
  // The timer the pause is stopping, while its stop is still on the way. Any other running timer,
  // started here, on the website or on the phone, and however far back its start was set, is new
  // work and ends the pause. (A pause saved before ids were kept goes by the start time.)
  const isPausedTimer = (current, paused) => (paused.id !== undefined ? current.id === paused.id : current.start <= paused.at);

  // A pause: Toggl has none, so pausing stops the entry and remembers its task, and resuming starts
  // the same task again; the break stays untracked. Kept by the shell in prefs.json, shared by all
  // the panels: { entry, at }. A pause from an earlier day, or one a newer timer has replaced, is over.
  function pausedOf(state) {
    const paused = state.prefs && state.prefs.paused;
    if (!state.auth || !paused || !paused.entry || !(paused.at >= new Date().setHours(0, 0, 0, 0))) return null;
    if (state.current && !isPausedTimer(state.current, paused)) return null;
    return paused;
  }
  const taskOf = (entry) => ({
    description: entry.description || '', project_id: entry.project_id || null, project_name: entry.project_name || '',
    project_color: entry.project_color || '', workspace_id: entry.workspace_id, task_id: entry.task_id || null,
    billable: !!entry.billable, tags: entry.tags || [],
  });
  // Pauses the work going on: a running timer stops, a planned entry ends now.
  function pause(state) {
    const active = activeEntry(state);
    if (!active) return;
    if (active.stop) post({ cmd: 'bridge', payload: { op: 'endNow', id: active.id } });
    else post({ cmd: 'bridge', payload: { op: 'stop' } });
    post({ cmd: 'prefs', values: { paused: { entry: taskOf(active), id: active.id, at: Date.now() } } });
  }
  function resume(state) {
    const paused = pausedOf(state);
    if (!paused) return;
    post({ cmd: 'bridge', payload: { op: 'start', entry: paused.entry } });
    post({ cmd: 'prefs', values: { paused: null } });
  }
  const forgetPause = () => post({ cmd: 'prefs', values: { paused: null } });
  // How syncing stands, in words, for every window: null while all is well.
  // `connected` is false until the bridge has reported anything about the account.
  function syncStatus(state, connected = true) {
    const sync = state.sync || {};
    const waiting = sync.pending ? `${sync.pending} ${sync.pending === 1 ? 'change' : 'changes'} saved on this computer` : '';
    const again = sync.retryAt > Date.now() + 15000 ? ` Trying again at ${timeOfDay(sync.retryAt)}.` : '';
    const shown = sync.lastSync ? ` Last synced at ${timeOfDay(sync.lastSync)}.` : '';
    const text = waiting ? `${waiting}, to be sent when Toggl answers.${again}` : `${shown}${again}`;
    const trouble = (short, title) => ({ tone: 'warn', short, title, text: text.trim() });
    if (sync.problem === 'offline') return trouble('Offline', connected ? 'Offline.' : 'Cannot reach Toggl.');
    if (sync.problem === 'server') return trouble('Toggl is down', 'Toggl is having trouble.');
    if (sync.problem === 'quota') return trouble('Request limit', 'Toggl’s hourly request limit is used up.');
    if (sync.problem === 'ratelimit') return trouble('Slowing down', 'Toggl asked to slow down.');
    if (!connected) return { tone: 'quiet', short: 'Connecting…', title: 'Connecting to Toggl…', text: '' };
    return null;
  }

  // What today's total from the bridge (`today`, counted up to `todayAt`) is short of by now: a
  // running timer counts in full (one left running overnight from midnight only), and a planned
  // entry going on now for the minutes since `todayAt`.
  function trackedSince(state, now = Date.now()) {
    if (!state.auth) return 0;
    const midnight = new Date(now).setHours(0, 0, 0, 0);
    if (state.current) return Math.max(0, (now - Math.max(state.current.start, midnight)) / 1000);
    const since = Math.max(state.todayAt || now, midnight);
    return (state.todayEntries || []).reduce((sum, entry) => sum + Math.max(0, Math.min(now, entry.stop) - Math.max(entry.start, since)) / 1000, 0);
  }

  // The daily target: the user's own setting, else their goal in Toggl, else the default.
  const goalOf = (state) =>
    (state.settings && state.settings.goal_seconds) || state.goal || DEFAULT_GOAL_SECONDS;

  // A short burst of confetti from a point of the window, for the moment the daily goal is reached.
  function celebrate(x, y) {
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const colors = ['#E57CD8', '#FFDE91', '#31A9FF', '#7DEE5B', '#E87161', '#C481FF'];
    for (let i = 0; i < 28; i++) {
      const piece = document.createElement('i');
      const size = 5 + Math.random() * 5;
      piece.style.cssText = `position:fixed;left:${x}px;top:${y}px;width:${size}px;height:${size * 0.6}px;` +
        `background:${colors[i % colors.length]};border-radius:1px;pointer-events:none;z-index:9`;
      document.body.append(piece);
      const angle = -Math.PI / 2 + (Math.random() - 0.5) * 2.4;
      const reach = 60 + Math.random() * 110;
      const dx = Math.cos(angle) * reach, dy = Math.sin(angle) * reach;
      piece.animate([
        { transform: 'translate(0, 0) rotate(0deg)', opacity: 1 },
        { transform: `translate(${dx}px, ${dy}px) rotate(${Math.random() * 360}deg)`, opacity: 1, offset: 0.55 },
        { transform: `translate(${dx * 1.15}px, ${dy + 90}px) rotate(${Math.random() * 720}deg)`, opacity: 0 },
      ], { duration: 1100 + Math.random() * 500, easing: 'cubic-bezier(0.2, 0.7, 0.3, 1)' }).onfinish = () => piece.remove();
    }
  }

  const post = (message) => window.ipc.postMessage(JSON.stringify(message));

  return {
    ICON_PLAY, ICON_STOP, ICON_PAUSE, DEFAULT_GOAL_SECONDS, pausedOf, pause, resume, forgetPause, tintWith, applyTheme, projectColor, projectTint, projectElement,
    clock, hoursMinutes, timeOfDay, hourLabel, setTimeFormat, parseTime, pad, parseEntry, placeBlock, startedAt,
    atMinutes, minutesInto, syncStatus, OVERNIGHT_LIMIT, goalOf, activeEntry, taskOf, celebrate, post, trackedSince,
  };
})();
