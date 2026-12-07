# Running and limitations

[← Back to README](../README.md)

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
