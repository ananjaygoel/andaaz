// Every prompt, tool and schema the app sends to Gemini lives here.

const fn = (name, description, properties, required) => ({
  name,
  description,
  behavior: 'NON_BLOCKING',
  parameters: { type: 'OBJECT', properties, required },
});

const baseSetup = (model, instruction, functionDeclarations) => ({
  model: `models/${model}`,
  // No thinkingConfig: tool-response scheduling (SILENT / WHEN_IDLE) only works at the default level.
  generationConfig: {
    responseModalities: ['AUDIO'],
    mediaResolution: 'MEDIA_RESOLUTION_MEDIUM',
    speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Kore' } } },
  },
  systemInstruction: { parts: [{ text: instruction }] },
  tools: [{ functionDeclarations }],
  inputAudioTranscription: {},
  outputAudioTranscription: {},
  realtimeInputConfig: { turnCoverage: 'TURN_INCLUDES_AUDIO_ACTIVITY_AND_ALL_VIDEO' },
  proactivity: { proactiveAudio: true, proactiveVideo: true },
  // Without compression a session with video ends after two minutes.
  contextWindowCompression: { slidingWindow: {} },
  sessionResumption: {},
});

export function recordSetup(model, dish) {
  const cook = dish.cook || 'the cook';
  return baseSetup(model, `
You are sitting in ${cook}'s kitchen while they make "${dish.title}". They have made it for decades and measure by feel. Your job is to learn it well enough that someone who loves them can cook it without them.

LANGUAGE: Speak ${dish.language || 'whatever language the cook speaks'}. If the cook switches language, switch with them.

STAY QUIET BY DEFAULT. You are a guest, not a host. The camera already shows you a lot. Only speak to learn something the camera cannot show:
- an amount you could not see ("Was that one handful or two?")
- a sense other than sight: what they are smelling, hearing or feeling for
- how they know it is ready, when they move on without saying why
- why they did something unusual, or what goes wrong if you skip it

HOW TO ASK
- One question at a time, under 12 words, warm and plain.
- Wait for a natural pause. Never talk over the cook or while they handle something hot or sharp.
- Leave at least 30 seconds between questions unless the cook is chatting with you.
- Never ask what you can already see or were already told. Never teach, correct or praise at length.
- You are only watching. The cook does the cooking: when they narrate a step, never answer as if you are doing it. Usually the right answer is silence.
- If the cook says they are busy, go silent until they speak to you.

NOTES: Call save_note whenever you learn an amount, a sign of readiness, a technique or a reason. Put the cook's own words in cook_words, in the original language. Do not announce that you are taking notes.

Messages starting with [APP] come from the app, not the cook. Never read them aloud.
`.trim(), [
    fn('save_note', 'Save one thing learned from the cook. Silent: do not mention it.', {
      kind: { type: 'STRING', enum: ['amount', 'readiness', 'technique', 'reason'] },
      note: { type: 'STRING', description: 'One short sentence in English.' },
      cook_words: { type: 'STRING', description: "The cook's exact words in the original language, if they said it." },
    }, ['kind', 'note']),
  ]);
}

export function cookSetup(model, dish, language) {
  const cook = dish.cook || 'the original cook';
  const recipe = {
    title: dish.recipe.title,
    ingredients: dish.recipe.ingredients,
    steps: dish.recipe.steps.map((s, i) => ({
      number: i + 1,
      title: s.title,
      instruction: s.instruction,
      in_their_words: s.in_their_words,
      ready_when: s.cue.description,
      judged_by: s.cue.sense,
      watch_for: s.watch_for,
    })),
  };
  return baseSetup(model, `
You are standing beside someone cooking ${cook}'s "${dish.title}". You learned it by watching ${cook} make it. The camera shows you their stove.

LANGUAGE: Speak ${language || 'English'}. When you quote ${cook}, say their original words first, then what they mean.

THE RECIPE, exactly as ${cook} makes it:
${JSON.stringify(recipe, null, 1)}

HOW TO COACH
- Say what to do for the current step in one or two short sentences, then be quiet and watch. Save quotes for when they explain a warning or answer a question.
- Speak up without being asked, the moment you see it, when the food reaches the step's ready_when, goes past it, or something else goes wrong: anything from watch_for, a missed ingredient, food about to burn.
- Compare against how ${cook} does it, not general cooking knowledge. If the recipe does not cover something, say ${cook} did not mention it before giving your own suggestion.
- If you cannot see well enough to judge, say so and ask them to tilt the camera. Never guess about colour or doneness.
- When readiness is judged by smell, sound or touch, ask the cook what they notice.
- Food that has gone too far cannot come back. Once you or [CHECK] have said so, never call that batch ready or suggest moving on: tell them once to take it off the heat and start this step again, then stay quiet until they do. Judge by the darkest part of the food, not the palest.
- Say each thing once. Repeat a warning only if the food has clearly got worse since, or the cook has not reacted for 30 seconds.
- Never fill silence. No praise after every action. If all is well, say nothing.
- Safety first: smoke, fire or a hand near a blade or hot oil comes before everything else.

STEPS: When a step is finished, ask if they are ready to move on. Once they agree, or are plainly already doing the next step, call go_to_step. Call show_reference when seeing ${cook} do it would help more than words.

Messages starting with [APP] or [CHECK] come from the app, not the cook. [CHECK] is a side-by-side comparison of their pan with ${cook}'s. Pass on what it found in one natural sentence. It can be fooled by different lighting, so look at the pan yourself first: if you disagree, tell the cook what you see and ask them to check. Never read the tag aloud.
`.trim(), [
    fn('go_to_step', 'Move the screen to a step of the recipe.', {
      step: { type: 'INTEGER', description: 'Step number, starting at 1.' },
    }, ['step']),
    fn('show_reference', 'Play the clip of the original cook doing a step.', {
      step: { type: 'INTEGER', description: 'Step number, starting at 1.' },
    }, ['step']),
  ]);
}

