// Records a dish and cooks it in a real Chrome with a fake camera, against the mock Gemini.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import puppeteer from 'puppeteer-core';
import { mockGemini } from './mock-gemini.mjs';

const chrome = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const tmp = mkdtempSync(path.join(tmpdir(), 'andaaz-'));
const shots = process.env.SHOTS;
const port = 5199;
const gemini = await mockGemini();
const { seen } = gemini;
const camera = path.join(tmp, 'camera.mjpeg');
execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=15:duration=4', '-q:v', '5', camera]);

const app = spawn(process.execPath, ['server.mjs'], {
  cwd: path.join(import.meta.dirname, '..'),
  env: { ...process.env, PORT: port, GEMINI_API_KEY: 'test', GEMINI_BASE_URL: gemini.url },
  stdio: ['ignore', 'pipe', 'inherit'],
});
await new Promise((resolve, reject) => { app.stdout.once('data', resolve); app.once('exit', () => reject(new Error('The app did not start.'))); });

const browser = await puppeteer.launch({
  executablePath: chrome,
  args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', `--use-file-for-fake-video-capture=${camera}`, '--autoplay-policy=no-user-gesture-required', '--mute-audio'],
  defaultViewport: { width: 1280, height: 800 },
});

const until = async (what, test, ms = 15_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await test()) return; await new Promise((r) => setTimeout(r, 100)); }
  throw new Error(`Timed out waiting for: ${what}`);
};
const step = (name) => console.log(`ok  ${name}`);

