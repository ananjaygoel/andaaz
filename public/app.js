import { Live, snapshot } from './live.js';
import { store } from './store.js';
import { grabFrames, writeRecipe } from './recipe.js';
import { api } from './api.js';

const app = document.querySelector('#app');
let leave = () => {}; // cleans up the current screen

// ---------- helpers ----------

/** Build an element. Strings become text nodes, so nothing from Gemini is ever parsed as HTML. */
function h(tag, props = {}, ...children) {
  const [name, ...classes] = tag.split('.');
  const el = document.createElement(name || 'div');
  if (classes.length) el.className = classes.join(' ');
  for (const [key, value] of Object.entries(props)) {
    if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
    else if (key in el) el[key] = value;
    else el.setAttribute(key, value);
  }
  el.append(...children.flat().filter((c) => c !== null && c !== undefined && c !== false));
  return el;
}

const clock = (s) => `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
/** Addresses for a dish's pictures and video. The sample's are files; everyone else's are blobs in this browser. */
const links = new Map();
function link(blob) {
  if (typeof blob === 'string') return blob;
  if (!links.has(blob)) links.set(blob, URL.createObjectURL(blob));
  return links.get(blob);
}
const videoOf = async (dish) => dish.video ?? link(await store.video(dish));
const nameOf = (dish) => dish.cook || 'The cook';

function cameraError(e) {
  if (e.name === 'NotAllowedError') return new Error('The camera and microphone are blocked. Allow them for this page in your browser, then try again.');
  if (e.name === 'NotFoundError') return new Error('No camera or microphone was found.');
  if (e.name === 'NotReadableError') return new Error('Another app is using the camera or microphone. Close it and try again.');
  return e;
}

async function openCamera({ video = true } = {}) {
  if (!navigator.mediaDevices) throw new Error('The camera only works on http://localhost or an https address.');
  try {
    return await navigator.mediaDevices.getUserMedia({
      video: video && { width: { ideal: 1280 }, height: { ideal: 720 }, facingMode: 'environment' },
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
  } catch (e) { throw cameraError(e); }
}

/** A microphone that hears nothing. */
function silence() {
  return new AudioContext().createMediaStreamDestination().stream;
}

/** A picture as base64 JPEG, for sending to be compared. */
async function toBase64(picture) {
  const blob = typeof picture === 'string' ? await (await fetch(picture)).blob() : picture;
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result.split(',')[1]);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

/** Keep the screen on while someone's hands are busy. */
async function stayAwake() {
  const lock = await navigator.wakeLock?.request('screen').catch(() => null);
  return () => lock?.release();
}

/** Captions arrive in fragments; join a speaker's fragments into one line per turn. */
function captions(live, el, { log, time = () => '' } = {}) {
  let line = null;
  live.addEventListener('turn', () => { line = null; });
  live.addEventListener('caption', ({ detail: { who, text } }) => {
    if (line?.who !== who) {
      line = { who, text: '', time: time() };
      log?.push(line);
    }
    line.text += text;
    el.textContent = line.text.trim();
    el.classList.toggle('soft', who === 'cook');
  });
}

function badge(live, el, label) {
  live.addEventListener('state', ({ detail }) => {
    el.dataset.state = detail;
    el.textContent = { live: label, reconnecting: 'Reconnecting…', lost: 'Disconnected' }[detail];
  });
  live.addEventListener('speaking', ({ detail }) => el.classList.toggle('speaking', detail));
}

// ---------- home ----------

async function home() {
  const [status, dishes] = await Promise.all([api('status'), store.list()]);
  return h('.stack', {},
    h('h1.narrow', {}, 'Learn a dish by watching someone who never measures'),
    h('p.soft.narrow', {}, 'Record them cooking it once. Then cook it yourself, with Gemini watching your pan and comparing it with theirs.'),
    !status.hasKey && h('p.notice.narrow', {}, 'Gemini isn’t connected yet. Copy .env.example to .env, add your GEMINI_API_KEY, and restart the app.'),
    h('.row', {}, h('a.button.main', { href: '#/record' }, 'Record a dish'),
      dishes.some((d) => d.id === 'sample') && h('a.button', { href: '#/dish/sample' }, 'Try the sample')),
    dishes.length > 0 && h('.dishes', {}, dishes.map((d) => {
      const pic = h('.pic');
      const cover = d.cover ?? d.recipe?.steps.at(-1)?.cue.image;
      if (cover) pic.style.backgroundImage = `url("${link(cover)}")`;
      return h('a.dish', { href: `#/dish/${d.id}` }, pic, h('div', {},
        h('h2', {}, d.title),
        h('p.soft.small', {}, [d.cook, d.recipe ? `${d.recipe.steps.length} steps` : 'Recipe not written yet', d.id === 'sample' && 'sample'].filter(Boolean).join(', '))));
    })));
}