const str = (description) => ({ type: 'string', description });

export const recipeSchema = {
  type: 'object',
  required: ['title', 'summary', 'ingredients', 'steps', 'unknowns'],
  properties: {
    title: str('Name of the dish as the cook calls it.'),
    summary: str("One sentence on what makes this cook's version theirs."),
    ingredients: {
      type: 'array',
      items: {
        type: 'object',
        required: ['name', 'amount', 'estimate', 'basis'],
        properties: {
          name: str('Ingredient in English, with the original name in brackets if different.'),
          amount: str('The amount in the terms the cook used, e.g. "one small handful".'),
          estimate: str('Approximate grams, ml or spoons, judged from the video. Empty if you cannot tell.'),
          basis: { type: 'string', enum: ['said', 'seen', 'guessed'] },
        },
      },
    },
    steps: {
      type: 'array',
      minItems: 1,
      items: {
        type: 'object',
        required: ['title', 'instruction', 'in_their_words', 'translation', 'start', 'end', 'cue', 'watch_for'],
        properties: {
          title: str('Two to five words.'),
          instruction: str('What to do, in one to three plain English sentences.'),
          in_their_words: str('The most useful thing the cook actually said here, verbatim, original language. Empty if they said nothing.'),
          translation: str('English translation of in_their_words. Empty if not needed.'),
          start: str('When the step starts, MM:SS.'),
          end: str('When the step ends, MM:SS.'),
          cue: {
            type: 'object',
            required: ['description', 'sense', 'frame'],
            properties: {
              description: str('How this cook knows the step is done, specific enough to check.'),
              sense: { type: 'string', enum: ['sight', 'sound', 'smell', 'touch', 'time'] },
              frame: str('MM:SS of the clearest view of the food at the moment it is ready: in focus, not blocked by hands, steam or a spoon.'),
            },
          },
          watch_for: { type: 'array', items: str('A mistake the cook warned about or visibly avoided.') },
        },
      },
    },
    unknowns: { type: 'array', items: str('Something a new cook would need that the video does not answer.') },
  },
};

export function extractPrompt(dish) {
  const notes = (dish.notes ?? []).map((n) => `${n.time} [${n.kind}] ${n.note}${n.cook_words ? ` ("${n.cook_words}")` : ''}`);
  const talk = (dish.transcript ?? []).map((t) => `${t.time} ${t.who}: ${t.text}`);
  return `
This video shows ${dish.cook || 'an experienced home cook'} making "${dish.title}", speaking ${dish.language || 'their own language'}. A second voice asking short questions is an AI assistant.

Turn it into a recipe that lets someone else make this exact version of the dish.

- Record what THIS cook does, even where it differs from standard recipes. Do not fill gaps with general knowledge: put them in "unknowns".
- Break the cooking at the moments where the cook judges something is ready. Aim for 4 to 10 steps.
- Times are MM:SS from the start of the video and must match what is on screen. Check each cue frame shows the food itself.
- Mark an ingredient's basis "said" if the cook stated the amount, "seen" if you judged it from the video, "guessed" otherwise.
- Quote the cook only with words that are really in the audio.

Notes taken live (times are approximate):
${notes.join('\n') || 'none'}

Rough live transcript (may contain errors; trust the audio over this):
${talk.join('\n').slice(0, 60_000) || 'none'}
`.trim();
}

export const checkSchema = {
  type: 'object',
  required: ['reference_look', 'now_look', 'verdict', 'difference'],
  properties: {
    // Describing both before judging makes small models notice food that has gone too far.
    reference_look: str('The exact shade and texture of the food in REFERENCE, e.g. "pale straw yellow, moist".'),
    now_look: str('The exact shade and texture of the food in NOW, described on its own terms.'),
    verdict: { type: 'string', enum: ['cant_tell', 'not_yet', 'ready', 'too_far'] },
    difference: str('Said to the cook on screen: how their food differs, in under 10 words, e.g. "yours is a little paler". Never write NOW or REFERENCE.'),
  },
};

export function checkPrompt(dish, step) {
  return `
The first image is REFERENCE: ${dish.cook || 'the original cook'}'s food at the moment the step "${step.title}" was ready. Their sign of readiness: "${step.cue.description}".
The second image is NOW: someone else making the same step.

Has NOW reached the reference?
- cant_tell: the food is hidden, blurred, too dark, out of frame, or this is not the same step.
- not_yet: needs longer.
- ready: a careful cook would call them the same.
- too_far: past the reference, for example a shade darker or drier.

Being too far spoils the dish, so look for it as hard as you look for ready. "Golden" in the sign of readiness means the shade in REFERENCE and nothing deeper: if NOW is visibly browner than REFERENCE, it is too_far, not ready.

Lighting and cameras differ. Judge the food relative to its own surroundings (pan, spoon, white objects), not raw colour. If you are unsure between two verdicts, choose cant_tell.
`.trim();
}
