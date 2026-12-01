# takestack

A local app for recording music in layers with video: record a part, record the next one while hearing the first in headphones, and export a split-screen video of all the takes. It runs on a Mac and everything stays on your computer.

## What it does

- Record takes with the camera, over earlier ones, with a click, count-in and pre-roll.
- Record round a loop: each time round becomes a take of the track to choose from.
- Edit on a timeline: move, trim, split and join pieces, also across tracks; copy and paste; undo, also after a reload.
- Play everything together in a video grid, with mute, solo, volume and the click.
- Import audio files (MP3, WAV, M4A, FLAC) as tracks to play along with.
- Export a 1080p video of the grid, or the mix as WAV; the whole project or only the loop; together or one file per track.

Press **?** in a project to see the keys and gestures.

## Setup

1. Install [uv](https://docs.astral.sh/uv/) and ffmpeg: `brew install uv ffmpeg`
2. Start the app: `uv run takestack`
3. Open <http://localhost:8000> in **Chrome** (it has to be `localhost`: browsers only allow the camera and microphone there). Recording only works in Chrome.

Projects are saved in `data/` next to the code. Use `--data <folder>` to keep them elsewhere and `--port` to change the port.

## Devices

Use the built-in microphone or a USB sound interface (such as a Focusrite Scarlett), and wired headphones. Bluetooth headphones and the iPhone microphone aren't supported: they add a delay that changes. Choose the input, its channel and the output in a project's Settings.

**Calibrate first:** open **Calibrate delay** from the start page, choose your devices, hold a headphone next to the microphone and press **Start**. New takes are shifted by the measured delay. Each pair of input and output keeps its own calibration.

## Project layout

```
takestack/      Python server: storage, API, background jobs, ffmpeg conversion, calibration
web/            The page: plain HTML, CSS and JavaScript modules, no build step
tests/          pytest tests for the server
e2e/            Playwright tests (Chrome, fake camera and microphone)
docs/           decisions.md (why things are the way they are), TODO.md (what's left, what to check by hand), manual-tests.md (timing checks)
```

## Development

```
uv run pytest                 # Python tests
uv run ruff check . && uv run ruff format --check .
npm ci                        # once: development tools for the web code
npm test                      # JavaScript unit tests
npm run lint && npm run format:check
npx playwright install chromium   # once
npm run test:e2e              # browser tests
```
