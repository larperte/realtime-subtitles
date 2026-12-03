# Realtime Subtitles

Movie subtitles for Even Realities G2. On the phone, search for a title and choose its release year. The glasses play a timed subtitle file with the microphone off.

## Find a film and a subtitle file

1. Enter a title in **搜索片名** and select the release. Set **对白语言** to the language you hear (英语, 日语 or 韩语). The app uses the film’s IMDb ID and keeps that selection until you choose another film.
2. The app looks for existing Chinese subtitles for that release. It uses the Stremio OpenSubtitles add-on and OpenSubtitles REST, and pairs the original-language track by frame rate and release metadata when available.
3. If a usable Chinese file is unavailable, the app sends the full subtitle file in the selected dialogue language to Gemini as one translation job. The original-language timeline starts immediately. The 20 lines at the current position are translated first. Each piece replaces the original lines as soon as it is ready, and a jump moves the work to the new scene. If the job stops halfway, the finished lines stay in Chinese and the rest stay in the original language. Original cue order and start/end times are preserved. The app automatically saves the original timed track and, after every cue is validated, the completed translation on the device.
4. If no usable subtitle file exists, the phone displays **暂无字幕** and retains the selected title.

Use **影片版本** when your copy has a different cut. Select **院线版**, **加长版** or **导演剪辑版** before picking a title or during playback. Switching cuts keeps the film clock and its pause state. Importing a file keeps the current subtitles on screen until the new ones are ready. The app prefers an existing Chinese track for that cut. If only the matching original is available, it can translate that track in full.

For a file without a reliable cut label, select **手选字幕文件** to inspect the available releases and choose a specific file. The phone shows the release and the time of its last subtitle when available. A film can continue through its credits after this timestamp.

The server caches completed translations by file content, model and language. Concurrent requests share a job. A request with `at` (a cue index) moves the job to that cue and receives each finished piece as a line of JSON. A request without it receives the whole film at once, as Beta 0.1.6 expects. Pieces of a stopped job stay in memory, so a new try asks only for the missing lines. Files over 100 cues are divided at cue boundaries into sections of about 100 cues, up to eight of which are translated at the same time with adjacent dialogue as context. The device also caches completed tracks by IMDb ID and language. If the translation service is unavailable, the original-language file keeps playing.

## Playback position and microphone

A selected file starts at the beginning. During playback the glasses follow the subtitle clock. If the movie is already underway, press **校正字幕** during a distinctive spoken line.

- Use the phone's **暂停播放** or **恢复播放** button, or tap the temple. Pausing freezes the current subtitle and time. The glasses show the pause indicator on a separate line. Resuming briefly shows **已恢复播放** on both devices.
- Enter a time such as `42:10` or `1:02:33` on the phone, then press **跳转**. Playback starts at that position, including when the subtitles were paused or had ended. A time between cues leaves the subtitle area empty while the clock advances.
- The phone header shows the film clock next to **播放中**. Pausing freezes the displayed time. A calibration result stays in the header for two seconds before the current playback state returns.
- **校正字幕** waits up to 12 seconds for sound. Once it detects sustained audio, it captures up to 8 seconds, ending at a pause after at least 3 seconds of audio. The microphone closes before a single trimmed clip is sent for transcription. The phone shows the live microphone level during capture. A silent input and a device that sends no audio packets both finish without uploading audio.
- Quiet dialogue is detected against the recent background level and amplified before transcription. If the original signal is too quiet to align, the phone and glasses show **请放大音量再试**. A missing audio stream, a speech service failure and clearly heard dialogue that cannot be matched each have their own feedback.
- A press on **校正字幕** writes **采样中** to a separate line above the subtitles. Capture starts when the glasses acknowledge the write. The line changes to **采样完成校正字幕中** while matching. The subtitles keep playing throughout. On a match, the subtitles jump to the corrected time and **校正完成** appears above them for one second.
- The phone’s **双语字幕** button is available when the target and original tracks are ready. Turn it on to show the target language above the original on the glasses and phone. Each visible subtitle line is centered independently. Each track follows its own cue times. The glasses reserve one line per language when both are on screen.
- Changing **对白语言** for the selected film preserves the film clock and pause state. If the providers only have a Chinese track, Chinese subtitles and timecode seeking stay available. Matching a spoken line requires a compatible track in the selected dialogue language.
- A quiet or unmatched sample preserves the selection and clock. The selected film remains in place after the last cue.
- On macOS the simulator uses the selected audio input, which defaults to the Mac microphone. With the built-in microphone selected, play the film through speakers within its range. The level meter shows what actually reaches the microphone.
- Double-tap the temple to open the system exit confirmation.

