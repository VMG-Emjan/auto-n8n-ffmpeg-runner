# n8n FFmpeg Runner

A small Node.js HTTP service for n8n workflows. It finds Creative Commons clips with yt-dlp and edits them into vertical "Top 5" countdown shorts with FFmpeg.

<!-- TODO: add screenshot / demo GIF here -->

## Overview

The whole service is one file, `ffmpeg-runner/server.js`. It uses only Node built-ins (`http`, `child_process`, `fs`), has no npm dependencies and listens on port **3939**. Each job shells out to `yt-dlp`, `ffmpeg` and `ffprobe` asynchronously, so a long render does not block short calls from n8n.

The current flow puts a person in charge of clip selection:

1. `/vault-discover` downloads candidate clips into an inbox.
2. A person reviews them and copies the keepers into a folder named `<row> - <TITLE>`.
3. `/build` edits that folder into a finished video.

Nothing in this flow scores clips automatically.

## Endpoints

| Endpoint | Body (JSON) | What it does |
|---|---|---|
| `GET /health` | – | Returns `{ "ok": true }` |
| `POST /vault-discover` | `species` (`owl`, `cat` or `mixed`), `queries[]`, `urls[]`, `target_count` (1–60), `per_query` (1–10), `allow_standard` | Searches YouTube through yt-dlp with the Creative Commons filter (standard-license results are added when `allow_standard` is set), or downloads the given URLs. Stamps each file with its source ID, deletes clips with no audio or near-silent audio (mean volume ≤ -50 dB) and records source URL, license and attribution in `vault.json`. A sweep stops after about 9 minutes; call it again to continue. |
| `POST /vault-list` | – | Returns inbox clips, pool clips with loudness, video folders and music tracks |
| `POST /build` | `folder`, optional `highlight`, `music`, `overwrite` | Renders one folder of 3–4 clips (details below) |
| `POST /mkdir` | `row_number` | Creates a working directory with a default `captions.srt` |
| `POST /fetch`, `POST /run` | `row_number`, `species`, `queries[]` / `overlay` | Legacy automatic chain, still working but no longer part of the main flow (details below) |

Errors return HTTP 500 with `{ success: false, error, stderr }`. Unknown routes return 404.

**`/build` details**

- Each clip's filename becomes its on-screen caption. Captions must be ASCII (English).
- If the title part of the folder name is `AUTO`, a random title is picked from a built-in list.
- Clip order is based on motion: the clip with the most motion plays first and the runner-up plays last.
- Video is rendered at 1080×1920. Each clip sits on a blurred copy of itself, with an ASS countdown overlay that lists 5 ranks and keeps #1 as an unrevealed teaser.
- Audio: each clip is matched to -20 LUFS, and a final linear pass brings the mix to -14 LUFS with a true-peak limiter. A music bed is optional and off by default.
- Output goes to `/data/animal-rescue/<row>/`: `output.mp4`, a `build.json` manifest, `attribution.txt` and an `edit_score.md` review form.

**Legacy `/fetch` and `/run` details**

- Search runs per scene with title filters: a required species keyword, other-species words, and blocklists for bad sources and decoy objects.
- Frame checks reject black bars, monochrome/IR footage, still photos, burned-in logos or slides, empty frames and blurry footage.
- `/run` then renders the downloaded clips.

## Calling from n8n

Use an HTTP Request node, for example `POST http://<runner-host>:3939/build` with the body `{"folder": "216 - AUTO"}`. Discovery and rendering can take minutes, so raise the node timeout. The code keeps `/vault-discover` under about 9 minutes and the legacy `/fetch` under 15 minutes.

## Running

Requirements:

- Node.js
- `ffmpeg` and `ffprobe` with libx264 and the `subtitles` (libass) filter
- `yt-dlp` at `/app/yt-dlp`
- `/bin/sh`
- a writable `/data` volume

All paths are hard-coded (`/app/yt-dlp`, `/data/animal-rescue/...`), so the service expects a Linux container. No Dockerfile is included.

```bash
node ffmpeg-runner/server.js
curl http://localhost:3939/health
```

## Limitations

- There is no authentication, so keep the port on a private network such as the n8n Docker network.
- There are no tests and no environment-based configuration.
- Search terms are hard-coded for two content lines, owls and cats.
- A clip is labelled CC BY only when yt-dlp metadata or the title says so. With `allow_standard` or explicit `urls`, non-CC clips can enter the pool, so check rights before publishing.
- The generated `edit_score.md` review form is in Turkish.
