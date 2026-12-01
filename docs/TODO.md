# To do

Ideas and known gaps, not yet planned. ⚠️ marks bugs or gaps in what already exists.

Suggested next: the level meter, the empty-project hint and the shortcuts overlay.

## Code

- **Video export decodes each piece's recording from its start:** a piece 40 minutes into a take decodes those 40 minutes first. Seeking (`-ss` before the input) would help little, because Chrome's camera files have no index to seek with, and it's easy to get the timing wrong; worth it only if long, heavily edited takes export too slowly.

## Behaviour

- **Click during playback,** not only while recording, and a count-in before playback.
- **Undo history** is lost when the page reloads.
- **Delete track (×)** acts at once, without asking (undo works, but it's easy to hit).
- **Hidden shortcuts:** zoom, loop and undo now only work by gesture or key. Add a "?" overlay listing them, a zoom-to-fit key and Cmd+A to select all.
- **Problems are hard to see:** "video sync estimated" and conversion errors only show in a tooltip or on the timeline.
- **Layout jump:** the device warnings appear a moment after loading and push the page down.
- **Export:** can't be cancelled, and can't export only a range (such as the loop).

## Visual UI

- **Level meter:** peak hold and a clipping warning, to set the input level.
- **Empty project:** a hint of what to do first ("Press R to record").
- **Device warnings:** a small icon with details on hover instead of full-width bars.
- **Track heads:** a colour dot matching the waveform; drag to reorder tracks.
- **Ruler:** minutes:seconds alongside the bar numbers.
- **Projects page:** a thumbnail per project, and general polish.

## Features

- **Move pieces between tracks** by dragging up or down; copy, paste and duplicate pieces.
- **Framing per tile:** choose which part of the picture stays visible when cropped; a mirror option.
- **Export formats:** 720p or 4K, vertical 9:16 or square, other layouts such as picture-in-picture.
- **Practice aids from tocardoida:** section markers, slower playback, a tuner.
- **Projects:** duplicate a project; back up or move one as a single file.
- **Spec leftovers:** a video thumbnail strip on the timeline ("if cheap"); acceptance checks still to run on the laptop: no drift over a 5-minute take (criterion 3) and the export playing in QuickTime (criterion 6).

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