## Run locally

From this directory, install the dependencies and start the local server. For a fresh checkout, copy `.env.example` to `.env.local` and fill in the providers you use.

```bash
npm install
npm run dev
```

In a second terminal, run `npm run simulate` to open the official G2 simulator. To test from an Even phone on your trusted Wi-Fi network, start Vite with `npm run dev -- --host 0.0.0.0` and use `npx evenhub qr --url http://<computer-lan-ip>:5173`.

## Build and verification

```bash
npx playwright install chromium
npm test
npm run build
npm run preview
npm run pack
```

The regression suite uses synthetic PCM and fixture services. The local dev and preview servers provide the calibration, translation and OpenSubtitles REST routes.

On macOS, run `npm run test:simulator -- --capture-fixture` for a repeatable capture test, or `npm run test:simulator -- --calibration-only` to align against public tracks for *The Truman Show*. Both exercise the native microphone controls. The test replaces the input samples with silence on the first pass, then four seconds of silence followed by synthesized dialogue on the second. It verifies that the uploaded WAV contains the synthesized waveform, checks that the leading wait was trimmed and observes the audio frames stopping after capture. Neither pass plays sound.

Run `npm run test:simulator -- ../simulator-shots` for the full native test with screenshots. It also selects a film with missing subtitles and checks whole-file translation when a Gemini API key is configured. Both commands need a Deepgram key and, when the public Chinese track is unavailable, an OpenSubtitles key.

## Invite-only Beta

The phone plays downloaded subtitles locally. In a cinema, it needs internet access to find new tracks, transcribe a calibration sample or translate a complete track. The Bluehost Beta runs at `https://xensgames.com/evenapp-beta`. Traefik forwards that path to a dedicated container. The Mac and simulator can be turned off.

1. Build the included Dockerfile. Set `EVEN_BETA_TOKEN` to a long random access code in the hosting account's secret store. Set `DEEPGRAM_API_KEY`, `OPENSUBTITLES_API_KEY` and `GEMINI_API_KEY` there. The container listens on `PORT` (default 8787). Allow long-running HTTP requests for feature-length translations. To retain server-side translations across deployments, mount persistent storage writable by the container's `node` user at `EVEN_SUBTITLE_CACHE_DIR`.
2. Check that `GET /healthz` returns 200. `GET /api/translate-track` returns 401 anonymously and returns `{"configured":true}` with the valid bearer token and a configured Gemini key.
3. Run `npm run pack:beta -- --service-url https://xensgames.com/evenapp-beta --package-id com.xensgames.realtimesubtitles`. The package contains the full base URL and adds the origin to the WebView network whitelist. Use the resulting file in `releases/` for Even Hub.
4. Create the first build in Even Hub, promote it to **Beta** and invite testers. Each tester accepts the invitation, installs the app from **Me → Beta tester**, then enters the service access code on the phone. Rotating the server code requires testers to enter the new code.

