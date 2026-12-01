# Decisions

One entry per decision. Never edit an old entry; when a decision changes, add a new one that replaces it and mark the old one as superseded.

## D1 — Server uses only Python's standard library (2026-11-30, accepted)

The server is a small local app with a handful of routes, so it uses Python's built-in `http.server` instead of a web framework: fewer dependencies, nothing to keep up to date, and the same setup already works in an earlier project. The listen backlog is raised to 128 and HTTP/1.1 keep-alive is on, closing the connection after error responses.

## D2 — No build step for the web app (2026-11-30, accepted)

The page is plain HTML, CSS and JavaScript modules that the browser loads directly. Node is only used for development tools (ESLint, Prettier, Playwright, `node:test`), pinned to exact versions in `package-lock.json` and `.nvmrc`; running the app never needs Node.

## D3 — Latency correction and trims are numbers, not file edits (2026-11-30, accepted)

Each take is placed on the timeline by clips (`start`, `offset`, `length` in seconds). The latency correction is applied by skipping the first `latency` seconds of the recording (a larger `offset`), so the original files are never changed and video, which uses the same clip, moves by exactly the same amount as the audio. `length: null` means "until the end of the take", so a take can be placed before its length is known.

## D4 — Takes are a list of clips, for splitting later (2026-11-30, accepted)

Version 1 always has one clip per take, but `project.json` stores a list of clips so splitting a take later doesn't change the file format. `project.json` has a `format` number for future migrations.

## D5 — Server-owned take details live in each take's folder (2026-11-30, accepted)

`project.json` holds only what the page edits (positions, trims, mute, volume…). What the server knows about a take (kind, status, length, latency used) is in `takes/<id>/take.json`. The page sends the whole editable project on every save; the server checks every take it references exists, so a deleted take can be put back by undo as long as its folder is still there.

## D6 — Deleted takes are removed when the project is next opened (2026-11-30, accepted)

Deleting a take or track only removes it from `project.json`, so undo can restore it. Opening a project (`POST /api/projects/<id>/open`) removes take folders and imports the project no longer uses, except takes still uploading or converting that are less than a day old.

## D7 — Saves carry a revision number (2026-11-30, accepted)

Each save sends the revision it was based on; the server refuses an out-of-date save with 409 and the current project, instead of silently overwriting changes made by an upload or another tab.

## D8 — A recording is registered first, then uploaded in two parts (2026-11-30, accepted)

`POST /api/projects/<id>/takes` places the take on the timeline and returns its id; the page then uploads the raw captured audio (`capture`, WAV) and the camera recording (`recording`, WebM or MP4) with separate `PUT` requests, streamed to disk. Conversion starts once both have arrived. This avoids parsing multipart bodies, which Python's standard library no longer does.

## D9 — The project fine-tune applies to new takes only (2026-11-30, accepted)

The per-project latency fine-tune is added to the calibrated latency when a take is recorded, like the calibration itself. Takes already recorded keep their position and can be moved by hand (Alt-drag for free positioning).

## D10 — Take audio comes from an AudioWorklet, not MediaRecorder (2026-11-30, accepted)

The microphone is captured sample by sample in an `AudioWorklet` on the same `AudioContext` that plays the other tracks and the click, so the app knows which playback sample each recorded sample lines up with. `MediaRecorder`'s start time can be off by tens of milliseconds (67 ms in the first Chrome test), far more than the 10 ms target. `MediaRecorder` still records camera + microphone, for the video.

## D11 — Video is lined up by matching its audio to the captured audio (2026-11-30, accepted)

The server finds where the captured audio sits inside the camera file's own audio by cross-correlation (both come from the same microphone, so even background noise matches), then makes the playback copy start at exactly the first captured sample. If the match is weak or ambiguous (e.g. a steady tone that matches one period away as well), it falls back to the page's clock estimate and marks the take "video sync estimated".

## D12 — 480p, 30 fps H.264 playback copies (2026-11-30, accepted)

Each take gets a `video.mp4` at 480p, constant 30 fps, a keyframe every second and `faststart`, so up to 8 can play at once and seeking is quick in both browsers. Export will read the original recording, with the same time shift, for full quality.

