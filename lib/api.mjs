// The whole backend. It stores nothing: recordings and recipes live in the visitor's browser.
import { compareFrames, fileState, finishRecipe, hasKey, liveUrl, models, startRecipe, startUpload } from './gemini.mjs';
import { cookSetup, recordSetup } from './prompts.mjs';
import { clamp, parseTime } from './time.mjs';

class Refused extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

/** Best effort: each server instance counts on its own. The free tier's own limits are the real ceiling. */
const hits = new Map();
function limit(who, what, max, minutes) {
  const now = Date.now();
  if (hits.size > 5000) hits.clear();
  const key = `${what} ${who}`;
  const recent = (hits.get(key) ?? []).filter((t) => now - t < minutes * 60_000);
  if (recent.length >= max) throw new Refused(429, 'You’ve used this a lot in a short time. Wait a few minutes and try again.');
  hits.set(key, [...recent, now]);
}

const text = (value, max) => String(value ?? '').trim().slice(0, max);
const list = (value, max) => (Array.isArray(value) ? value.slice(0, max) : []);

/** Everything the browser sends ends up in a prompt, so take only the fields we expect, at sensible sizes. */
function dishFrom(input) {
  const dish = { title: text(input?.title, 120), cook: text(input?.cook, 120), language: text(input?.language, 120) };
  if (!dish.title) throw new Refused(400, 'Give the dish a name.');
  dish.notes = list(input.notes, 200).map((n) => ({ time: text(n.time, 10), kind: text(n.kind, 20), note: text(n.note, 300), cook_words: text(n.cook_words, 300) }));
  dish.transcript = list(input.transcript, 2000).map((t) => ({ time: text(t.time, 10), who: t.who === 'gemini' ? 'gemini' : 'cook', text: text(t.text, 1000) }));
  if (input.recipe) {
    dish.recipe = {
      title: text(input.recipe.title, 120),
      ingredients: list(input.recipe.ingredients, 60).map((i) => ({ name: text(i.name, 100), amount: text(i.amount, 200), estimate: text(i.estimate, 100), basis: text(i.basis, 10) })),
      steps: list(input.recipe.steps, 30).map(stepFrom),
    };
    if (!dish.recipe.steps.length) throw new Refused(400, 'This recipe has no steps.');
  }
  return dish;
}

const stepFrom = (s) => ({
  title: text(s?.title, 120), instruction: text(s?.instruction, 1000), in_their_words: text(s?.in_their_words, 500),
  cue: { description: text(s?.cue?.description, 400), sense: text(s?.cue?.sense, 10) },
  watch_for: list(s?.watch_for, 10).map((w) => text(w, 300)),
});

/** Models drift on timestamps, so force them into the video's range and into order. */
function tidyTimes(recipe, length) {
  const last = Math.max(0, length - 0.2);
  for (const step of recipe.steps) {
    step.start = clamp(parseTime(step.start) ?? 0, 0, last);
    step.end = clamp(parseTime(step.end) ?? last, Math.min(step.start + 1, last), last);
    step.cue.frame = clamp(parseTime(step.cue.frame) ?? step.end, 0, last);
  }
  return recipe;
}

const image = (value) => {
  if (typeof value !== 'string' || !/^[A-Za-z0-9+/=]{100,1500000}$/.test(value)) throw new Refused(400, 'No picture to compare.');
  return value;
};

const actions = {
  status: () => ({ hasKey: hasKey(), models }),

  async live({ mode, dish, language }, who) {
    limit(who, 'live', 12, 10);
    const clean = dishFrom(dish);
    if (mode === 'cook' && !clean.recipe) throw new Refused(400, 'This dish has no recipe yet.');
    const setup = mode === 'cook' ? cookSetup(models.live, clean, text(language, 40)) : recordSetup(models.live, clean);
    return { url: await liveUrl(), setup };
  },

  async upload({ size, type }, who, origin) {
    limit(who, 'upload', 6, 60);
    if (!/^video\/[\w.+-]{1,30}$/.test(type)) throw new Refused(400, 'That file isn’t a video.');
    if (!(size > 0 && size <= 1 << 30)) throw new Refused(400, 'Videos can be up to 1 GB.');
    return { url: await startUpload(size, type, origin) };
  },

  file: ({ name }) => fileState(fileName(name)),

  async recipe({ dish, name }, who) {
    limit(who, 'recipe', 6, 60);
    return { id: await startRecipe(dishFrom(dish), fileName(name)) };
  },

  async recipeResult({ id, name, length }) {
    if (typeof id !== 'string' || !/^[\w-]{1,200}$/.test(id)) throw new Refused(400, 'Unknown recipe.');
    if (!(length > 0)) throw new Refused(400, 'This video has no length.');
    const recipe = await finishRecipe(id, fileName(name));
    return { recipe: recipe && tidyTimes(recipe, length) };
  },

  async check({ dish, step, reference, frame }, who) {
    limit(who, 'check', 150, 10);
    try {
      return await compareFrames(dishFrom({ title: dish?.title, cook: dish?.cook }), stepFrom(step), image(reference), image(frame));
    } catch (e) {
      // Busy or over the rate limit: the live conversation carries on, so tell the page when to look again.
      if (e instanceof Refused || (e.status !== 429 && e.status !== 503)) throw e;
      return { busy: Number(/retry in (\d+)/i.exec(e.message)?.[1]) || 15 };
    }
  },
};

const fileName = (name) => {
  if (!/^files\/[a-z0-9-]{1,60}$/.test(name)) throw new Refused(400, 'Unknown upload.');
  return name;
};

/** The Gemini SDK puts the whole JSON error body in .message; dig out the sentence meant for people. */
function plain(message) {
  try { return JSON.parse(message.slice(message.indexOf('{'))).error.message || message; } catch { return message; }
}

/** @param {Request} request A POST with {do: action, ...}. */
export async function handle(request) {
  let input = {};
  try {
    const site = request.headers.get('sec-fetch-site');
    if (site && site !== 'same-origin') throw new Refused(403, 'This only works from the app itself.');
    try { input = await request.json(); } catch { throw new Refused(400, 'Expected JSON.'); }
    const action = Object.hasOwn(actions, input.do) && actions[input.do];
    if (!action) throw new Refused(404, 'Not found.');
    if (input.do !== 'status' && !hasKey()) throw new Refused(503, 'No Gemini API key. Add GEMINI_API_KEY to the .env file and restart.');
    const who = request.headers.get('x-forwarded-for')?.split(',')[0].trim() || 'local';
    return Response.json(await action(input, who, request.headers.get('origin')), { headers: { 'cache-control': 'no-store' } });
  } catch (e) {
    if (!(e instanceof Refused)) console.error(`${input.do}:`, e.message);
    return Response.json({ error: plain(e.message) }, { status: e instanceof Refused ? e.status : 502 });
  }
}
