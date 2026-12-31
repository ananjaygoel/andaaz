// Turns a saved recording into a recipe with a picture of each step's finish.
import { api } from './api.js';
import { snapshotBlob } from './live.js';
import { store } from './store.js';

const once = (target, good, ms, failure) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error(failure)), ms);
  target.addEventListener(good, () => { clearTimeout(timer); resolve(); }, { once: true });
  target.addEventListener('error', () => { clearTimeout(timer); reject(new Error(failure)); }, { once: true });
});

const unreadable = 'This browser can’t play this video. Try an MP4 file, or use Chrome.';

async function openVideo(url) {
  const video = Object.assign(document.createElement('video'), { muted: true, preload: 'auto', playsInline: true, src: url });
  await once(video, 'loadeddata', 30_000, unreadable);
  if (video.duration === Infinity) {
    // Browser recordings don't say how long they are until you seek past the end.
    video.currentTime = 1e7;
    await once(video, 'seeked', 60_000, unreadable);
  }
  return video;
}

/** Pictures of a video at the given times, as JPEG blobs. */
export async function grabFrames(url, times) {
  const video = await openVideo(url);
  const pictures = [];
  for (const time of times) {
    video.currentTime = Math.min(time, Math.max(0, video.duration - 0.1));
    await once(video, 'seeked', 30_000, unreadable);
    pictures.push(await snapshotBlob(video));
  }
  video.removeAttribute('src');
  video.load();
  return pictures;
}

/** Straight from the browser to Gemini: our server never handles the video. */
const upload = (url, blob, onProgress) => new Promise((resolve, reject) => {
  const request = new XMLHttpRequest();
  request.open('POST', url);
  request.setRequestHeader('X-Goog-Upload-Command', 'upload, finalize');
  request.setRequestHeader('X-Goog-Upload-Offset', '0');
  request.responseType = 'json';
  request.upload.onprogress = (e) => onProgress(e.loaded / blob.size);
  request.onload = () => (request.status === 200 && request.response?.file ? resolve(request.response.file) : reject(new Error('Gemini didn’t accept the video.')));
  request.onerror = () => reject(new Error('The upload was interrupted. Check your connection and try again.'));
  request.send(blob);
});

export async function writeRecipe(dish, onStage) {
  onStage('Reading the video…');
  const blob = await store.video(dish);
  const url = URL.createObjectURL(blob);
  try {
    const video = await openVideo(url);
    const length = video.duration;
    const { url: target } = await api('upload', { size: blob.size, type: blob.type });
    const file = await upload(target, blob, (part) => onStage(`Sending the video to Gemini: ${Math.round(part * 100)}%.`));
    onStage('Gemini is getting the video ready.');
    for (const giveUp = Date.now() + 10 * 60_000; ;) {
      const { state } = await api('file', { name: file.name });
      if (state === 'ACTIVE') break;
      if (state === 'FAILED') throw new Error('Gemini couldn’t read this video.');
      if (Date.now() > giveUp) throw new Error('Gemini took too long to get the video ready.');
      await new Promise((r) => setTimeout(r, 2000));
    }
    onStage('Gemini is watching it back and writing the recipe. This takes a minute or more.');
    const { title, cook, language, notes, transcript } = dish;
    const { id } = await api('recipe', { dish: { title, cook, language, notes, transcript }, name: file.name });
    let recipe = null;
    for (const giveUp = Date.now() + 15 * 60_000; !recipe;) {
      if (Date.now() > giveUp) throw new Error('Gemini took too long to write the recipe.');
      await new Promise((r) => setTimeout(r, 3000));
      ({ recipe } = await api('recipeResult', { id, name: file.name, length }));
    }
    onStage('Saving a picture of each step.');
    const pictures = await grabFrames(url, recipe.steps.map((s) => s.cue.frame));
    recipe.steps.forEach((step, i) => { step.cue.image = pictures[i]; });
    await store.save(Object.assign(dish, { recipe, length }));
  } finally { URL.revokeObjectURL(url); }
}
