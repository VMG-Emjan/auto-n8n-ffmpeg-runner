<div align="center">

<img src="docs/assets/logo.svg" alt="n8n FFmpeg Runner logo" width="120">

# n8n FFmpeg Runner

**A person picks the clips, the runner edits the vertical Top 5 short.**

A small Node.js HTTP service for n8n workflows. It finds Creative Commons clips with yt-dlp and edits them into vertical "Top 5" countdown shorts with FFmpeg.<br />
One file, Node built-ins only, no npm dependencies.

[![Node.js](https://img.shields.io/badge/Node.js-built--ins%20only-339933?style=flat-square&logo=nodedotjs&logoColor=white)](ffmpeg-runner/server.js)
[![FFmpeg](https://img.shields.io/badge/FFmpeg-libx264%20%2B%20libass-007808?style=flat-square&logo=ffmpeg&logoColor=white)](docs/running.md#running)
[![n8n](https://img.shields.io/badge/n8n-HTTP%20Request%20node-ea4b71?style=flat-square&logo=n8n&logoColor=white)](docs/endpoints.md#calling-from-n8n)

<a href="#get-started"><img alt="Get started" src="https://img.shields.io/badge/Get%20started-4493F8?style=for-the-badge" height="40"></a> <a href="docs/endpoints.md"><img alt="Endpoints" src="https://img.shields.io/badge/Endpoints-24292f?style=for-the-badge" height="40"></a>

<br />

<img src="docs/assets/hero.svg" alt="An n8n HTTP Request node calls POST /build on the runner, which uses yt-dlp, ffmpeg and ffprobe to render a 1080x1920 short with an ASS countdown at -14 LUFS." width="1000" />

<sub>n8n calls, the runner renders, a person stays in charge of what goes in.</sub>

<img src="docs/assets/readme/screen-frame.jpg" alt="A rendered 1080x1920 frame: blurred background, the clip in the middle, title TOP 5 SLEEPIEST OWLS and list rows 2, 4 and 5 filled, rows 1 and 3 empty." width="360" />

<sub>Real frame rendered with the runner's own overlay code (`buildCountdownAss()` from `server.js`) and its `/build` video filter graph, on three synthetic `testsrc2` clips. No downloads.</sub>

</div>

## What the runner does

The whole service is one file, `ffmpeg-runner/server.js`, listening on port **3939**. Each job shells out to
`yt-dlp`, `ffmpeg` and `ffprobe` asynchronously, so a long render does not block short calls from n8n.

| Endpoint | What it does |
|---|---|
| `GET /health` | Returns `{ "ok": true }` |
| `POST /vault-discover` | Collects Creative Commons candidate clips into an inbox, with licence and attribution |
| `POST /vault-list` | Lists inbox clips, pool clips, video folders and music tracks |
| `POST /build` | Renders one hand-assembled folder of 3–4 clips into a finished short |
| `POST /mkdir` | Creates a working directory with a default `captions.srt` |
| `POST /fetch`, `POST /run` | Legacy automatic chain |

Bodies, `/build` details and the legacy chain: [endpoints](docs/endpoints.md).

## Get started

```bash
node ffmpeg-runner/server.js
curl http://localhost:3939/health
```

It expects a Linux container with `ffmpeg`/`ffprobe` (libx264 + libass), `yt-dlp` at `/app/yt-dlp` and a writable
`/data` volume. Requirements: [running](docs/running.md#running).

## Showcases

### `/build`: one folder becomes one video

<img src="docs/assets/readme/build.svg" alt="POST /build with folder 216 - AUTO: three clips named by their captions become output.mp4, build.json, attribution.txt and edit_score.md; captions from file names, blurred 9:16 fill, countdown rows 2, 4, 5, 3 with #1 as teaser, loudness matched." width="800" />

<img src="docs/assets/readme/screen-probe.jpg" alt="Terminal: ffprobe shows the render is h264 1080x1920 at 30 fps, 12 seconds; the ASS file written by buildCountdownAss shows the title and list rows with their reveal times." width="800" />

<sub>Real output of `ffprobe` on the synthetic render and of the overlay file the runner's code wrote for it.</sub>

### `/vault-discover`: Creative Commons clips into an inbox

<img src="docs/assets/readme/vault.svg" alt="POST /vault-discover for owls fills an inbox and records source, licence and attribution in vault.json; silent clips are dropped; a person copies the keepers into a video folder." width="800" />

Not demonstrated live here: it downloads from YouTube, which this README's checks do not do.

## How it works

1. `/vault-discover` downloads candidate clips into an inbox.
2. A person reviews them and copies the keepers into a folder named `<row> - <TITLE>`.
3. `/build` edits that folder into a finished video.

Nothing in this flow scores clips automatically.

## Quality

- `node --check ffmpeg-runner/server.js` passes.
- The repo has no automated tests (see limitations).

## Known limitations

- There is no authentication, so keep the port on a private network such as the n8n Docker network.
- There are no tests and no environment-based configuration; paths and port are hard-coded.
- No Dockerfile is included.
- Check rights before publishing: with `allow_standard` or explicit `urls`, non-CC clips can enter the pool.

Full list: [running and limitations](docs/running.md#limitations).

## Documentation

| Page | What is in it |
|---|---|
| [Endpoints](docs/endpoints.md) | Overview, every endpoint, `/build` and legacy details, calling from n8n |
| [Running and limitations](docs/running.md) | Requirements, start command, limitations |
