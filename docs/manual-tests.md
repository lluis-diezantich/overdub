# Manual tests on the laptop

Fake devices in the browser tests can't check timing, so these checks are done by hand on the Mac, with wired headphones in the headphone jack. Run them before each release in Chrome (the only browser that records, see D15), and add a line to the results table at the end.

## 1. Calibration is repeatable

1. Open **Calibrate delay**, follow the steps, press **Start**.
2. Note the delay and the spread. Press **Try again** four more times.
3. Pass: every run finds at least 12 of 16 clicks, spread is under 1 ms, and the five delays are within 2 ms of each other.

## 2. Two takes are in time (acceptance criterion 2)

1. Calibrate, then create a project at 100 BPM with the click on.
2. Record a take on track 1 clapping on every beat for 30 seconds.
3. Record a take on track 2 clapping on every beat again, listening to track 1 in the headphones.
4. Export audio only (or, until export exists, open both takes' `audio.wav` in an audio editor placed at their clip positions).
5. Pass: the claps of the two takes start within 10 ms of each other, and within 10 ms of the beat grid.

## 3. Audio and video stay together over 5 minutes (acceptance criterion 3)

1. Record a 5-minute take, clapping in front of the camera once at the start and once at the end.
2. Play the take (or open `video.mp4` and `audio.wav` from its folder) and step through the frames around each clap.
3. Pass: at both the start and the end, the frame where the hands meet is within one frame (33 ms) of the clap in the audio, and the take is marked as matched (not "video sync estimated").

## Results

| Date | Browser | Test | Result | Notes |
| ---- | ------- | ---- | ------ | ----- |
| 2026-11-30 | Chrome | 1. Calibration | Pass | 72.4–72.6 ms over 5 runs, spread ≤ 0.05 ms |
| 2026-11-30 | Firefox | 1. Calibration | Fail | Drifts 0.1–0.3 ms/s while open, 76.5–91.4 ms between sessions; recording disabled in Firefox (D15) |
| 2026-11-30 | Chrome | 2. Two takes in time (by ear) | Pass | Second take recorded over the first, clapping on the beat: sounded together, videos matched the sound. Not yet measured in an editor. |