// ---------- record ----------

function record() {
  const title = h('input', { type: 'text', required: true, maxLength: 120, placeholder: 'Kheer' });
  const cook = h('input', { type: 'text', maxLength: 120, placeholder: 'Nani' });
  const language = h('input', { type: 'text', maxLength: 120, placeholder: 'Hindi, with some Punjabi' });
  const problem = h('p.notice.bad', { hidden: true, role: 'alert' });
  const file = h('input', { type: 'file', accept: 'video/*', hidden: true });
  const progress = h('p.soft', { role: 'status' });
  const form = h('form.stack.panel.narrow', {},
    h('label', {}, 'What are they making?', title),
    h('label', {}, 'What do you call the cook?', cook),
    h('label', {}, 'What language will they speak?', language),
    h('p.soft.small', {}, 'The video is saved in this browser and sent to Google’s Gemini API to be watched. On Gemini’s free plan, Google may use what you send to improve its products, so ask the cook first and keep private things out of view.'),
    h('.row', {},
      h('button.main', { type: 'submit' }, 'Start cooking'),
      h('button', { type: 'button', onclick: () => form.reportValidity() && file.click() }, 'Use a video I already have')),
    file, progress, problem);

  const buttons = form.querySelectorAll('button');
  const attempt = async (work) => {
    problem.hidden = true;
    buttons.forEach((b) => { b.disabled = true; });
    try { await work(); } catch (e) {
      problem.textContent = e.message;
      problem.hidden = false;
      progress.textContent = '';
    } finally { buttons.forEach((b) => { b.disabled = false; }); }
  };
  const details = () => ({ title: title.value.trim(), cook: cook.value.trim(), language: language.value.trim() });

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    attempt(async () => {
      const stream = await openCamera();
      try {
        const dish = await store.create(details());
        const screen = await recording(dish, stream);
        if (form.isConnected) app.replaceChildren(screen); else leave();
      } catch (e) { stream.getTracks().forEach((t) => t.stop()); throw e; }
    });
  });

  file.addEventListener('change', () => file.files[0] && attempt(async () => {
    const source = file.files[0];
    if (!source.type.startsWith('video/')) throw new Error('That file isn’t a video.');
    const dish = await store.create({ ...details(), type: source.type });
    progress.textContent = 'Saving the video…';
    await store.addChunk(dish.id, 0, source);
    location.hash = `#/dish/${dish.id}/write`;
  }));

  return h('.stack', {}, h('h1', {}, 'Record a dish'), form);
}

