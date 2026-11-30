# takestack

A local app for recording music in layers with video: record a part, record the next one while hearing the first in headphones, and export a split-screen video of all the takes.

Runs on a Mac laptop, using the built-in camera, built-in microphone and wired headphones. Everything stays on your computer.

**Status:** early. Projects, delay calibration, recording takes with video (over earlier ones), playing all tracks together in a video grid with mute, solo and volume, the timeline (move, trim, zoom, undo), importing audio files and export work.

## Setup

1. Install [uv](https://docs.astral.sh/uv/) and ffmpeg: `brew install uv ffmpeg`
2. Start the app: `uv run takestack`
3. Open <http://localhost:8000> (it has to be `localhost`: browsers only allow the camera and microphone there).

Projects are saved in `data/` next to the code. Use `--data <folder>` to keep them elsewhere and `--port` to change the port.

## Using it

1. **Calibrate first** (in Chrome). Open **Calibrate delay**, plug in wired headphones, hold one next to the microphone and press **Start**. This measures how late the laptop records what it plays, and every new take is shifted by that amount.
2. Create a project, set the tempo and the click (the metronome button turns it on and off, the knob next to it sets its volume, and the bars button turns the count-in on and off). To play along with a song or a click track, press the import button under the last track (or drop an MP3, WAV, M4A or FLAC file on the timeline): it becomes a new track.
3. Pick a track (or add one with **+** under the last track) and press **Record** (or **R**). With count-in on, you get one bar of clicks first; the other tracks play in your headphones from the playhead. Press **Stop** (or **Space**) when done.
   Playback starts one bar before the playhead (the pre-roll; change it in **Settings**), so you can come in in time; the camera preview counts the beats down, then shows **● REC** and the time.
   Recording on a track that already has something adds to it: put the playhead where you want to play (later on, or over a part to redo) and record. Only the stretch you record is replaced; the rest stays.
4. **Space** plays and pauses, **Enter** goes back to the start. **M** mutes a track, **S** solos it; the knob sets its volume (drag up or down, Shift for fine steps, double-click for 100%). Click the project name at the top to rename it. **Settings** holds the delay fine-tune.
   Drag a tile in the video grid onto another to swap their places (the export follows the grid).
5. On the timeline, click the ruler to move the playhead, drag a take to move it and drag its edges to trim it. Moves snap to beats; hold **Alt** for free positioning. Pinch on the trackpad (or ⌘-scroll) to zoom, scroll sideways to move along. **⌘Z** undoes, **⇧⌘Z** redoes.
6. **T** splits the selected track's take at the playhead. Click a piece to select it and press **Delete** to remove it. **Right-click a take** to split it at that point, delete a piece, join a piece with the next one, or restore the whole take. Each piece moves and trims on its own; the video follows the audio. (⌘T can't be used: Chrome keeps it for opening a tab.)
   **Shift+click** tracks or pieces to select several. Then **T** splits every selected track at the playhead, **Delete** removes every selected piece, dragging one selected piece moves them all, and **M**, **S** and volume change every selected track. A plain click selects one again.
7. **Drag on the ruler** to make a loop for practising; drag its edges or middle to change it. Click the loop (or press **L**) to turn it on and off; double-click it to remove it. With a loop on, **Enter** goes back to its start.
8. The **export** button (next to the gear) opens the export panel. **Export video** makes a 1080p MP4 with every audible track that has video in a grid and the mixed audio (the click is never included); **Export audio** makes the mix as a WAV. Tick **Separate tracks** to get one file per track instead, each with only its own sound and all as long as the project, for editing or mixing elsewhere. Files are saved in the project's `exports/` folder and offered for download.

**Use Chrome.** The app is made and tested for Chrome only. In other browsers recording is turned off (Firefox's recording delay drifts by several milliseconds) and the rest isn't tested.

Bluetooth headphones, USB audio devices and external cameras aren't supported: they add delay or run on their own clock.

## Project layout

```
takestack/      Python server: storage, API, background jobs, ffmpeg conversion, calibration
web/            The page: plain HTML, CSS and JavaScript modules, no build step
  js/views/     the pages; project.js and project/ are the project page
tests/          pytest tests for the server
e2e/            Playwright tests (Chrome, fake camera and microphone)
docs/           decisions.md (why things are the way they are), manual-tests.md (timing checks)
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
