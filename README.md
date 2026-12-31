# Andaaz

Learns a family dish by watching someone cook it, then coaches you through making it. ("Andaaz" is Hindi for cooking by feel.)

**Live app:** https://andaaz-rust.vercel.app

**Try the sample first:** it comes with a real recipe Gemini wrote from a news clip of an 84-year-old confectioner, and a video of someone else's sugar to "cook" with, so you don't need a kitchen.

## Run it

You need Node 22.9 or newer, Chrome, and a [Gemini API key](https://aistudio.google.com/apikey).

1. `npm install`
2. `cp .env.example .env`, then put your key in `.env`
3. `npm start` and open http://localhost:5180

To deploy on Vercel, import the repository and set `GEMINI_API_KEY` as an environment variable. Nothing else is needed.

## How it works

- **Record** (`gemini-live-1`): the browser talks straight to the Live API with a short-lived token. Gemini asks about what the camera can't show and saves notes. You can also upload a video.
- **Recipe** (`gemini-helium`): the browser uploads the video straight to the Gemini Files API. Gemini returns steps, quotes and timestamps as structured output, and the browser grabs a picture of each step's finish. The upload is deleted afterwards. You can correct any picture.
- **Cook** (`gemini-live-1` and `gemini-3.5-flash-lite`): Live watches your pan and speaks up without being asked. Every 6 seconds a second model compares your pan with the reference picture; two matching results in a row are passed to Live. Add `?check=3` before the `#` in the address to compare more often.

Dishes and videos are stored in your browser (IndexedDB). The server stores nothing: it holds the API key, builds the prompts (`lib/prompts.mjs`) and passes requests on (`lib/api.mjs`).

## Known limits

- The comparison can call food "too far" when your light is much warmer or dimmer than in the recording.
- On Gemini's free tier a busy day can use up the quota. If the comparison hits a limit it pauses, and Live keeps watching.
- On the free tier, Google may use what you send to improve its products.

## Test

`npm test` (needs `ffmpeg`) runs both halves in headless Chrome with a fake camera and a mock Gemini. It needs no key, and it doesn't prove the real API behaves the same way.

## Credits

- Sample dish: ["Doceira de Pinhel com 84 anos faz rebuçados de caramelo pelo método tradicional"](https://commons.wikimedia.org/wiki/File:Doceira_de_Pinhel_com_84_anos_faz_rebu%C3%A7ados_de_caramelo_pelo_m%C3%A9todo_tradicional.webm) by Agência Lusa, [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/), trimmed and re-encoded. Stills in `public/sample` come from it.
- Sample pan: ["Сахар1"](https://commons.wikimedia.org/wiki/File:%D0%A1%D0%B0%D1%85%D0%B0%D1%801.ogv) by Aniskov, [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/), re-encoded; `public/sample/pan.mp4` stays under that license.
- Neither the people filmed nor the authors are connected with this project.
- Built with [`@google/genai`](https://www.npmjs.com/package/@google/genai). Tests use `ws` and `puppeteer-core`. Written with help from Claude Code.
