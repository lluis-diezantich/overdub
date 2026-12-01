# To do

Ideas and known gaps, not yet planned. ⚠️ marks bugs or gaps in what already exists.

Suggested next: the checks on the laptop, with the Focusrite too.

## Code

Nothing left; see Done.

## Behaviour

Nothing left; see Done.

## Features

Nothing left; see Done.

## Checks

To try by hand on the laptop; the browser tests use fake devices and can't hear.

- **Focusrite Scarlett:**
  1. In Calibrate, choose the Scarlett as input and output, calibrate with headphones on the Scarlett (one earcup by the mic), and save. The delay should be steady, and different from the built-in one.
  2. In a project, choose the Scarlett in Settings: no device warning except, with Monitor on, the note about its own monitoring.
  3. Plug the mic into input 2 and choose "2 only": the level meter moves and the take has sound.
  4. Record over an earlier take: the new take should sit in time with it.
  5. Unplug the Scarlett: the menus fall back to the macOS devices without errors.
- **A take finishing converting while playing:** import an audio file of a minute or two and press Play while it says "Converting…"; when it's ready, it starts playing without pressing Stop and Play.
- **Restarting after a change:** switch takes or split a piece while playing: no repeated sliver of sound, and stopping doesn't click.
- **Typing and knobs while a take converts:** typing a track name or turning a knob isn't interrupted.
- **Leaving mid-recording:** press ← Projects while recording: the take is kept and has its last second.
- **Leaving while the camera starts:** open a project and go back at once: the camera light goes off.
- **Monitor delay:** with wired headphones, how late hearing yourself feels.
- **From the spec:** no drift over a 5-minute take (criterion 3), and the export playing in QuickTime (criterion 6).

## Done

