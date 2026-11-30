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
