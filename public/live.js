// One Gemini Live conversation: mic and camera out, voice, captions and tool calls back.

const toBase64 = (buffer) => {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
};

function draw(video, width) {
  const canvas = document.createElement('canvas');
  canvas.width = Math.min(width, video.videoWidth);
  canvas.height = Math.round((canvas.width * video.videoHeight) / video.videoWidth);
  canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
  return canvas;
}

/** The current video frame as base64 JPEG, or null if there is no picture yet. */
export function snapshot(video, width = 768) {
  return video.videoWidth ? draw(video, width).toDataURL('image/jpeg', 0.8).split(',')[1] : null;
}

/** The current video frame as a JPEG blob. */
export const snapshotBlob = (video, width = 768) => new Promise((resolve) => { draw(video, width).toBlob(resolve, 'image/jpeg', 0.85); });

export class Live extends EventTarget {
  /**
   * @param {object} o
   * @param {() => Promise<{url: string, setup: object}>} o.session asks our server for a fresh session
   * @param {HTMLVideoElement} o.video where frames come from
   * @param {MediaStream} o.mic
   * @param {Record<string, (args: object) => {response: object, scheduling: string}>} o.tools
   * @param {() => string} [o.recap] context to send if a dropped session can't be resumed
   */
  constructor(o) {
    super();
    Object.assign(this, o);
    this.playing = new Set();
    this.playhead = 0;
    this.closed = false;
    this.ready = false;
    this.failures = 0;
  }

  emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }

  async start() {
    this.audio = new AudioContext({ latencyHint: 'interactive' });
    await this.audio.resume();
    await this.audio.audioWorklet.addModule('/mic-worklet.js');
    this.voice = this.audio.createGain();
    this.voice.connect(this.audio.destination);

    this.micNode = this.audio.createMediaStreamSource(this.mic);
    const worklet = new AudioWorkletNode(this.audio, 'mic', { numberOfOutputs: 0, channelCount: 1, channelCountMode: 'explicit' });
    worklet.port.onmessage = ({ data }) => this.send({
      realtimeInput: { audio: { data: toBase64(data), mimeType: 'audio/pcm;rate=16000' } },
    });
    this.micNode.connect(worklet);

    await this.connect();
    this.frames = setInterval(() => {
      const data = snapshot(this.video);
      if (data) this.send({ realtimeInput: { video: { data, mimeType: 'image/jpeg' } } });
    }, 1000);
  }

  /** Mic plus Gemini's voice, so the saved video has both halves of the conversation. */
  mixedAudio() {
    const mix = this.audio.createMediaStreamDestination();
    this.micNode.connect(mix);
    this.voice.connect(mix);
    return mix.stream.getAudioTracks()[0];
  }

  async connect() {
    const resuming = Boolean(this.handle && this.session_);
    if (!resuming) this.session_ = await this.session();
    if (this.closed) return;
    const setup = { ...this.session_.setup, sessionResumption: resuming ? { handle: this.handle } : {} };
    const socket = new WebSocket(this.session_.url);
    socket.binaryType = 'arraybuffer';
    this.socket = socket;
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { reject(new Error('Gemini did not answer in time.')); socket.close(); }, 15_000);
      socket.onopen = () => socket.send(JSON.stringify({ setup }));
      socket.onmessage = ({ data }) => {
        const message = JSON.parse(typeof data === 'string' ? data : new TextDecoder().decode(data));
        if (message.setupComplete) {
          clearTimeout(timer);
          this.ready = true;
          this.emit('state', 'live');
          if (!resuming && this.started && this.recap) this.tell(this.recap());
          this.started = true;
          resolve();
        }
        this.receive(message);
      };
      socket.onclose = ({ code, reason }) => {
        clearTimeout(timer);
        const why = new Error(reason || `The connection to Gemini closed (code ${code}).`);
        reject(why);
        if (this.socket !== socket) return; // already replaced
        const wasReady = this.ready;
        this.ready = false;
        if (!this.closed && wasReady) this.reconnect(why);
      };
    });
  }

  async reconnect(why) {
    this.emit('state', 'reconnecting');
    this.silence();
    while (!this.closed) {
      this.failures += 1;
      if (this.failures > 5) {
        this.emit('state', 'lost');
        this.emit('problem', why);
        return;
      }
      // A resumption handle that failed twice is not going to start working.
      if (this.failures > 2) this.handle = null;
      await new Promise((r) => setTimeout(r, 400 * 2 ** (this.failures - 1)));
      if (this.closed) return;
      try { await this.connect(); return; } catch (e) { why = e; }
    }
  }

  send(message) {
    if (this.ready && this.socket.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(message));
  }

  /** Say something to Gemini as the app, not as the person in the kitchen. */
  tell(text) { this.send({ realtimeInput: { text } }); }

  receive(message) {
    const { serverContent: content, toolCall, goAway, sessionResumptionUpdate: resume } = message;
    if (resume?.resumable && resume.newHandle) this.handle = resume.newHandle;
    if (content) {
      this.failures = 0; // it's really talking to us again
      if (content.interrupted) this.silence();
      for (const part of content.modelTurn?.parts ?? []) if (part.inlineData?.data) this.play(part.inlineData.data);
      if (content.inputTranscription?.text) this.emit('caption', { who: 'cook', text: content.inputTranscription.text });
      if (content.outputTranscription?.text) this.emit('caption', { who: 'gemini', text: content.outputTranscription.text });
      if (content.turnComplete) this.emit('turn');
    }
    if (toolCall) {
      const functionResponses = (toolCall.functionCalls ?? []).map(({ id, name, args }) => {
        let result;
        try {
          result = this.tools[name]?.(args ?? {}) ?? { response: { error: `Unknown tool ${name}` }, scheduling: 'SILENT' };
        } catch (e) {
          result = { response: { error: e.message }, scheduling: 'SILENT' };
        }
        return { id, name, ...result };
      });
      this.send({ toolResponse: { functionResponses } });
    }
    if (goAway && !this.closed && !this.leaving) {
      // The server ends every connection after about an hour. Move to a new one before it does.
      this.leaving = true;
      const old = this.socket;
      this.ready = false;
      this.socket = null;
      old.close(1000);
      this.reconnect(new Error('Gemini ended the session.')).finally(() => { this.leaving = false; });
    }
  }

  play(base64) {
    const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
    const pcm = new Int16Array(bytes.buffer, 0, bytes.length >> 1);
    if (!pcm.length) return;
    const buffer = this.audio.createBuffer(1, pcm.length, 24_000);
    const channel = buffer.getChannelData(0);
    for (let i = 0; i < pcm.length; i++) channel[i] = pcm[i] / 32768;
    const node = this.audio.createBufferSource();
    node.buffer = buffer;
    node.connect(this.voice);
    this.playhead = Math.max(this.playhead, this.audio.currentTime + 0.05);
    node.start(this.playhead);
    this.playhead += buffer.duration;
    this.playing.add(node);
    this.emit('speaking', true);
    node.onended = () => {
      this.playing.delete(node);
      if (!this.playing.size) this.emit('speaking', false);
    };
  }

  silence() {
    for (const node of this.playing) node.stop();
    this.playing.clear();
    this.playhead = 0;
    this.emit('speaking', false);
  }

  stop() {
    if (this.closed) return;
    this.closed = true;
    this.ready = false;
    clearInterval(this.frames);
    this.silence();
    this.socket?.close(1000);
    this.audio?.close();
  }
}