- ⚠️ **Takes per track were limited** to 100 (and 64 pieces per take), so a track recorded on many times would stop saving. Now 1,000 of each, and saving reads each take once.
- ⚠️ **A recording could be lost** if the tab crashed or closed before the upload finished. Recordings now stream to the server while they're made, and the server finishes abandoned ones (D32). Takes are no longer limited to about 30 minutes.
- **The page redrew about 60 times a second when idle.** It now draws only while playing, recording or dragging, and once after a change.
- **Leftovers removed:** the Take menu for old projects, Firefox calibration paths and diagnostics, per-browser calibration (D33).
- **Browser tests share their helpers** (`e2e/helpers.mjs`: open the timeline, wait for a save, Shift+click, drag) and check the server right after each save instead of polling. The remaining fixed waits are for recording or playing for a set time.
- **Export speed checked, nothing to change:** on an M4, re-encoding 30 s of 1080p took 4.5 s with the software encoder (libx264, medium, 31 MB) and 4.9 s with the hardware one (h264_videotoolbox, 42 MB). The software encoder already runs at 6–7× real time; its "veryfast" setting would halve that at slightly lower quality per megabyte.
- **Video grid memory:** a tile now only keeps loaded the recording it shows and the next one due within 3 s; the others are unloaded until needed.
- **Pieces have ids** (D34) instead of being recognised by their start, offset and length.
- **The project page is split up:** `views/project.js` (shared state, transport, selection, keys, about 330 lines) with `views/project/` for the title bar, track list, editing actions and recording, and `takes.js` for the take bookkeeping, with unit tests.
- **Pre-roll** when recording (D35), a **count and REC badge** on the camera preview (D36), and **grid order** by dragging tiles (D37).
- **Monitor:** hear yourself in the headphones (D38): a headphones button and volume knob next to the click.
- **Alternative takes by recording round the loop** (D39): one take each time round, picked with ‹ › in the track head.
- ⚠️ **Bugs from the code review of 2026-12-01, fixed:** stopping during the pre-roll broke saving (now such a recording isn't placed); a long loop recording made too many takes (the last 50 times round are kept); a recording finished twice was placed twice; separate-track exports with the same track name overwrote each other; R pressed twice started two recordings; Stop hung if the camera or microphone went away; undo after a "changed in another window" reload overwrote the other window; a deleted track stayed selected; deleting a take could bring back a hidden recording, and jumped to the last version; the loop's playback stopped in a background tab; Monitor kept playing after the headphones were unplugged, and said "on" when nothing played; the track list redrew every second while a take converted; Cmd+Z in a text field undid the project, and Enter on a button went to the start; a take that finished converting while playing stayed silent; calibration's "Try again" skipped the device check; the playhead didn't go back to the loop's start after a loop recording; a failed import left an empty track. Also: one "has its own media" check, no unused metronome option, take lengths read once in place_take.
- **Rest of the code review of 2026-12-01:**
  - Redraws wait while a name is being typed or a knob turned.
  - Restarting playback after a change starts where playback will be (no repeated 50 ms), and stopping fades out over 15 ms.
  - Video export:
    - ffmpeg's errors go to a file, so a long error output can't hang the export.
    - Exports over the WAV size limit stop with a clear message.
    - A tile holds its last frame until the next piece, even after a piece too short to have a frame of its own.
    - The camera file chosen by conversion is the one exported.
  - Export and conversion speed: audio is read straight from disk instead of decoded again for each piece, and sync matching decodes only the camera audio's first minute or so.
  - Server: HEAD requests get no body; a refused export leaves no label files; a convert job for a version is refused.
  - The page:
    - A second capture can't take over the first's samples.
    - Adding tracks quickly gives each its own grid position.
    - Renaming a project doesn't run the clean-up.
    - The export file list shows its errors.
- **Ask before deleting a track** (D41), with a setting to turn it off.
- **Shortcuts list** on ? (D42), **Z** to zoom to fit, **⌘A** to select everything.
- **No count over the camera without a count-in** (D40).
- **Pieces between tracks** (D43): drag up or down, ⌘C / ⌘V / ⌘D, and Copy, Duplicate, Paste in the piece menu.
- **Start page** (D44): project cards with a picture of the video grid, details, and Rename, Duplicate, Delete.
- **Empty projects aren't kept** (D45, D52): leaving or closing a project with nothing on its tracks deletes it, also when its recordings were deleted.
- **Device warnings** (D46): a small icon on the camera preview, with the details on hover; nothing pushes the page down any more.
- **Click during playback and a count-in before it** (D47).
- **Undo survives a reload** (D48); unused takes are kept a week instead of going on the next open.
- **Take problems show on the track** and as a notice when they happen (D49).
- **Export can be cancelled, or cover only the loop** (D50).
- ⚠️ **Second code review, 2026-12-01, fixed:**
  - Leaving a project while recording now finishes the take.
  - Leaving while the camera or microphone is still opening closes them again.
  - Right-click Delete, Join and Split find the piece by its id when they run.
  - Duplicating a project converts its unfinished takes; one still being recorded isn't copied.
  - Exports:
    - Cancelling separate tracks removes the files already made.
    - A loop-only export of another stretch is its own job.
    - Exports in the same minute get different names.
    - A cancelled waiting export, or a repeated request, leaves no label files.
  - After leaving the page, take checks and export progress stop.
  - A restart during the count-in keeps it.
  - A failed rename on the start page puts the name back.
  - The project picture is made once at a time, and left out if ffmpeg can't make it.
  - "Loop only" follows the loop, and says so if it has gone.
  - Clean-ups:
    - The recorder uses the player's click.
    - The loop is scheduled only by its timer.
    - Keys are a table of shortcuts.
    - The track head deletes takes through the editing code.
    - One "pieces of a track's take" helper on the server and the page helpers in the timeline.
    - One rule for copying a take's files.
    - Sync matching's limits are named.
    - Unused code and CSS are removed.
- **Track heads** (D51): a colour dot matching the waveform, dragged to reorder tracks.
- **Sound interfaces such as a Focusrite Scarlett** (D53): accepted; input, output and input channel chosen in Settings; a calibration per pair of devices; a note to use the interface's own monitoring.
