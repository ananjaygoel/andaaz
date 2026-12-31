// A stand-in for the Gemini API, so the app can be tested without a key.
// It checks the shape of what we send, but it only knows what the docs say: passing here is not proof the real API agrees.
import http from 'node:http';
import { WebSocketServer } from 'ws';

const setupFields = new Set(['model', 'generationConfig', 'systemInstruction', 'tools', 'realtimeInputConfig', 'sessionResumption',
  'contextWindowCompression', 'inputAudioTranscription', 'outputAudioTranscription', 'proactivity']);

const recipe = {
  title: 'Test kheer', summary: 'Rice cooked slowly in milk.',
  ingredients: [
    { name: 'Rice (chawal)', amount: 'one small handful', estimate: '40 g', basis: 'said' },
    { name: 'Milk', amount: 'until it covers the pot', estimate: '1 l', basis: 'seen' },
  ],
  steps: [
    { title: 'Toast the rice', instruction: 'Stir the rice in ghee until pale gold.', in_their_words: 'Bas, itna hi', translation: 'Just this much', start: '00:00', end: '00:03', cue: { description: 'The rice is pale gold', sense: 'sight', frame: '00:02' }, watch_for: ['Browning the rice'] },
    // Out-of-range times on purpose: the server has to survive them.
    { title: 'Add the milk', instruction: 'Pour in the milk and simmer.', in_their_words: '', translation: '', start: '00:03', end: '99:00', cue: { description: 'It smells sweet <b>and nutty</b>', sense: 'smell', frame: '88:00' }, watch_for: [] },
  ],
  unknowns: ['How long to soak the rice'],
};

export async function mockGemini() {
  const seen = { setups: [], texts: [], toolResponses: [], audio: 0, frames: 0, requests: [], deleted: 0, forgotten: 0, uploadedBytes: 0, errors: [] };
  const sockets = new Set();
  let verdicts = [];
  let polls = 0;
  let uploadOrigin;
  const answer = (output) => ({ id: 'i1', status: 'completed', steps: [{ type: 'model_output', content: [{ type: 'text', text: JSON.stringify(output) }] }] });

  const server = http.createServer(async (req, res) => {
    const parts = [];
    for await (const p of req) parts.push(p);
    const raw = Buffer.concat(parts);
    const { pathname } = new URL(req.url, 'http://x');
    const reply = (data, headers = {}) => res.writeHead(200, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(data));
    const origin = `http://localhost:${server.address().port}`;
    const file = { name: 'files/abc', uri: `${origin}/v1beta/files/abc`, mimeType: 'video/mp4', state: 'ACTIVE' };
    if (pathname === '/v1beta/auth_tokens') return reply({ name: 'auth_tokens/mock' });
    if (pathname === '/upload/v1beta/files') uploadOrigin = req.headers.origin;
    if (pathname === '/upload/v1beta/files') return reply({}, { 'x-goog-upload-url': `${origin}/put` });
    if (pathname === '/put') {
      // The browser uploads here itself, so this has to allow other origins.
      const cors = uploadOrigin ? { 'access-control-allow-origin': uploadOrigin, 'access-control-allow-headers': '*' } : {};
      if (req.method === 'OPTIONS') return res.writeHead(200, cors).end();
      seen.uploadedBytes += raw.length;
      const final = String(req.headers['x-goog-upload-command']).includes('finalize');
      return reply({ file: { ...file, state: 'PROCESSING' } }, { ...cors, 'x-goog-upload-status': final ? 'final' : 'active' });
    }
    if (pathname === '/v1beta/files/abc') {
      if (req.method === 'DELETE') seen.deleted += 1;
      return reply(req.method === 'DELETE' ? {} : file);
    }
    if (pathname === '/v1beta/interactions') {
      const request = JSON.parse(raw);
      seen.requests.push(request);
      if (request.background) return reply({ id: 'job-1', status: 'in_progress', steps: [] });
      if (verdicts[0] === 'busy') {
        verdicts.shift();
        return res.writeHead(429, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { code: 429, message: 'Rate limit exceeded. Please retry in 2s.', status: 'RESOURCE_EXHAUSTED' } }));
      }
      return reply(answer(verdicts.shift() ?? { verdict: 'ready', difference: '' }));
    }
    if (pathname === '/v1beta/interactions/job-1') {
      if (req.method === 'DELETE') { seen.forgotten += 1; return reply({}); }
      polls += 1;
      return reply(polls % 2 ? { id: 'job-1', status: 'in_progress', steps: [] } : answer(recipe));
    }
    seen.errors.push(`${req.method} ${pathname}`);
    res.writeHead(404).end('{}');
  });

  const sine = Buffer.alloc(24_000); // half a second at 24 kHz
  for (let i = 0; i < 12_000; i++) sine.writeInt16LE(Math.sin(i / 9) * 6000, i * 2);

  new WebSocketServer({ server }).on('connection', (socket, req) => {
    sockets.add(socket);
    if (!req.url.includes('v1beta.GenerativeService.BidiGenerateContentConstrained?access_token=auth_tokens%2Fmock')) seen.errors.push(`Bad URL ${req.url}`);
    let ready = false;
    // The real API sends JSON in binary frames.
    const send = (m) => socket.send(Buffer.from(JSON.stringify(m)), { binary: true });
    socket.on('message', (data) => {
      const m = JSON.parse(data);
      if (!ready) {
        for (const key of Object.keys(m.setup)) if (!setupFields.has(key)) seen.errors.push(`Unknown setup field ${key}`);
        seen.setups.push(m.setup);
        ready = true;
        send({ setupComplete: {} });
        send({ sessionResumptionUpdate: { newHandle: 'handle-1', resumable: true } });
        return;
      }
      if (m.realtimeInput?.audio) seen.audio += 1;
      if (m.realtimeInput?.video) seen.frames += 1;
      if (m.toolResponse) seen.toolResponses.push(...m.toolResponse.functionResponses);
      if (m.realtimeInput?.text) {
        seen.texts.push(m.realtimeInput.text);
        send({ serverContent: { outputTranscription: { text: 'I am ' } } });
        send({ serverContent: { modelTurn: { parts: [{ inlineData: { data: sine.toString('base64'), mimeType: 'audio/pcm;rate=24000' } }] }, outputTranscription: { text: 'watching.' } } });
        send({ serverContent: { turnComplete: true } });
      }
    });
    socket.on('close', () => sockets.delete(socket));
  });

  await new Promise((r) => server.listen(0, r));
  return {
    seen,
    url: `http://localhost:${server.address().port}`,
    queueVerdicts: (list) => { verdicts = list; },
    callTool: (name, args) => { for (const s of sockets) s.send(JSON.stringify({ toolCall: { functionCalls: [{ id: `c-${name}`, name, args }] } })); },
    drop: () => { for (const s of sockets) s.terminate(); },
    goAway: () => { for (const s of sockets) s.send(JSON.stringify({ goAway: { timeLeft: '10s' } })); },
    close: () => { for (const s of sockets) s.terminate(); server.close(); },
  };
}