async function recording(dish, stream) {
  const video = h('video', { muted: true, autoplay: true, playsInline: true, srcObject: stream });
  const state = h('.badge', {}, 'Connecting…');
  const caption = h('p.caption', { 'aria-live': 'polite' });
  const list = h('ul.notes');
  const empty = h('p.soft', {}, 'Amounts, signs of readiness and tricks will appear here as Gemini picks them up.');
  const problem = h('p.notice.bad', { hidden: true, role: 'alert' });
  const finish = h('button.stop', {}, 'Finish recording');
  const notes = [];
  const transcript = [];
  let began = 0;
  const elapsed = () => (began ? (performance.now() - began) / 1000 : 0);
  const show = (message) => { problem.textContent = message; problem.hidden = false; };

  const live = new Live({
    video, mic: stream,
    session: () => api('live', { mode: 'record', dish }),
    recap: () => `[APP] The connection dropped and is back. ${Math.round(elapsed() / 60)} minutes in. Learned so far: ${notes.map((n) => n.note).join(' ') || 'nothing yet'} Carry on quietly; do not greet the cook again.`,
    tools: {
      save_note({ kind, note, cook_words }) {
        const entry = { time: clock(elapsed()), kind, note, cook_words };
        notes.push(entry);
        empty.hidden = true;
        list.prepend(h('li', {}, h('strong', {}, note), cook_words && h('q', {}, cook_words)));
        return { response: { ok: true }, scheduling: 'SILENT' };
      },
    },
  });
  badge(live, state, 'Gemini is watching');
  captions(live, caption, { log: transcript, time: () => clock(elapsed()) });
  live.addEventListener('problem', ({ detail }) => show(`Gemini disconnected: ${detail.message} The video is still being recorded.`));

  let recorder;
  let ticking;
  let awake = () => {};
  let pieces = 0;
  let saving = Promise.resolve();
  const saveLog = () => store.save(Object.assign(dish, { notes, transcript }));
  const guard = (event) => event.preventDefault();
  const cleanup = () => {
    clearInterval(ticking);
    removeEventListener('beforeunload', guard);
    if (recorder?.state === 'recording') recorder.stop();
    live.stop();
    stream.getTracks().forEach((t) => t.stop());
    awake();
  };

  try {
    await live.start();
    const mime = ['video/mp4;codecs=avc1.42E01F,mp4a.40.2', 'video/webm;codecs=vp9,opus', 'video/webm', 'video/mp4'].find((t) => MediaRecorder.isTypeSupported(t));
    dish.type = mime.split(';')[0];
    await saveLog();
    recorder = new MediaRecorder(new MediaStream([stream.getVideoTracks()[0], live.mixedAudio()]), { mimeType: mime, videoBitsPerSecond: 2_500_000 });
  } catch (e) { cleanup(); throw e; }
  // Saved every few seconds, so a crashed tab loses seconds, not the whole session.
  recorder.ondataavailable = ({ data }) => {
    if (!data.size) return;
    const n = pieces++;
    saving = Promise.all([saving, store.addChunk(dish.id, n, data)]);
    saving.catch((e) => show(`The recording isn’t being saved: ${e.message}`));
  };
  recorder.start(4000);
  began = performance.now();
  live.tell('[APP] The cook is starting now. Greet them in one short sentence, then go quiet and watch.');
  addEventListener('beforeunload', guard);
  awake = await stayAwake();

  const timer = h('span', {}, '00:00');
  let ticks = 0;
  ticking = setInterval(() => {
    timer.textContent = clock(elapsed());
    if (++ticks % 15 === 0) saveLog().catch(() => {});
  }, 1000);

  finish.addEventListener('click', async () => {
    finish.disabled = true;
    finish.textContent = 'Saving…';
    problem.hidden = true;
    try {
      if (recorder.state === 'recording') {
        const stopped = new Promise((r) => { recorder.onstop = r; });
        recorder.stop();
        await stopped;
      }
      live.stop();
      clearInterval(ticking);
      await saving;
      await saveLog();
      removeEventListener('beforeunload', guard);
      location.hash = `#/dish/${dish.id}/write`;
    } catch (e) {
      show(`Couldn’t finish saving: ${e.message}`);
      finish.disabled = false;
      finish.textContent = 'Try saving again';
    }
  });
  leave = cleanup;

  return h('.stage', {},
    h('.stack', {}, h('.view', {}, video, state), caption, problem, h('.row', {}, finish, timer)),
    h('.panel.stack', {}, h('h2', {}, `What ${nameOf(dish)} has taught so far`), empty, list));
}