## D13 — Calibration measures click onsets on the server (2026-11-30, accepted)

The page plays 16 short 2 kHz bursts at uneven gaps (so an echo or a steady rhythm can't be mistaken for the next one) and captures them with the same worklet as recordings. The server finds where each burst starts with a threshold set from its peak and the noise before it, drops clicks more than 3 ms from the median, and reports the mean delay and spread. Detection lives in Python so it can be tested with synthetic recordings.

## D14 — Audio devices are checked by name (2026-11-30, accepted)

Browsers don't say what kind of device is in use, only its name, so the app checks names: Bluetooth, USB and headset devices block recording; names it doesn't recognise (like the browsers' fake test devices) only show a warning. Firefox doesn't name the output device without asking the user to pick one, so it always shows a reminder to use wired headphones.

## D15 — Record only in Chrome; Firefox can do everything else (2026-11-30, accepted)

Measured on the laptop with wired headphones: Chrome's delay was 72.4–72.6 ms over five calibrations. Firefox's kept drifting while the microphone was open, by about 0.1–0.3 ms per second, from a different starting point after each reload (91.1 → 83.0 ms over 60 s in one session, 82.7 → 80.4 ms in another, 91.4 → 76.6 ms in a third), while the delay Firefox itself reports stayed at 15.1 ms. A take could be off by over 10 ms and drift during the take, so a saved calibration can't fix it. The likely cause is that the built-in microphone and the headphone jack are separate audio devices, and Firefox keeps adjusting its buffering between them. Recording and calibration are therefore only offered in Chrome; in Firefox the Record and Calibrate buttons are disabled with an explanation, and projects can still be opened, played, edited and exported. Acceptance criterion 7 is narrowed to match. Untested alternative: a macOS Aggregate Device that combines the microphone and headphones into one device.

## D16 — Videos follow the audio clock, nudged by speed or a seek (2026-11-30, accepted)

Audio is the master: every take is decoded to an `AudioBuffer` and started on the same `AudioContext` at the same instant. Each video is muted and checked against the position being heard (the context time minus the output delay) on every animation frame. Drift under 5 ms is left alone, up to 80 ms is corrected by changing the playback speed by up to 5%, and beyond that by seeking. Each video learns how long its seeks take and aims that far ahead, so a seek doesn't land late. The grid shows exactly the tracks that would be exported: audible tracks whose active take has video, in grid order.

## D17 — Whole takes are decoded into memory for playback (2026-11-30, accepted)

Decoding every take up front makes starting, stopping and seeking instant and sample-accurate, at about 11 MB per minute of mono take (twice that for stereo imports). Eight 5-minute takes need about 460 MB, which a Mac laptop handles. Streaming from disk would only be worth it for much longer projects.

## D18 — The timeline is one canvas drawn every frame (2026-11-30, accepted)

The ruler, waveforms, clips and playhead are drawn on a single canvas covering only the visible part of the timeline, redrawn on each animation frame. A 5-minute take at high zoom would be wider than browsers allow a single element or canvas to be, and drawing only what's visible keeps it cheap. Dragging is worked out by hit-testing the clip edges (6 px) and bodies; only the result is saved, on release. Track controls stay as normal HTML next to the canvas.

## D19 — Undo works on whole-project snapshots (2026-11-30, accepted)

Before each change the page keeps a copy of the editable project; undo saves that copy back to the server (with the current revision). This covers every kind of edit, including recording and deleting takes, without separate undo code for each. Takes removed by undo stay on disk until the project is next opened (D6). The history lasts until the page is closed, up to 200 steps.

## D20 — The export mix is done in Python, the video by ffmpeg (2026-11-30, accepted)

The mixed audio is built with numpy, sample by sample, from the same clips, mute/solo rules and volumes as playback; mono takes go to both sides at full level as in the browser (ffmpeg's own mono-to-stereo is 3 dB quieter). The mix is written as a WAV and used as is for "export audio only" (32-bit float, so nothing clips) and encoded to AAC for the video. Exact placement is tested to the sample, which an ffmpeg filter graph would make hard. ffmpeg builds the 1080p grid from the original camera files with the same time shift as the playback copies (D11); outside its clip a tile holds its first or last frame, dimmed, like the preview. A take with several clips can't be exported as video yet. The export says if the mix goes over full scale.

## D21 — Track-name labels are drawn by the page (2026-11-30, accepted)

The Homebrew ffmpeg build has no text drawing (`drawtext`), so the page draws each label on a canvas, in its own font, and sends it as a PNG with the export request; ffmpeg only overlays the images. This needs no font setup on the server and the labels look the same as in the preview.

## D22 — Chrome only, for now (2026-11-30, accepted, replaces the Firefox part of D15)

The app is only made and tested for Chrome. D15 kept Firefox for everything except recording, but keeping it working meant extra code (such as reconnecting a microphone running at a different sample rate) and browser tests that need a virtual sound device on the CI machine, for a browser that isn't used. Other browsers now show a banner saying the app is made for Chrome; recording and calibration stay turned off in them. The data still keeps calibrations per browser, so adding a browser back later doesn't change the file format.

## D23 — Takes can be split into pieces (2026-11-30, accepted, widens D4)

Splitting, deleting a piece, joining and restoring now use the clip list D4 left room for: each piece is a clip of the same take, moved and trimmed on its own, so audio and video always follow together. "Join with next piece" merges a piece with the one that follows it in the recording, bringing back anything cut out between them, at the first piece's position. "Restore whole take" goes back to the take's first placement, now kept in `take.json` as `placement`. Every edit is a normal project change, so undo covers it. In the export each piece is a separate input of the same recording laid over its tile from its start time; between pieces the tile holds the last frame, dimmed. This brings "splitting takes" into version 1; crossfades and comping stay out.

## D24 — Every piece fades in and out over 5 ms (2026-11-30, accepted)

A cut in the middle of a sound clicks, so every piece (and every loop repeat) fades in and out over 5 ms, or half its length if shorter, in playback and in the export mix alike. It's short enough not to soften the attack of a note noticeably. These are only there to stop clicks at cuts; crossfades are still out of scope.

## D25 — The playback loop is not saved and not undoable (2026-11-30, accepted)

The loop (drag on the ruler, L or the Loop button to turn it on and off, right-click the ruler to remove it) is a practice aid, not part of the project, so it isn't saved, isn't in undo, and doesn't affect recording or export. Repeats are scheduled a second ahead on the audio clock, so the jump back is seamless.

## D26 — Punch-in: a take can borrow pieces from another take of its track (2026-11-30, accepted)

A piece (clip) may now name another take of the same track (`"take": "<id>"`) as the source of its audio and video. With **Punch-in** on, recording on a track that already has a take makes a new take of three kinds of piece: the old take before the punch-in point, the new recording up to where it was stopped, and the old take after it. The old take is left as it was and stays in the Take menu, and one undo removes the whole punch-in. Playback, the video grid (one video per source in a tile, showing the one playing), the timeline, editing and export all read each piece from its own source; joining only merges pieces of the same recording. A take that another take borrows from can't be deleted until that take is. This is a simple form of comping, which D4's clip list made possible without changing the rest of the format.

## D27 — Recording on a track adds to its take (2026-11-30, accepted, replaces the Punch-in button and take versions of D26)

Recording on a track that already has a take no longer makes a new take: the recording is added to the existing take as a piece, wherever the playhead is, replacing only the stretch it covers. There is no Punch-in button and nothing new in the Take menu. The server does this when the recording is registered (the page sends the recording's length), so it is one save and one undo. Each recording is still kept as a take of its own that the track's take borrows pieces from (D26's `"take"` field); these don't show in the Take menu, and one is removed as soon as no piece uses it. The Take menu only appears for projects that already have several separate takes from before this change; making alternative takes on purpose is left out for now.

## D28 — Shift+click selects several tracks and pieces (2026-11-30, accepted)

The page keeps a set of selected tracks and a list of selected pieces (by what they are, not where they are in the list, so they're still found after other edits). Split at the playhead, Delete, dragging a selected piece, and mute, solo and volume apply to everything selected, each as one save and one undo step. Trimming stays per piece, and recording goes to the track clicked last. The selection isn't saved.

## D29 — Export each track as its own video (2026-11-30, accepted)

"Export each track" makes one 1080p MP4 per track that would be in the grid (audible, with video): the track's pieces full frame, cropped to fill, with only that track's audio at its volume. Every file is as long as the whole project and keeps each piece where it is on the timeline, so the files line up when placed side by side in a video editor. They're named after the project, the export time and the track. Tracks without video are skipped; their sound is in the audio export.

## D30 — Two export buttons and a "Separate tracks" box (2026-11-30, accepted, simplifies D29)

The export panel has **Export video** and **Export audio**, and a **Separate tracks** box. Together: one split-screen MP4, or one WAV of the mix. Separate: one full-frame MP4 per track with video (D29), or one WAV per audible track, each with only its own sound and as long as the project, for mixing or editing elsewhere. The split-screen video always has the thin border between tiles (a single tile fills the frame), so the Border option is gone. Track names apply to both kinds of video.

## D31 — Exported videos always show track names (2026-11-30, accepted, replaces the Track names option of D30)

Every exported video has each track's name in the bottom-left corner of its tile (or of the frame, for separate tracks), so the option is gone.

## D32 — Recordings stream to the server while they're made (2026-11-30, accepted, replaces D8)

A recording is registered when it starts (`POST /takes`, status "recording", not yet on the timeline). The captured audio (raw 32-bit float samples, about once a second) and the camera file (every second, as MediaRecorder produces it) are appended to files in the take's folder (`POST /takes/<id>/append/<part>?at=<byte>`; a repeated piece is ignored and a gap is refused with where the file ends, so retries are safe). Stop finishes it (`POST /takes/<id>/finish`): the server works out the length from the audio, places the take as before and converts it. If the page never finishes a recording — a crash, a closed tab, a lost connection — the server finishes it with whatever arrived once nothing new has come for a minute (checked every minute and when the project is opened). A crash now loses at most a second or two, the browser no longer holds whole takes in memory, and the 2 GB upload limit no longer caps how long a take can be.

## D33 — One calibration, no take versions menu (2026-11-30, accepted, replaces the per-browser calibration of D15)

With recording only in Chrome (D22), the calibration is a single saved value again (`PUT /api/calibration`); a Chrome calibration saved per browser is carried over when settings are read. The Firefox diagnostics (microphone open time, reported output delay) are gone from the calibration screen and the saved data. The Take menu for old projects with several separate takes is gone too: the active take plays and the others stay in the project file.

## D34 — Pieces have ids (2026-11-30, accepted)

Every piece (clip) now has a 12-character `id` that it keeps when it's moved or trimmed. Splitting gives the right half a new id, joining keeps the first piece's, and restoring a take makes a new one. The page finds pieces by id when selecting, dragging and deleting, instead of by comparing their positions, which broke whenever another edit or a save changed a piece in between. The server gives a new id to a piece sent without one or with a repeated one. Pieces saved before ids existed get one worked out from where they are, so it's the same on every read until the next save stores it.

## D35 — Pre-roll when recording (2026-11-30, accepted)

Recording starts playback a set number of bars before the playhead (`preRollBars` in the project, 0–4, 1 by default; Settings offers off, 1 or 2), but never before the start of the timeline. During the pre-roll the track being recorded plays as it was, then goes quiet at the playhead, where the take begins: the audio captured during the pre-roll is kept in the recording but outside the take's piece, just like a count-in. Projects from before this get the default.

## D36 — A count and a REC badge on the camera preview (2026-11-30, accepted)

While a recording waits for the playhead (count-in and pre-roll), the camera preview shows the beats left in large type; from the playhead on it shows "● REC" and the time recorded. It's worked out from the audio clock each frame.

## D37 — Grid order by dragging tiles (2026-11-30, accepted)

Dragging a tile in the video grid onto another swaps the two tracks' grid positions (`gridSlot`), which the export follows; it's a normal edit, so undo works. The order of tracks on the timeline doesn't change.

## D38 — Monitor: hear yourself in the headphones (2026-12-01, accepted)

A headphones button and volume knob next to the click send the microphone straight to the output (`monitor` in the project: `{enabled, volume}`, off and 0.8 by default; older projects get the default). It works whenever the devices are open, not only while recording, so the level can be checked first. It stays silent when the output is the speakers, because the sound would feed back into the microphone. It goes through the browser, so it's heard about 10–30 ms late; the recording itself isn't affected.

## D39 — Recording round the loop makes a take each time round (2026-12-01, accepted, adds the alternative takes D27 left out)

With the loop on, Record starts at the loop's start (after the pre-roll) and goes round the loop until stopped; the track being recorded is silent inside the loop and the click follows the loop's bars. It is still one recording. When it finishes, the server makes one version of the track for each whole time round: a copy of the track's take with the loop's stretch taken from that time round. The take from before stays as the first version, and the last time round is the one used. A time round stopped partway is dropped; if the first one wasn't finished, the recording is added as usual (D27). A version is a take with no recording of its own (`kind: "version"` in its take.json), whose pieces all come from other takes of the track; the take it was copied from becomes a hidden source, so D27's rule still holds: a take that another take borrows from isn't shown as a version. With two or more versions, the track head shows "‹ Take 2/5 ›" to switch between them and a bin to delete the one shown. Changing take, or any piece, while playing is heard at once: playback restarts from where it is.

## D40 — The camera count only shows with the count-in on (2026-12-01, accepted, replaces part of D36)

With the count-in off, nothing is shown over the camera preview during the pre-roll; "● REC" appears when recording reaches the playhead. With the count-in on, the beats left are counted as before, through the count-in and the pre-roll.

## D41 — Ask before deleting a track, as a setting (2026-12-01, accepted)

The × on a track head asks for confirmation first. Settings has "Ask before deleting a track" to turn that off (`askBeforeDelete` in the project, on by default; older projects get the default). Undo brings a deleted track back either way.

## D42 — A shortcuts list, zoom to fit and select all (2026-12-01, accepted)

? (or the ? button on the title line) opens a list of the keys and gestures; Esc, ? or a click outside closes it. Z zooms the timeline to show the whole project, and ⌘A selects every track and every piece of their takes.

## D43 — Pieces move and copy between tracks; the recording is copied with hard links (2026-12-01, accepted)

A piece can be dragged up or down onto another track, copied (⌘C) and pasted at the playhead (⌘V: on the selected track if the pieces came from one track, otherwise each on its own track), and duplicated straight after itself (⌘D); the piece menu has Copy, Duplicate and Paste. A piece can only play a recording that is one of its own track's takes (D26), so a piece put on another track first gets a copy of its recording there: `POST /api/projects/<id>/takes/<take>/copy` makes a new take whose files are hard links to the original's (no extra space, and it doesn't depend on the original), which becomes a hidden source of the track's take, or the track's take if the track was empty. Only recordings that have finished converting can be copied. The move or paste itself is one save and one undo; a copy that ends up unused is removed when the project is next opened (D6). Like a moved piece, a pasted one may overlap others; nothing under it is cut out.

## D44 — The start page shows projects as cards with a picture of their video grid (2026-12-01, accepted)

Projects are cards, newest first: a still of the project's video grid (one picture from each track's first piece with video, laid out as in the export), its length, name, number of tracks, tempo and time signature, and when it was last edited. The server makes the still (`GET /api/projects/<id>/thumbnail`) when the pictures it would use change, keeps it as `thumbnail-<key>.jpg` in the project folder, and answers 404 while no track has video. Each card's ⋯ menu has Rename (in place), Duplicate (`POST /api/projects/<id>/duplicate`: the takes as hard links, as in D43, without the exports) and Delete. The top line shows whether the delay is calibrated.

## D45 — Empty projects aren't kept (2026-12-01, accepted)

A project with nothing recorded or imported is deleted when it's left: leaving it in the app deletes it at once (`POST /api/projects/<id>/discard`); closing or reloading the tab only marks it (`?later=1`, sent with `sendBeacon`), and it's deleted the next time the projects are listed unless it was opened again first, as a reload does. The server checks that the project really is empty (no takes in its tracks, no take folders, which includes a recording just started, and no imported files) before deleting or marking it; its name, tracks and settings go with it.

## D46 — Device warnings are an icon on the camera preview (2026-12-01, accepted)

Device problems (a microphone or output that may be wrong or isn't supported, no calibration, a blocked camera) no longer show as full-width bars under the video: a small warning icon in the camera preview's top-right corner shows the details on hover or keyboard focus, staying open while the pointer moves onto them so links can be used. It's red when recording is blocked (the Record button's tooltip then says why) and amber otherwise, and hidden when there's nothing to say. Since nothing appears above the timeline after loading, the page no longer jumps down.

## D47 — The click and count-in during playback (2026-12-01, accepted)

The click plays during playback too, not only while recording, and follows the loop. With the count-in on, pressing Play gives a bar of clicks first while the playhead waits; restarting after an edit, a seek or a loop change doesn't count in again. Turning the click on or off, or changing its volume, while playing is heard at once. During a recording the recorder's own click plays, not the player's.

## D48 — Undo survives a reload; unused takes are kept a week (2026-12-01, accepted, replaces D6)

The undo and redo steps are kept in the browser's local storage per project, with the project's revision; on opening, they're used only if the revision still matches, so changes made elsewhere drop them. If they don't fit, the oldest steps go. So that undoing a deleted take still works after a reload, the clean-up on opening no longer deletes unused takes at once: the first time one is found unused it's marked (`unusedSince` in its take.json), and its files go once it has been unused for 7 days; a take used again loses the mark.

## D49 — Take problems are shown on the track and said when they happen (2026-12-01, accepted)

A track whose take couldn't be converted, or whose video sync could only be estimated, shows a warning icon in its head (red for a problem, amber for estimated sync) with the details on hover. When a take finishes converting with one of these, a notice says so straight away.

## D50 — Export can be cancelled, and can cover only the loop (2026-12-01, accepted)

While an export runs, Cancel stops it (`DELETE /api/projects/<id>/export/<job>`): a job waiting its turn is dropped, a running one stops at its next check, which kills ffmpeg if it's making the video; nothing is left behind. With a loop, the export panel offers "Loop only": every piece is cut to the loop and the file starts at the loop's start and is as long as the loop (`range` in the export request).

## D51 — A colour dot on each track head, dragged to reorder tracks (2026-12-01, accepted)

Each track head starts with a dot in the track's waveform colour (from its grid position, as the waveform and the volume knob). Dragging the dot up or down moves the track, with a line showing where it will go; it's a normal edit, so undo works. It changes only the order of the timeline lanes, not the video grid, whose order is set by dragging tiles (D37).

## D52 — "Empty" means nothing on the tracks (2026-12-01, accepted, replaces the emptiness check of D45)

A project counts as empty when none of its tracks has a take and no recording is in progress. Takes kept on disk only so that undo still works (D48), such as the recording of a deleted track, don't count, so a project whose recordings were all deleted is discarded on leaving like a new one. A conversion still running for a discarded project stops without reporting an error.

## D53 — Sound interfaces, chosen devices, and a calibration per pair (2026-12-01, accepted, replaces the USB rule of D14 and the single calibration of D33)

USB sound interfaces such as a Focusrite Scarlett are accepted as input and output: their delay is short and steady, which calibration takes care of. Bluetooth and similar wireless devices, and the iPhone's microphone over Continuity, are still refused. The input, the output and the input channel are chosen in Settings (and on the calibration page) and kept in the browser for this laptop, not in the project; "As in macOS Sound settings" follows the system. The input is opened with up to two channels: on an interface the first input is recorded unless another, or both mixed, is chosen; anything else is mixed to mono as before. The output is set on the audio engine (`setSinkId`). A calibration is now kept for each pair of input and output by their names (`calibrations` in the settings); a recording sends the pair it uses and gets that pair's delay, or the last calibration made if the pair has none, in which case the device notes say the devices aren't calibrated. With an interface and Monitor on, a note suggests the interface's own monitoring, which has no delay.