try {
  const page = await browser.newPage();
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && pageErrors.push(m.text()));
  const body = () => page.evaluate(() => document.body.innerText);
  const has = (t) => until(`"${t}" on screen`, async () => (await body()).includes(t));
  const press = (t) => page.evaluate((label) => {
    const el = [...document.querySelectorAll('button, a')].find((b) => b.textContent === label);
    if (!el) throw new Error(`No button "${label}"`);
    el.click();
  }, t);
  const shot = async (name) => shots && page.screenshot({ path: path.join(shots, `${name}.png`) });

  await page.goto(`http://localhost:${port}/`);
  await has('Record a dish');
  await shot('1-home');
  await press('Record a dish');
  await page.waitForSelector('input[placeholder=Kheer]');
  await page.type('input[placeholder=Kheer]', 'Kheer');
  await page.type('input[placeholder=Nani]', 'Nani');
  await shot('2-form');
  await press('Start cooking');
  await has('Gemini is watching');
  await until('mic audio and frames', () => seen.audio > 10 && seen.frames >= 2);
  gemini.callTool('save_note', { kind: 'amount', note: 'One small handful of rice.', cook_words: 'Ek chhoti mutthi' });
  await has('One small handful of rice.');
  await until('the note is acknowledged silently', () => seen.toolResponses.some((r) => r.name === 'save_note' && r.scheduling === 'SILENT'));
  await has('I am watching.');
  await shot('3-recording');
  step('records with live notes and captions');

  gemini.drop();
  await until('session resumed after a drop', () => seen.setups.at(-1).sessionResumption.handle === 'handle-1');
  await has('Gemini is watching');
  const before = seen.frames;
  await until('frames flow again', () => seen.frames > before);
  gemini.goAway();
  await until('moved to a new connection on goAway', () => seen.setups.length === 3);
  await has('Gemini is watching');
  step('survives a dropped connection and goAway');

  await new Promise((r) => setTimeout(r, 1500));
  await press('Finish recording');
  await has('Bas, itna hi');
  const saved = () => page.evaluate(async () => (await import('/store.js')).store.get(location.hash.split('/')[2]));
  const dish = await saved();
  assert.ok(dish.length > 4 && dish.length < 60, `video is ${dish.length}s long`);
  assert.ok(dish.recipe.steps[1].cue.frame <= dish.length, 'bad timestamps are pulled into range');
  assert.equal(dish.notes[0].cook_words, 'Ek chhoti mutthi');
  assert.ok(seen.uploadedBytes > 10_000);
  await until('uploaded video and stored request deleted', () => seen.deleted === 1 && seen.forgotten === 1);
  assert.match(seen.requests[0].input[1].text, /One small handful of rice/);
  assert.ok((await body()).includes('<b>and nutty</b>'), 'model text is shown as text, not HTML');
  const sound = await page.evaluate(async (id) => {
    const { store } = await import('/store.js');
    const blob = await store.video(await store.get(id));
    return (await new AudioContext().decodeAudioData(await blob.arrayBuffer())).duration;
  }, dish.id);
  assert.ok(sound > 4, `sound is ${sound}s long`);
  await until('step pictures', () => page.evaluate(() => [...document.images].every((i) => i.naturalWidth > 0)));
  await shot('4-recipe');
  step('turns the recording into a recipe with pictures');

  await press('Watch or change picture');
  await until('clip loaded', () => page.evaluate(() => document.querySelector('dialog video').readyState >= 2));
  await page.evaluate(() => { document.querySelector('dialog video').currentTime = 1; });
  await until('seeked', () => page.evaluate(() => !document.querySelector('dialog video').seeking));
  await press('Use this moment');
  await until('picture replaced', async () => (await saved()).recipe.steps[0].cue.frame === 1);
  step('lets you correct a reference picture');

  seen.texts.length = 0;
  const checksBefore = seen.requests.length;
  gemini.queueVerdicts(['busy', { verdict: 'not_yet', difference: 'yours is paler' }, { verdict: 'ready', difference: '' }, { verdict: 'ready', difference: '' }, { verdict: 'ready', difference: '' }]);
  await page.goto(`http://localhost:${port}/?check=1#/cook/${dish.id}`);
  await has('Prop your camera up');
  await press('Start cooking');
  await has('Step 1 of 2');
  await has('Pan comparison is paused');
  await has('Not there yet: yours is paler');
  await shot('5-cooking');
  await until('spoken up once the pan matches', () => seen.texts.some((t) => t.startsWith('[CHECK]')), 30_000);
  assert.equal(seen.requests.length - checksBefore, 4, 'waits for two matching looks before speaking');
  await has('Matches theirs');
  assert.ok(!(await body()).includes('watching.I am'), 'each reply gets its own caption');
  await shot('6-match');
  await until('a fourth look', () => seen.requests.length - checksBefore >= 5);
  assert.equal(seen.texts.filter((t) => t.startsWith('[CHECK]')).length, 1, 'says it only once');
  step('compares pans and speaks up once');

  gemini.callTool('go_to_step', { step: 2 });
  await has('Step 2 of 2');
  gemini.callTool('go_to_step', { step: 9 });
  await until('a bad step number is refused', () => seen.toolResponses.some((r) => r.response.error?.includes('Steps go from 1 to 2')));
  gemini.callTool('show_reference', { step: 2 });
  await until('the reference clip plays', () => page.evaluate(() => document.querySelector('.hers video')?.currentTime > 0));
  await press('Back');
  await has('Step 1 of 2');
  await until('Gemini told about the tap', () => seen.texts.some((t) => t.includes('tapped to step 1')));
  step('moves between steps by voice and by tap');

  await page.setViewport({ width: 390, height: 844 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'no sideways scroll on a phone');
  await shot('7-phone');
  await press('Stop cooking');
  await has('Ingredients');

  const clip = path.join(tmp, 'clip.mp4');
  execFileSync('ffmpeg', ['-loglevel', 'error', '-i', camera, '-pix_fmt', 'yuv420p', clip]);
  const setups = seen.setups.length;
  await press('Cook this with Gemini');
  await has('Test with a video file');
  const frames = seen.frames;
  await (await page.$('input[type=file]')).uploadFile(clip);
  await has('Step 1 of 2');
  await until('frames from the file', () => seen.frames > frames && seen.setups.length === setups + 1);
  await press('Stop cooking');
  await has('Ingredients');
  await page.goto(`http://localhost:${port}/#/record`);
  await page.waitForSelector('input[placeholder=Kheer]');
  await page.type('input[placeholder=Kheer]', 'Old video');
  await (await page.$('input[type=file]')).uploadFile(clip);
  await has('Cook this with Gemini');
  await until('uploaded video deleted', () => seen.deleted === 2);
  step('works from existing video files');

  assert.deepEqual(seen.errors, []);
  assert.deepEqual(pageErrors, []);
  step('no page errors or unknown requests');
} catch (e) {
  if (shots) await (await browser.pages()).at(-1)?.screenshot({ path: path.join(shots, 'failure.png') }).catch(() => {});
  console.error('FAILED', e.message, '\nmock saw:', JSON.stringify({ ...seen, setups: seen.setups.length, requests: seen.requests.length }));
  process.exitCode = 1;
} finally {
  await browser.close();
  app.kill();
  gemini.close();
  rmSync(tmp, { recursive: true, force: true });
}