// ---------- recipe ----------

async function recipe(id, action) {
  const dish = await store.get(id);
  if (dish.recipe) return recipePage(dish, await videoOf(dish));

  const message = h('p', { role: 'status' }, 'The video is saved. Gemini hasn’t written the recipe yet.');
  const problem = h('p.notice.bad', { hidden: true, role: 'alert' });
  const guard = (event) => event.preventDefault();
  const write = async () => {
    buttons.hidden = true;
    problem.hidden = true;
    addEventListener('beforeunload', guard);
    try {
      await writeRecipe(dish, (stage) => { message.textContent = `${stage} Keep this page open.`; });
      if (message.isConnected) location.replace(`#/dish/${id}`);
    } catch (e) {
      message.textContent = 'The video is safe in this browser, but the recipe didn’t get written.';
      problem.textContent = e.message;
      problem.hidden = false;
      buttons.hidden = false;
    } finally { removeEventListener('beforeunload', guard); }
  };
  const buttons = h('.row', {}, h('button.main', { onclick: write }, 'Write the recipe'), removeButton(dish));
  if (action === 'write') setTimeout(write);
  return h('.stack.narrow', {}, h('h1', {}, dish.title), message, problem, buttons);
}

function removeButton(dish) {
  return h('button', {
    onclick: async () => {
      if (!confirm(`Delete “${dish.title}” and its video from this browser? This can’t be undone.`)) return;
      await store.remove(dish.id);
      location.hash = '#/';
    },
  }, 'Delete this dish');
}

function recipePage(dish, video) {
  const { recipe: r } = dish;
  return h('.stack', {},
    h('h1', {}, r.title),
    h('p.narrow', {}, r.summary),
    h('.row', {}, h('a.button.main', { href: `#/cook/${dish.id}` }, 'Cook this with Gemini'), dish.id !== 'sample' && removeButton(dish)),
    dish.credit && h('p.soft.small.narrow', {}, dish.credit),
    h('.panel.stack', {}, h('h2', {}, 'Ingredients'),
      h('table', {}, h('tbody', {}, r.ingredients.map((i) => h('tr', {},
        h('td', {}, h('strong', {}, i.name)),
        h('td', {}, i.amount),
        h('td.soft', {}, [i.estimate, { said: '', seen: 'judged from the video', guessed: 'a guess' }[i.basis]].filter(Boolean).join(', '))))))),
    r.unknowns.length > 0 && h('.notice.stack', {}, h('h2', {}, `Ask ${nameOf(dish)}`), h('ul', {}, r.unknowns.map((u) => h('li', {}, u)))),
    h('ol.steps', {}, r.steps.map((s, i) => stepCard(dish, video, s, i + 1))));
}

function stepCard(dish, video, step, n) {
  const image = h('img', { alt: `The food when step ${n} is done`, src: link(step.cue.image) });
  const cue = h('p', {}, h('strong', {}, 'Done when: '), step.cue.description);
  return h('li.panel.step', {},
    h('.stack', {}, image, h('.row', {}, h('button', { onclick: () => pickFrame(dish, video, step, n) }, dish.id === 'sample' ? 'Watch this step' : 'Watch or change picture'))),
    h('.stack', {},
      h('h2', {}, `${n}. ${step.title}`),
      h('p', {}, step.instruction),
      cue,
      step.in_their_words && h('.quote', {}, h('p', {}, `“${step.in_their_words}”`), step.translation && h('p.soft.small', {}, step.translation)),
      step.watch_for.length > 0 && h('p.soft', {}, `Watch for: ${step.watch_for.join('; ')}`)));
}

