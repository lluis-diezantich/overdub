# To do

Ideas and known gaps, not yet planned. ⚠️ marks bugs or gaps in what already exists.

Suggested order: the take limit and lost recordings first, then grid order, pre-roll and a recording indicator.

## Code

- ⚠️ **Takes per track are limited.** Every recording on a track is stored as its own take, and the server allows at most 100 takes per track and 64 pieces per take, so a track recorded on many times will eventually refuse to save.
- ⚠️ **A recording can be lost.** It stays in browser memory until Stop, then uploads. If the tab crashes or closes during a take or the upload, the recording is gone and the take stays "Converting…" forever. Upload in chunks while recording.
- **Pieces are identified by their exact numbers** (start, offset, length). This is fragile and caused several of the races found in testing. Give each piece an id.
- **`web/js/views/project.js` is about 800 lines.** Split into transport, track list, editing actions, recording and the settings bar.
- **The timeline redraws every frame even when nothing changes.** Redraw only while playing or editing.
- **Leftovers:** the Take menu kept for old projects, Firefox calibration paths on the server, per-browser calibration now that the app is Chrome-only.
- **Video grid:** each tile keeps one `<video>` per recording its pieces come from, which adds up after many re-recordings.
- **Export speed:** use the Mac's hardware H.264 encoder (`h264_videotoolbox`) instead of software encoding.
- **Browser tests:** share the "wait for the save" helpers instead of duplicating them, and replace fixed-time waits.

## Behaviour

- **Pre-roll when re-recording a section:** hear the track a bar or two before the playhead, while recording still starts at the playhead. Today the track goes silent as soon as Record is pressed.
- **Click during playback,** not only while recording, and a count-in before playback.
- **Undo history** is lost when the page reloads.
- **Delete track (×)** acts at once, without asking (undo works, but it's easy to hit).
- **Hidden shortcuts:** zoom, loop and undo now only work by gesture or key. Add a "?" overlay listing them, a zoom-to-fit key and Cmd+A to select all.
- **Problems are hard to see:** "video sync estimated" and conversion errors only show in a tooltip or on the timeline.
- **Layout jump:** the device warnings appear a moment after loading and push the page down.
- **Export:** can't be cancelled, and can't export only a range (such as the loop).

## Visual UI

- **Recording indicator:** a REC badge and elapsed time on the camera preview, and a visible count-in (4-3-2-1).
- **Level meter:** peak hold and a clipping warning, to set the input level.
- **Empty project:** a hint of what to do first ("Press R to record").
- **Device warnings:** a small icon with details on hover instead of full-width bars.
- **Track heads:** a colour dot matching the waveform; drag to reorder tracks.
- **Ruler:** minutes:seconds alongside the bar numbers.
- **Projects page:** a thumbnail per project, and general polish.

## Features

- ⚠️ **Grid order:** the spec asks for choosing each track's position in the grid. The data has it (`gridSlot`), but there's no control for it.
- **Move pieces between tracks** by dragging up or down; copy, paste and duplicate pieces.
- **Framing per tile:** choose which part of the picture stays visible when cropped; a mirror option.
- **Export formats:** 720p or 4K, vertical 9:16 or square, other layouts such as picture-in-picture.
- **Hear yourself** in the headphones while recording (monitoring).
- **Alternative takes on purpose:** record a version and switch between versions (put off for now, see D27).
- **Practice aids from tocardoida:** section markers, slower playback, a tuner.
- **Projects:** duplicate a project; back up or move one as a single file.
- **Spec leftovers:** a video thumbnail strip on the timeline ("if cheap"); acceptance checks still to run on the laptop: no drift over a 5-minute take (criterion 3) and the export playing in QuickTime (criterion 6).
