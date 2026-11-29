# n8n FFmpeg Runner

n8n iş akışlarından HTTP ile çağrılan, Docker içinde çalışan küçük bir Node.js servis (`ffmpeg-runner/server.js`, port 3939).

- `/vault-discover`: yt-dlp ile Creative Commons lisanslı kısa hayvan klipleri arar ve indirir (filtreler: kaynak başlığı, statik bindirme / logo tespiti, parlaklık-doygunluk ölçümü).
- `/vault-list`: indirilen klip havuzunu listeler.
- `/build`: kullanıcının elle seçtiği klasördeki klipleri FFmpeg ile dikey videoya kurgular (geri sayım başlığı, ASS altyazı, müzik yatağı, ses dengeleme).
- `/fetch`, `/run`: eski otomatik arama zinciri; `/mkdir`, `/health`: yardımcı uçlar.

Gereksinimler: Node.js, FFmpeg, yt-dlp (`/app/yt-dlp`), veri klasörü `/data/...` (konteynere bağlanır).

```
node ffmpeg-runner/server.js
```