/** The picture is what the cook-along compares against, so let people fix a bad pick. */
function pickFrame(dish, source, step, n) {
  const video = h('video', { controls: true, src: source, playsInline: true });
  video.addEventListener('loadedmetadata', () => { video.currentTime = step.start; }, { once: true });
  const cue = h('textarea', { rows: 2, value: step.cue.description });
  const problem = h('p.notice.bad', { hidden: true, role: 'alert' });
  const keep = async (change) => {
    try {
      if ('frame' in change) [step.cue.image] = await grabFrames(source, [change.frame]);
      Object.assign(step.cue, change);
      await store.save(dish);
      dialog.close();
      render();
    } catch (e) { problem.textContent = e.message; problem.hidden = false; }
  };
  const mine = dish.id !== 'sample';
  const dialog = h('dialog', { onclose: () => dialog.remove() }, h('.stack', {},
    h('h2', {}, `${n}. ${step.title}`),
    video,
    mine && h('p.soft', {}, 'Pause where the food looks exactly right. Your pan will be compared with this picture.'),
    mine && h('label', {}, 'How do they know it’s done?', cue),
    problem,
    h('.row', {},
      mine && h('button.main', { onclick: () => keep({ frame: video.currentTime, description: cue.value }) }, 'Use this moment'),
      mine && h('button', { onclick: () => keep({ description: cue.value }) }, 'Save the words only'),
      h('button', { onclick: () => dialog.close() }, 'Close'))));
  document.body.append(dialog);
  dialog.showModal();
}

// ---------- cook along ----------

async function cook(id) {
  const dish = await store.get(id);
  if (!dish.recipe) { location.hash = `#/dish/${id}`; return h('p'); }
  const language = h('input', { type: 'text', value: localStorage.language || 'English', maxLength: 40 });
  const compare = h('input', { type: 'checkbox', checked: true });
  const file = h('input', { type: 'file', accept: 'video/*', hidden: true });
  const problem = h('p.notice.bad', { hidden: true, role: 'alert' });
  const begin = async (source) => {
    problem.hidden = true;
    buttons.forEach((b) => { b.disabled = true; });
    localStorage.language = language.value;
    try {
      const screen = await cooking(dish, { language: language.value, compare: compare.checked, source });
      if (problem.isConnected) app.replaceChildren(screen); else leave();
    } catch (e) {
      problem.textContent = e.message;
      problem.hidden = false;
      buttons.forEach((b) => { b.disabled = false; });
    }
  };
  file.addEventListener('change', () => file.files[0] && begin(URL.createObjectURL(file.files[0])));
  const buttons = [
    dish.pan && h('button.main', { onclick: () => begin(dish.pan) }, 'Try it with our sample pan'),
    h(dish.pan ? 'button' : 'button.main', { onclick: () => begin(null) }, 'Start cooking'),
    h('button', { onclick: () => file.click() }, 'Test with a video file'),
  ].filter(Boolean);
  return h('.stack.narrow', {},
    h('h1', {}, `Cook ${nameOf(dish) === 'The cook' ? '' : `${dish.cook}’s `}${dish.title}`),
    h('p', {}, 'Prop your camera up so it can see into the pan. Cook in light like the recording’s: very warm or dim light can fool the comparison.'),
    dish.pan && h('p.notice', {}, 'No stove nearby? The sample pan is a video of someone else’s sugar on the heat. Turn your sound on, and talk to Gemini if you allow the microphone.'),
    h('.panel.stack', {},
      h('label', {}, 'Talk to me in', language),
      h('label.check', {}, compare, 'Compare my pan with theirs every few seconds'),
      h('p.soft.small', {}, 'Turn this off to test whether Gemini speaks up from the live video alone.'),
      h('.row', {}, buttons), file, problem));
}

const verdicts = {
  waiting: 'Comparing your pan with theirs…',
  cant_tell: 'Can’t see the food well enough',
  not_yet: 'Not there yet',
  ready: 'Matches theirs',
  too_far: 'Gone past theirs',
};