The CLI commands for beta uploads and the phone installation path are covered in [Even Hub builds](https://hub.evenrealities.com/docs/cli/builds) and [Beta testing](https://hub.evenrealities.com/docs/test/beta-testing).

The matching Compose configuration is in `deploy/bluehost/compose.yaml`. On the VPS, `/opt/evenapp-beta` contains `compose.yaml`, the `backend/` Docker build context, `provider.env` (root-only) and `cache/` (persistent translations). Run `docker compose ps` there to check service health. The public probe is [the Beta health endpoint](https://xensgames.com/evenapp-beta/healthz).

## Configuration (`.env.local`)

| Variable | Default | Purpose |
|---|---|---|
| `VITE_STT_API_KEY` | — | Deepgram key for short manual calibration captures. |
| `VITE_STT_ENDPOINT` | `https://api.deepgram.com/v1/listen` | STT base URL. |
| `VITE_STT_MODEL` / `VITE_STT_LANGUAGE` | `nova-3` / `en` | STT model / service default when a request omits the language. |
| `VITE_STT_SILENCE_RMS` | `8` | Minimum input RMS for a 20 ms speech block before amplification. The threshold adapts to the recent background level. |
| `GEMINI_API_KEY` | — | Server-only API key from Google AI Studio. |
| `GEMINI_MODEL` | `gemini-3.5-flash-lite` | Gemini text model for whole-file translation. |
| `VITE_TARGET_LANGUAGE` | `Chinese (Simplified)` | Human-readable target for the translator. |
| `VITE_SUB_API_KEY` | — | Server credential for the OpenSubtitles REST fallback. Public add-on tracks use their own download URLs. |
| `VITE_SUB_TARGET` | `zh` | ISO 639-1 code of the subtitle track to **display**. |
| `VITE_SUB_SOURCE` | `en` | Initial dialogue language in the phone selector. The selected language determines the matching track and transcription language. |
| `VITE_SERVICE_BASE` | same origin | Service origin for a separately hosted client or package. |
| `VITE_TIMELINE_POLL_MS` | `200` | Subtitle-timeline poll interval. |
| `VITE_DRIFT_WINDOW_MS` | `90000` | How wide (ms) the drift-correction search looks around now. |

## What's in here

| File | Purpose |
|---|---|
| `src/main.ts` | Coordinates manual movie selection, timed playback, whole-file preparation and calibration. |
| `src/asr/capture.ts` | Detects the start and end of a calibration sample and maps recognized word times to the film clock. |
| `src/asr/stt.ts` | Transcribes the brief PCM sample captured during manual calibration. |
| `src/translate/llm.ts` | Submits the complete timed track, hands over each piece as it arrives and verifies that each cue has a translation. |
| `server/gemini.mjs` | Runs and caches whole-file jobs against the official Gemini API. |
| `src/srt/parse.ts` | Tolerant SRT/VTT parser (timestamps, cue settings, NOTE/STYLE, HTML tags). |
| `src/srt/timeline.ts` | Binary-search "which line is on screen at time T". |
| `src/srt/match.ts` | Fuzzy match of an ASR transcript to the source-language track (char ratio + word recall): `bestMatchingCue` for drift correction, `lockPosition` to anchor the clock to the real in-movie position. |
| `src/clock.ts` | Playback clock: start / pause / resume / nudge / reset. |
| `src/movie/subtitles.ts` | Resolves subtitle tracks for the selected film through Stremio and OpenSubtitles REST. |
| `src/subtitles.ts` | Pixel-accurate subtitle wrapping (via `@evenrealities/pretext`), 2-line cap. |
| `src/movie/origin.ts` | Reads an upload's flags and notes: official or CC, machine translated, one disc of several. |
| `src/movie/playbackTrack.ts` | Reads and stores an English, Japanese or Korean file from the user's own copy. |
| `src/srt/align.ts` | Compares two subtitle timelines and finds the single shift that joins them. |
| `src/movie/catalog.ts` | Movie search, release years and IMDb IDs. |
| `src/ui.ts` | Phone movie picker, timed subtitles, history and calibration. |
| `src/config.ts` | Centralized env access + provider endpoints. |
| `app.json` | Manifest: `g2-microphone` + `network` permissions and service domains. |

## G2 specifics

- The 576×288 px, 4-bit greyscale display reserves two lines in the bottom third for subtitles, with 560 px of usable width. A separate one-line text container immediately above them shows calibration feedback.
- Mic: PCM s16le, 16 kHz, mono, via `event.audioEvent.audioPcm`.
- Render debounced to 120 ms (BLE queue is slow).
- Selecting another movie invalidates earlier searches, downloads and pending translation displays.
- Microphone capture and speech requests run only during explicit calibration.
