import { GoogleGenAI } from '@google/genai';
import { checkPrompt, checkSchema, extractPrompt, recipeSchema } from './prompts.mjs';

export const models = {
  live: process.env.LIVE_MODEL || 'gemini-live-1',
  recipe: process.env.RECIPE_MODEL || 'gemini-helium',
  check: process.env.CHECK_MODEL || 'gemini-3.5-flash-lite',
};

const base = process.env.GEMINI_BASE_URL || 'https://generativelanguage.googleapis.com';
export const hasKey = () => Boolean(process.env.GEMINI_API_KEY);

let client;
const ai = () => (client ??= new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
  // The Live API only exists on v1beta; the SDK defaults to v1.
  httpOptions: { apiVersion: 'v1beta', baseUrl: base },
}));

const minutes = (n) => new Date(Date.now() + n * 60_000).toISOString();

/** A short-lived URL the browser can open directly, so the API key never leaves the server. */
export async function liveUrl() {
  const token = await ai().authTokens.create({
    config: { uses: 1, newSessionExpireTime: minutes(2), expireTime: minutes(90) },
  });
  return `${base.replace(/^http/, 'ws')}/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained?access_token=${encodeURIComponent(token.name)}`;
}

/** Opens an upload the browser can send the video to itself. The URL is good for one file and has no key in it. */
export async function startUpload(size, type, origin) {
  const res = await fetch(`${base}/upload/v1beta/files`, {
    method: 'POST',
    headers: {
      'x-goog-api-key': process.env.GEMINI_API_KEY,
      'x-goog-upload-protocol': 'resumable',
      'x-goog-upload-command': 'start',
      'x-goog-upload-header-content-length': String(size),
      'x-goog-upload-header-content-type': type,
      'content-type': 'application/json',
      // Gemini only lets a browser use the URL from the origin named when it was opened.
      ...(origin && { origin }),
    },
    body: JSON.stringify({ file: { display_name: 'cooking' } }),
  });
  const url = res.headers.get('x-goog-upload-url');
  if (!res.ok || !url) throw new Error((await res.text()) || 'Gemini did not accept the upload.');
  return url;
}

export async function fileState(name) {
  const { state } = await ai().files.get({ name });
  return { state };
}

const json = (schema) => ({ type: 'text', mime_type: 'application/json', schema });

function parse(interaction) {
  if (!interaction.output_text) throw new Error(`Gemini returned no text (status: ${interaction.status ?? 'unknown'}).`);
  return JSON.parse(interaction.output_text);
}

/** Runs in the background because it can outlast a web request. Poll finishRecipe with the id it returns. */
export async function startRecipe(dish, name) {
  const file = await ai().files.get({ name });
  const { id } = await ai().interactions.create({
    model: models.recipe,
    background: true, // needs store: true, so finishRecipe deletes it afterwards
    store: true,
    input: [
      { type: 'video', uri: file.uri, mime_type: file.mimeType, processing: 'auto' },
      { type: 'text', text: extractPrompt(dish) },
    ],
    generation_config: { thinking_level: 'medium' },
    response_format: json(recipeSchema),
  });
  return id;
}

/** The recipe, or null while Gemini is still working. */
export async function finishRecipe(id, name) {
  const interaction = await ai().interactions.get(id);
  if (interaction.status === 'in_progress') return null;
  // Someone's kitchen shouldn't sit in cloud storage longer than it has to.
  const forget = (what) => (e) => console.warn(`Could not delete the ${what}:`, e.message);
  await Promise.all([
    ai().files.delete({ name }).catch(forget('uploaded video')),
    ai().interactions.delete(id).catch(forget('stored request')),
  ]);
  return parse(interaction);
}

export async function compareFrames(dish, step, referenceBase64, nowBase64) {
  return parse(await ai().interactions.create({
    model: models.check,
    store: false,
    input: [
      { type: 'text', text: 'REFERENCE:' },
      { type: 'image', data: referenceBase64, mime_type: 'image/jpeg' },
      { type: 'text', text: 'NOW:' },
      { type: 'image', data: nowBase64, mime_type: 'image/jpeg' },
      { type: 'text', text: checkPrompt(dish, step) },
    ],
    generation_config: { thinking_level: 'low' },
    response_format: json(checkSchema),
    // A late answer describes a pan that has already changed, so don't retry or wait around.
  }, { retries: { strategy: 'none' }, timeout_ms: 15_000 }));
}