async function cooking(dish, { language, compare, source }) {
  const { steps } = dish.recipe;
  const videoUrl = await videoOf(dish);
  // With a video for the pan, someone at a desk can try this without a microphone.
  const stream = await openCamera({ video: !source }).catch((e) => { if (source) return silence(); throw e; });
  const video = h('video', { muted: true, playsInline: true, ...(source ? { src: source, controls: true, preload: 'auto' } : { srcObject: stream, autoplay: true }) });
  const state = h('.badge', {}, 'Connecting…');
  const caption = h('p.caption', { 'aria-live': 'polite' });
  const problem = h('p.notice.bad', { hidden: true, role: 'alert' });
  const verdict = h('p.verdict', { role: 'status' });
  const now = h('.stack.now');
  const show = (message) => { problem.textContent = message; problem.hidden = false; };
  let current = source && source === dish.pan ? dish.panStep - 1 : 0;
  let checks = freshChecks();
  function freshChecks() { return { last: null, repeats: 0, announced: new Set() }; }

  const valid = (n) => {
    if (!Number.isInteger(n) || n < 1 || n > steps.length) throw new Error(`Steps go from 1 to ${steps.length}.`);
    return n - 1;
  };

  function reference(index, play) {
    const step = steps[index];
    const holder = h('.hers');
    const still = () => holder.replaceChildren(h('img', { alt: `${nameOf(dish)}’s food when this step is done`, src: link(step.cue.image) }));
    const clip = () => {
      const player = h('video', { src: videoUrl, muted: true, autoplay: true, playsInline: true });
      player.addEventListener('loadedmetadata', () => { player.currentTime = step.start; }, { once: true });
      player.addEventListener('timeupdate', () => { if (player.currentTime >= step.end) still(); });
      player.addEventListener('ended', still);
      holder.replaceChildren(player);
    };
    if (play) clip(); else still();
    return { holder, clip };
  }

  function go(index, { play = false } = {}) {
    if (index !== current || !now.childElementCount) checks = freshChecks();
    current = index;
    const step = steps[index];
    const { holder, clip } = reference(index, play);
    const visual = compare && step.cue.sense === 'sight';
    verdict.hidden = !visual;
    verdict.dataset.v = 'waiting';
    verdict.textContent = verdicts.waiting;
    now.replaceChildren(
      h('p.soft', {}, `Step ${index + 1} of ${steps.length}`),
      h('h2', {}, step.title),
      h('p.do', {}, step.instruction),
      h('.row', {},
        h('button', { disabled: index === 0, onclick: () => tap(index - 1) }, 'Back'),
        h('button.main', { disabled: index === steps.length - 1, onclick: () => tap(index + 1) }, 'Next step'),
        h('button', { onclick: clip }, `Watch ${dish.cook || 'them'}`)),
      holder,
      h('p', {}, h('strong', {}, 'Done when: '), step.cue.description),
      step.in_their_words && h('p.quote', {}, `“${step.in_their_words}”`));
  }

  function tap(index) {
    go(index);
    live.tell(`[APP] The cook tapped to step ${index + 1}, "${steps[index].title}". Tell them what to do, briefly.`);
  }

  const live = new Live({
    video, mic: stream,
    session: () => api('live', { mode: 'cook', dish, language }),
    recap: () => `[APP] The connection dropped and is back. The cook is on step ${current + 1}, "${steps[current].title}". Do not greet them again; carry on watching.`,
    tools: {
      go_to_step({ step }) {
        const index = valid(Number(step));
        go(index);
        return { response: { now_on: index + 1, instruction: steps[index].instruction }, scheduling: 'WHEN_IDLE' };
      },
      show_reference({ step }) {
        const index = valid(Number(step));
        if (index !== current) return { response: { error: `The cook is on step ${current + 1}. Call go_to_step first.` }, scheduling: 'SILENT' };
        go(index, { play: true });
        return { response: { playing: true }, scheduling: 'SILENT' };
      },
    },
  });
  badge(live, state, 'Gemini is watching');
  captions(live, caption);
  live.addEventListener('problem', ({ detail }) => show(`Gemini disconnected: ${detail.message}`));

  const references = new Map();
  const reference64 = async (step) => {
    if (!references.has(step)) references.set(step, await toBase64(step.cue.image));
    return references.get(step);
  };

  let checking = false;
  let resumeAt = 0;
  async function check() {
    const step = steps[current];
    if (checking || Date.now() < resumeAt || !compare || step.cue.sense !== 'sight' || video.paused) return;
    const frame = snapshot(video);
    if (!frame) return;
    const [index, mine] = [current, checks];
    checking = true;
    try {
      const { verdict: v, difference, busy } = await api('check', { dish: { title: dish.title, cook: dish.cook }, step, reference: await reference64(step), frame });
      if (busy) resumeAt = Date.now() + busy * 1000;
      if (checks !== mine) return; // they moved on while we were looking
      if (busy) {
        verdict.dataset.v = 'waiting';
        verdict.textContent = 'Pan comparison is paused for a moment. Gemini is still watching.';
        return;
      }
      mine.repeats = v === mine.last ? mine.repeats + 1 : 1;
      mine.last = v;
      verdict.dataset.v = v;
      verdict.textContent = verdicts[v] + (difference && v !== 'cant_tell' && v !== 'ready' ? `: ${difference}` : '');
      // Speak only when two looks in a row agree, and only once per step.
      if (mine.repeats >= 2 && (v === 'ready' || v === 'too_far') && !mine.announced.has(v)) {
        mine.announced.add(v);
        live.tell(v === 'ready'
          ? `[CHECK] Step ${index + 1}: their pan now matches ${nameOf(dish)}'s. If you have not already said so, tell them it is there and what to do right now.`
          : `[CHECK] Step ${index + 1}: their pan has gone past ${nameOf(dish)}'s (${difference}). If you have not just warned them, warn them now and say what to do.`);
      }
    } catch (e) {
      verdict.dataset.v = 'waiting';
      verdict.textContent = `Couldn’t compare: ${e.message}`;
    } finally { checking = false; }
  }

  go(current);
  let looking;
  let awake = () => {};
  leave = () => {
    clearInterval(looking);
    live.stop();
    stream.getTracks().forEach((t) => t.stop());
    awake();
  };
  try { await live.start(); } catch (e) { leave(); leave = () => {}; throw e; }
  live.tell(`[APP] The cook has just started, on step ${current + 1}, "${steps[current].title}". Say hello and tell them this step, in two short sentences.`);
  if (source) {
    // Let Gemini finish saying hello before the food starts to change.
    const play = () => { if (!video.ended) video.play().catch(() => {}); };
    const greeted = ({ detail }) => { if (!detail) { live.removeEventListener('speaking', greeted); play(); } };
    live.addEventListener('speaking', greeted);
    setTimeout(() => { if (video.currentTime === 0) play(); }, 12_000);
  }
  // ?check=3 in the address compares every 3 seconds instead of 6.
  looking = setInterval(check, 1000 * (Number(new URLSearchParams(location.search).get('check')) || 6));
  awake = await stayAwake();

  return h('.stage', {},
    h('.stack', {}, h('.view', {}, video, state), verdict, caption, problem,
      h('.row', {}, h('button', { onclick: () => { location.hash = `#/dish/${dish.id}`; } }, 'Stop cooking'))),
    h('.panel', {}, now));
}

// ---------- routing ----------

async function render() {
  leave();
  leave = () => {};
  const [, page, id, action] = location.hash.split('/');
  const wanted = location.hash;
  try {
    const screen = await ({ record, dish: recipe, cook }[page] ?? home)(id, action);
    if (location.hash === wanted) app.replaceChildren(screen);
  } catch (e) {
    app.replaceChildren(h('p.notice.bad.narrow', { role: 'alert' }, e.message));
  }
}
addEventListener('hashchange', render);
render();
