// The page inside the "Sessions" and "Recent files" panels. src/panel.ts loads it and sends the model.
// Names and paths come from outside, so they are only ever set as text, never as HTML.
(() => {
  const host = acquireVsCodeApi();
  const kind = document.body.dataset.kind;
  const main = document.querySelector('main');
  const saved = host.getState() ?? {};
  const folded = saved.folded ?? {}; // session name -> true or false once the user has chosen
  const thumbs = new Map(); // path + time -> small picture, or '' when there is none
  let icons = {};
  let model;
  let asking; // the card whose kill question is showing: { key, server }
  let current; // the card the keyboard is on
  let pressed = false;
  let late = false;
  let active;
  let note = '';

  const post = (what, more = {}) => host.postMessage({ do: what, ...more });

  function el(tag, props = {}, ...children) {
    const made = document.createElement(tag);
    for (const [name, value] of Object.entries(props)) {
      if (name === 'on') {
        made.addEventListener('click', value);
      } else if (name in made) {
        made[name] = value;
      } else {
        made.setAttribute(name, value);
      }
    }
    made.append(...children.filter(Boolean));
    return made;
  }

  const SHAPES = {
    rename: 'M11 2.500l2.500 2.500L5.500 13H3v-2.500z',
    kill: 'M3 4.500h10M6.500 4.500V3h3v1.500M4.500 4.500l.5 8.500h6l.5-8.500',
    new: 'M8 3v10M3 8h10',
    detach: 'M6 3H3v10h3M7 8h6M10.500 5.500L13 8l-2.500 2.500',
    type: 'M13 3v5H4M7 5L4 8l3 3',
    copy: 'M6 6h7v7H6zM10 6V3H3v7h3',
    forget: 'M4 4l8 8M12 4l-8 8',
    twist: 'M6 4l4 4-4 4',
  };

  function shape(name) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', SHAPES[name]);
    svg.append(path);
    return svg;
  }

  const action = (name, label, run) => el('button', { title: label, 'aria-label': label, 'data-act': name, on: run }, shape(name));

  function card(key, classes, context, label, tip, run, ...children) {
    const row = el('li', { className: `row ${classes}`, 'data-key': key, 'data-vscode-context': JSON.stringify(context) });
    row.append(el('button', { className: 'hit', title: tip, 'aria-label': label, on: run }), ...children.filter(Boolean));
    return row;
  }

  const STATES = { working: '● working', waiting: '! needs you', done: '✓ done' };

  function ask(key) {
    asking = { key, server: model.server };
    draw();
    main.querySelector('.ask .keep')?.focus(); // so Enter does no harm
  }

  function answer(run) {
    const { key, server } = asking;
    asking = undefined;
    run?.(server);
    draw();
    find(key)?.querySelector('.hit').focus();
  }

  const question = (text, run) => el('div', { className: 'ask', role: 'alertdialog', 'aria-label': text },
    el('p', {}, text),
    el('button', { className: 'keep', on: () => answer() }, 'Keep'),
    el('button', { className: 'kill', on: () => answer(run) }, 'Kill'));

  function windowCard(w, session) {
    const key = `w:${w.id}`;
    const target = { id: w.id, session };
    const open = asking?.key === key;
    const icon = icons[w.tool || 'shell'] ?? {};
    const classes = ['window', w.id === model.active && 'active', w.closed && 'closed', open && 'asking'].filter(Boolean).join(' ');
    const label = [w.name, STATES[w.state]?.slice(2), w.closed && 'tab closed, still running', w.folder].filter(Boolean).join(', ');
    return card(key, classes, { webviewSection: 'window', ...target }, label, w.tip, () => post('show', target),
      ...['dark', 'light'].map((theme) => icon[theme] && el('img', { className: `icon ${theme}`, src: icon[theme], alt: '' })),
      el('div', { className: 'body' },
        el('div', { className: 'line' },
          el('span', { className: 'name' }, w.name),
          w.state && el('span', { className: `state ${w.state}` }, STATES[w.state])),
        open
          ? question('Kill it? What runs in it will stop.', (server) => post('kill', { ...target, server }))
          : el('div', { className: 'line second' },
            el('span', { className: 'where' },
              w.project && el('span', { className: 'project' }, w.project),
              w.project && el('span', { className: 'sep' }, '›'),
              el('span', {}, w.leaf)),
            w.closed && el('span', { className: 'note' }, 'closed, still running'),
            el('span', { className: 'acts' },
              action('rename', 'Rename (F2)', () => post('rename', target)),
              action('kill', 'Kill (Delete)', () => ask(key))))));
  }

  const isFolded = (s) => folded[s.name] ?? !s.attached;

  function sessionCard(s) {
    const key = `s:${s.name}`;
    const open = asking?.key === key;
    const size = `${s.windows.length} ${s.windows.length === 1 ? 'tab' : 'tabs'}`;
    const about = [s.attached ? 'attached' : 'not attached', size, s.elsewhere && (s.attached ? 'also in another window' : 'in another window')].filter(Boolean).join(' · ');
    const fold = () => {
      folded[s.name] = !isFolded(s);
      host.setState({ folded });
      draw();
    };
    return card(key, `session${open ? ' asking' : ''}`, { webviewSection: s.attached ? 'attached' : 'session', session: s.name },
      `Session ${s.name}, ${about}${s.waiting ? `, ${s.waiting} needs you` : ''}`,
      s.attached ? s.name : `${s.name}: click to attach`,
      s.attached ? fold : () => post('attach', { session: s.name }),
      el('button', { className: `twist${isFolded(s) ? '' : ' open'}`, title: isFolded(s) ? 'Show tabs' : 'Hide tabs', 'aria-expanded': String(!isFolded(s)), 'data-act': 'twist', on: fold }, shape('twist')),
      el('span', { className: `dot${s.attached ? ' on' : ''}` }),
      open
        ? el('div', { className: 'body' }, el('div', { className: 'name' }, s.name),
          question(`Kill the whole session? ${s.windows.length === 1 ? 'Its tab' : `All ${s.windows.length} tabs`} and everything running there will stop.`, (server) => post('killSession', { session: s.name, server })))
        : el('div', { className: 'line' },
          el('span', { className: 'name' }, s.name),
          el('span', { className: 'about' }, about),
          s.waiting > 0 && isFolded(s) && el('span', { className: 'state waiting' }, `! ${s.waiting}`),
          el('span', { className: 'acts' },
            s.attached && action('new', 'New tab', () => post('new')),
            s.attached && action('detach', 'Detach (keeps running)', () => post('detach')),
            action('kill', 'Kill session (Delete)', () => ask(key)))));
  }

  const offer = (label, command) => el('button', { className: 'wide', on: () => post(command) }, label);

  function sessions() {
    if (model.missing) {
      return [el('div', { className: 'empty' },
        el('p', {}, "tmux isn't installed, or VS Code can't find it. On a Mac, run ", el('code', {}, 'brew install tmux'), ' in a terminal.'),
        offer('Check again', 'checkTmux'), offer('Open setting', 'openTmuxSetting'))];
    }
    if (model.sessions.length === 0) {
      return [el('div', { className: 'empty' },
        el('p', {}, 'No tmux session is running.'),
        offer(model.folder ? 'New session for this folder' : 'New session in your home folder', 'newSession'))];
    }
    return [el('ul', {}, ...model.sessions.flatMap((s) => [sessionCard(s), ...(isFolded(s) ? [] : s.windows.map((w) => windowCard(w, s.name)))]))];
  }

  function fileCard(f) {
    const target = { path: f.path };
    const picture = thumbs.get(f.stamp);
    if (f.picture && picture === undefined) {
      thumbs.set(f.stamp, '');
      post('thumb', target);
    }
    const cut = Math.max(0, f.name.length - 10);
    return card(`f:${f.path}`, 'file', { webviewSection: 'file', ...target }, `${f.name}, ${f.about}. Open`, `${f.path}\nClick to open`, () => post('open', target),
      el('span', { className: 'thumb' }, picture ? el('img', { src: picture, alt: '' }) : f.kind),
      el('div', { className: 'body' },
        el('div', { className: 'line' }, el('span', { className: 'name' }, el('span', {}, f.name.slice(0, cut)), el('span', {}, f.name.slice(cut)))),
        el('div', { className: 'line second' },
          el('span', { className: 'where' }, el('span', {}, f.about)),
          el('span', { className: 'acts' },
            action('type', 'Insert path into the tab in front', () => post('type', target)),
            action('copy', 'Copy path', () => post('copy', target)),
            action('forget', 'Remove from this list (keeps the file)', () => post('forget', target))))));
  }

  function files() {
    return [
      el('div', { className: 'paste' },
        el('button', { className: 'wide', on: () => void pasteButton(), 'data-act': 'paste' }, 'Paste a screenshot'),
        note && el('p', { role: 'status' }, note),
        model.files.length === 0 && el('p', {}, 'Files you drop or paste show up here.')),
      el('ul', {}, ...model.files.map(fileCard)),
    ];
  }

  const find = (key) => [...main.querySelectorAll('.row')].find((r) => r.dataset.key === key);
  const hits = () => [...main.querySelectorAll('.hit')].filter((h) => h.offsetParent);

  /** Only one card takes part in the Tab order, with its own buttons. The arrow keys move between cards. */
  function tabStops() {
    const rows = [...main.querySelectorAll('.row')];
    const chosen = find(current) ?? find(`w:${model?.active}`) ?? rows[0];
    for (const row of rows) {
      row.querySelectorAll('button').forEach((b) => (b.tabIndex = row === chosen ? 0 : -1));
    }
  }

  function draw() {
    if (!model) {
      return;
    }
    if (pressed) {
      late = true; // replacing a button between press and release would lose the click
      return;
    }
    const on = document.activeElement;
    const was = on && main.contains(on) ? { key: on.closest('.row')?.dataset.key, act: on.dataset.act, cls: on.className } : undefined;
    const top = document.scrollingElement.scrollTop;
    main.replaceChildren(...(kind === 'files' ? files() : sessions()));
    if (asking && !find(asking.key)) {
      asking = undefined;
    }
    tabStops();
    document.scrollingElement.scrollTop = top;
    if (was) {
      const row = was.key ? find(was.key) : main;
      const same = row && [...row.querySelectorAll('button')].find((b) => (was.act ? b.dataset.act === was.act : b.className === was.cls));
      (same ?? row?.querySelector('.hit'))?.focus({ preventScroll: true });
    }
    if (model.active !== active) {
      active = model.active;
      find(`w:${active}`)?.scrollIntoView({ block: 'nearest' });
    }
  }

  /** Shrinks a picture to thumbnail size, so full-size ones aren't kept. */
  async function shrink(stamp, data) {
    const picture = await createImageBitmap(new Blob([data]));
    const scale = Math.max(80 / picture.width, 60 / picture.height);
    const canvas = el('canvas', { width: 80, height: 60 });
    const [w, h] = [picture.width * scale, picture.height * scale];
    canvas.getContext('2d').drawImage(picture, (80 - w) / 2, (60 - h) / 2, w, h);
    picture.close();
    thumbs.set(stamp, canvas.toDataURL('image/png'));
    draw();
  }

  async function add(blob, name) {
    note = '';
    post('paste', { name, data: new Uint8Array(await blob.arrayBuffer()) });
  }

  async function pasteButton() {
    try {
      for (const item of await navigator.clipboard.read()) {
        const type = item.types.find((t) => t.startsWith('image/'));
        if (type) {
          return await add(await item.getType(type), '');
        }
      }
      note = "There's no picture on the clipboard. On a Mac, ⌃⇧⌘4 takes a screenshot to it.";
    } catch {
      note = 'VS Code didn\'t allow reading the clipboard. Click here, then press ⌘V or Ctrl+V.';
    }
    draw();
  }

  if (kind === 'files') {
    document.addEventListener('paste', (e) => {
      const all = [...(e.clipboardData?.files ?? [])];
      if (all.length > 0) {
        e.preventDefault();
        all.forEach((f) => void add(f, f.name === 'image.png' ? '' : f.name));
      }
    });
  }

  document.addEventListener('pointerdown', () => (pressed = true), true);
  for (const end of ['pointerup', 'pointercancel', 'blur']) {
    window.addEventListener(end, () => setTimeout(() => {
      pressed = false;
      if (late) {
        late = false;
        draw();
      }
    }), true);
  }
  document.addEventListener('focusin', (e) => {
    const key = e.target.closest('.row')?.dataset.key;
    if (key && key !== current) {
      current = key;
      tabStops();
    }
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && asking) {
      e.preventDefault();
      return answer();
    }
    const row = e.target.closest?.('.row');
    if (!row || row.classList.contains('asking')) {
      return;
    }
    const press = (name) => {
      e.preventDefault();
      row.querySelector(`[data-act="${name}"]`)?.click();
    };
    const all = hits();
    const at = all.indexOf(row.querySelector('.hit'));
    const go = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: all.length - 1 }[e.key];
    if (go !== undefined) {
      e.preventDefault();
      all[Math.min(Math.max(go, 0), all.length - 1)]?.focus();
    } else if (e.key === 'F2') {
      press('rename');
    } else if (e.key === 'Delete' || (e.key === 'Backspace' && e.metaKey)) {
      press(kind === 'files' ? 'forget' : 'kill');
    } else if (row.classList.contains('session') && (e.key === 'ArrowRight' || e.key === 'ArrowLeft')) {
      const shut = row.querySelector('.twist').getAttribute('aria-expanded') === 'false';
      if (shut === (e.key === 'ArrowRight')) {
        press('twist');
      }
    }
  });

  window.addEventListener('message', ({ data }) => {
    if (data.type === 'setup') {
      icons = data.setup ?? {};
    } else if (data.type === 'model') {
      if (asking && data.model.server !== asking.server) {
        asking = undefined; // tmux restarted: the ids mean other windows now
      }
      model = data.model;
      draw();
    } else if (data.type === 'ask' && model) {
      ask(data.key);
    } else if (data.type === 'thumb') {
      void shrink(data.stamp, data.data).catch(() => undefined);
    }
  });
  post('ready');
})();
