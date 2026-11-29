const http = require('http');
const { exec } = require('child_process');
const fs = require('fs');

const YTDLP = '/app/yt-dlp --js-runtimes node';
const CC_SP = 'EgIwAQ%253D%253D'; // YouTube search filter: Creative Commons license
const BAD_SOURCE_RE = /\b(cartoon|animation|animated|anime|toy|plush|stuffed|drawing|illustration|ai generated|generated ai|minecraft|roblox|gameplay|gaming|nursery|kids song|baby song|song|meme|try not to laugh|compilation|news|tv|trailer|movie|episode|subtitle|subtitles|caption|captions|watermark|cctv|surveillance|security camera|epic|shocking|unbelievable|stock video|no copyright|free video library|subscribe|subscriber|subscribers|redbubble|merch|merchandise|shop|product|backpack|purple eye|chibimavis|eating|squirrel|prey|hostel|hotel|tour|airport|review|unboxing|vlog|lyrics|rhyme|rhymes|beethoven|lesson|tutorial|house|birdhouse|nest box|nestbox|nest cam|nestcam|box cam|trail cam|trailcam)\b/i;
const CORE_CLIP_RE = /\b(cute|adorable|funny|pet|pets|core|close up|close-up|feeding|playing|sleeping|baby|tiny|fluffy|owl|kitten|puppy|rabbit|bird|parrot|fox|deer|duck|duckling|hamster|hedgehog)\b/i;
const INTERACTION_RE = /\b(petting|petted|cuddle|cuddles|cuddling|scratch|scratches|scratching|on my hand|on my arm|on his hand|on her hand|hand fed|hand-fed|hand feeding|perch on|perching on|tame|friendly|snuggle|snuggles|head pats|head pat|cafe|kafe|with human|loves human|loves his owner|loves her owner|owner)\b/i;

// --- Phase 3 (2026-08-05): human-curated model. The AI vision layer (Gemini
// tag/curate/score) was REMOVED by user decision. The user is now the only
// quality gate for clip selection: /vault-discover downloads without judging,
// the user deletes the junk and assembles a video folder from what is left;
// /build only edits. No API key, no automated rejection, no automated scoring.

// Async shell exec so one long job (yt-dlp fetch, ffmpeg render) never blocks
// other HTTP requests — the old execSync version made n8n's quick calls
// (/mkdir) time out with "connection aborted" whenever a job was running.
function sh(cmd, opts = {}) {
  return new Promise((resolve, reject) => {
    exec(cmd, { shell: '/bin/sh', maxBuffer: 1024 * 1024 * 50, ...opts }, (err, stdout, stderr) => {
      if (err) {
        err.stderr = stderr;
        reject(err);
      } else {
        resolve(stdout.toString());
      }
    });
  });
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function jsonRes(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
}

function readBody(req) {
  return new Promise(resolve => {
    let body = '';
    req.on('data', c => body += c);
    req.on('end', () => resolve(body));
  });
}

function validRow(row_number) {
  return /^[a-zA-Z0-9_-]+$/.test(String(row_number));
}

// Cross-video used-clip registry: the same source clip must not reappear in
// consecutive videos (audit found 3 clips shared between two outputs).
const USED_CLIPS_PATH = '/data/animal-rescue/used_clips.json';
const USED_CLIPS_MAX = 300;

function loadUsedClips() {
  try {
    // Strip a UTF-8 BOM: a BOM'd registry once failed to parse and silently
    // wiped the history on the next save.
    const list = JSON.parse(fs.readFileSync(USED_CLIPS_PATH, 'utf8').replace(/^﻿/, ''));
    return Array.isArray(list) ? list : [];
  } catch (e) {
    console.log('used-clips registry unreadable, starting empty: ' + e.message);
    return [];
  }
}

function saveUsedClips(entries) {
  fs.writeFileSync(USED_CLIPS_PATH, JSON.stringify(entries.slice(-USED_CLIPS_MAX), null, 1), 'utf8');
}

function cleanQueryPart(value) {
  return String(value || '')
    .replace(/[^\w\s-]/g, ' ')
    .replace(/\b(cartoon|animation|animated|toy|plush|ai|generated|drawing|compilation|rescue|rescued|stray|abandoned|injured)\b/ig, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function unique(values) {
  return [...new Set(values.map(v => v.trim()).filter(Boolean))];
}

function searchQueries(species, sceneQuery) {
  const cleanSpecies = cleanQueryPart(species);
  const cleanScene = cleanQueryPart(sceneQuery);
  // Only the first 5 variants run (fetch slices to 5) — keep the
  // vertical-leaning ones ("shorts", "core", phone-footage phrasing) up
  // front; the benchmark is 100% native vertical and the audit keeps
  // flagging landscape blur-bar fills.
  // Audit Cycle 1 (row 101): species-only variants made all 8 scenes search
  // the same pool → 1/8 scenes filled (pool starvation). Lead with
  // scene-specific variants so each scene draws a DISTINCT pool; the union of
  // unique survivors across scenes is what fills the 3-5 clip countdown.
  const base = unique([
    `${cleanSpecies} ${cleanScene} shorts`,
    `${cleanSpecies} ${cleanScene}`,
    `cute ${cleanSpecies} ${cleanScene}`,
    `${cleanSpecies} ${cleanScene} close up`,
    // Generic high-yield fallbacks keep the pool from emptying when a scene
    // phrase is rare in CC-BY (interaction clips especially).
    `petting ${cleanSpecies} on hand`,
    `${cleanSpecies} shorts cute`,
    `baby ${cleanSpecies} adorable`,
    `my pet ${cleanSpecies}`,
  ]);
  const negatives = '-cartoon -animation -animated -toy -plush -minecraft -roblox -gameplay -song -compilation -news -subtitle -subtitles -caption -captions -watermark -cctv -surveillance -epic -shocking -unbelievable -subscribe -redbubble -merch -product -stock -squirrel';
  return base.map(q => `${q} ${negatives}`.replace(/\s+/g, ' ').trim());
}

// Returns a rejection reason string, or null when the candidate is usable.
// Species is a HARD GATE (audit Video 9): a relaxed species-free fallback let
// a cat open an owl video because the interaction bonus outscored the species
// bonus. A short video beats an off-species one — no fallback.
const OTHER_SPECIES = ['cat', 'kitten', 'dog', 'puppy', 'deer', 'fox', 'rabbit', 'bunny', 'parrot', 'macaw', 'hamster', 'hedgehog', 'duck', 'duckling', 'goat', 'horse', 'pig', 'cow', 'monkey', 'raccoon', 'squirrel', 'ferret',
  // Audit Video 11: "Owl Finch" (a songbird) + nest-cam songbird chicks leaked
  // through the substring "owl" gate. Block songbirds explicitly.
  'finch', 'sparrow', 'swallow', 'robin', 'dove', 'pigeon', 'songbird', 'crow', 'magpie', 'wren', 'starling', 'canary', 'budgie',
  // Audit Video 11: multi-animal compilation ("Dolphins. Owl! Bear?!") leaked.
  'dolphin', 'bear', 'whale', 'seal', 'otter', 'sheep', 'chicken', 'turtle', 'snake', 'fish', 'moth', 'butterfly',
  // Audit Cycle 1: "Owlet nightjar" (owl-LIKE but not a true owl) leaked via
  // the "owl" substring. Block owl look-alikes.
  'nightjar', 'frogmouth', 'potoo'];

// Audit Cycle 1: "owl ceramic", clay/sculpture/plush owls — the title carries
// "owl" but the footage is an inanimate object, not an animal. Vision would
// catch this; the title proxy blocks the depiction nouns instead.
const DECOY_OBJECT_RE = /\b(ceramic|sculpture|statue|clay|pottery|porcelain|figurine|carving|carved|wooden|painting|painted|drawing|sketch|plush|toy|knit|knitted|crochet|crocheted|costume|tattoo|origami|lego|cake|cookie|felt|resin|3d print|timelapse)\b/i;
function rejectCandidate(candidate, species) {
  const text = `${candidate.title || ''} ${candidate.uploader || ''}`;
  if (BAD_SOURCE_RE.test(text)) return 'bad-source';
  if (DECOY_OBJECT_RE.test(text)) return 'decoy-object';
  const cleanSpecies = cleanQueryPart(species).toLowerCase();
  const lower = text.toLowerCase();
  if (cleanSpecies && !lower.includes(cleanSpecies)) return 'no-species-word';
  // Mixed-species sources ("owl and cat play") drift off-species mid-clip.
  for (const other of OTHER_SPECIES) {
    if (other !== cleanSpecies && new RegExp(`\\b${other}\\b`).test(lower)) return 'other-species';
  }
  if (!Number.isFinite(candidate.duration) || candidate.duration < 12 || candidate.duration > 900) return 'duration';
  if (!Number.isFinite(candidate.height) || !Number.isFinite(candidate.width)) return 'no-dimensions';
  if (Math.max(candidate.width, candidate.height) < 1080) return 'low-res';
  return null;
}

function scoreCandidate(candidate, species, sceneQuery) {
  const text = `${candidate.title || ''} ${candidate.uploader || ''}`.toLowerCase();
  const cleanSpecies = cleanQueryPart(species).toLowerCase();
  const queryTerms = cleanQueryPart(sceneQuery).toLowerCase().split(/\s+/).filter(w => w.length >= 4);
  let score = 0;

  // Reference style ("Owl core.") is built entirely from native vertical
  // phone footage shown full-frame — weight vertical sources heavily so
  // blurred-bar landscape fallbacks only appear when nothing vertical exists.
  if (candidate.height > candidate.width) score += 9;
  else if (candidate.width >= 1280 && candidate.height >= 720) score += 1;

  if (Math.max(candidate.width, candidate.height) >= 1080) score += 3;
  if (candidate.duration >= 20 && candidate.duration <= 240) score += 3;
  else if (candidate.duration <= 420) score += 1;

  if (CORE_CLIP_RE.test(text)) score += 5;
  // Human-animal interaction outranks solo footage (benchmark core appeal).
  if (INTERACTION_RE.test(text)) score += 6;
  if (cleanSpecies && text.includes(cleanSpecies)) score += 3;
  score += Math.min(3, queryTerms.filter(term => text.includes(term)).length);

  return score;
}

function assTime(srtTime) {
  const m = String(srtTime).match(/(\d{2}):(\d{2}):(\d{2}),(\d{3})/);
  if (!m) throw new Error(`invalid SRT time: ${srtTime}`);
  return `${Number(m[1])}:${m[2]}:${m[3]}.${m[4].slice(0, 2)}`;
}

function assEscape(text) {
  return String(text || '')
    .replace(/[{}]/g, '')
    .replace(/\\/g, '\\\\')
    .replace(/\r?\n/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Countdown-format overlay (benchmark Ou3L23lveQc "Ranking the Best Owl Core
// Moments"): persistent top black band with bold title (keyword in yellow),
// progressive numbered captions revealed at each clip boundary, black-box
// channel label at the bottom.
// `perClip` is either a uniform clip length (legacy /run, which trims every
// clip to the same duration) or an array of absolute reveal offsets (/build,
// where clips keep their own lengths because the user cut them).
function buildCountdownAss(dir, overlay, clipCount, perClip, total) {
  const revealAt = i => (Array.isArray(perClip) ? (perClip[i] || 0) : i * perClip);
  const fmt = sec => {
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = (sec % 60).toFixed(2).padStart(5, '0');
    return `${h}:${String(m).padStart(2, '0')}:${s}`;
  };

  const header = [
    '[Script Info]',
    'ScriptType: v4.00+',
    'PlayResX: 1080',
    'PlayResY: 1920',
    'WrapStyle: 2',
    'ScaledBorderAndShadow: yes',
    '',
    '[V4+ Styles]',
    'Format: Name,Fontname,Fontsize,PrimaryColour,SecondaryColour,OutlineColour,BackColour,Bold,Italic,Underline,StrikeOut,ScaleX,ScaleY,Spacing,Angle,BorderStyle,Outline,Shadow,Alignment,MarginL,MarginR,MarginV,Encoding',
    // Title: NO BOX (user rule 2026-08-31). The old look drew the title inside a
    // semi-transparent black band (BorderStyle=4 + BackColour 0x78 alpha); it read
    // as a hard bar across the top of the footage. Title now matches the list:
    // floating text, thick black outline + soft shadow (BorderStyle=1), so it
    // stays legible over any frame without covering it.
    'Style: TitleBand,Arial Black,52,&H00FFFFFF,&H000000FF,&H00000000,&H64000000,-1,0,0,0,100,100,1,0,1,5,3,8,60,60,86,1',
    'Style: ListItem,Arial Black,46,&H00FFFFFF,&H000000FF,&H00101010,&H64000000,-1,0,0,0,100,100,1,0,1,4,2,7,55,260,0,1',
    'Style: ChannelTag,Verdana,34,&H00FFFFFF,&H000000FF,&H00000000,&H82000000,-1,0,0,0,100,100,0,0,4,12,0,2,80,80,170,1',
    '',
    '[Events]',
    'Format: Layer,Start,End,Style,Name,MarginL,MarginR,MarginV,Effect,Text',
  ];

  const events = [];
  const end = fmt(total);

  // Title: highlight word(s) in yellow if requested
  let title = assEscape(overlay.title || '').slice(0, 60);
  const hl = assEscape(overlay.highlight || '');
  if (hl && title.toLowerCase().includes(hl.toLowerCase())) {
    const idx = title.toLowerCase().indexOf(hl.toLowerCase());
    title = `${title.slice(0, idx)}{\\1c&H00FFFF&}${title.slice(idx, idx + hl.length)}{\\1c&HFFFFFF&}${title.slice(idx + hl.length)}`;
  }
  if (title) events.push(`Dialogue: 1,${fmt(0)},${end},TitleBand,,0,0,0,,${title}`);

  // ALL numbered placeholders show from t=0; captions fill in as each clip plays.
  // The fill order is NOT the countdown 5,4,3,2 any more — user rule 2026-09-01
  // says the slots open 2, 4, 5, 3, so the list fills out of sequence and the
  // viewer cannot guess which row lands next. #1 is still the TEASER: it keeps
  // its number, never gets a caption, and the video ends without revealing it.
  const NUM_COLORS = ['&H000FD7FF&', '&H000099FF&', '&H00F0E000&', '&H0066DD33&', '&H00FF7A2A&'];
  const captions = (overlay.captions || []).slice(0, clipCount);
  const rowY = number => 290 + (number - 1) * 95;   // list row by rank (1 at top)
  const numberTag = number => `{\\1c${NUM_COLORS[(number - 1) % NUM_COLORS.length]}\\b1}${number}.{\\1c&HFFFFFF&\\b1}`;
  const slotOf = slotForClip;
  const filled = new Set();
  captions.forEach((cap, i) => {
    const number = slotOf(i);
    filled.add(number);
    const reveal = revealAt(i);             // caption fills when this clip starts
    const pos = `{\\pos(50,${rowY(number)})\\an7}`;
    const numTag = numberTag(number);
    if (reveal > 0) {
      events.push(`Dialogue: 1,${fmt(0)},${fmt(reveal)},ListItem,,0,0,0,,${pos}${numTag}`);
    }
    events.push(`Dialogue: 1,${fmt(reveal)},${end},ListItem,,0,0,0,,${pos}${numTag} ${assEscape(cap).slice(0, 28)}`);
  });
  // Rows no clip fills — #1 always, plus any slot left over on a short build.
  // Derived from what was actually used: the fill order is no longer contiguous,
  // so "everything below the last rank" would pick the wrong rows.
  for (let number = 1; number <= LIST_SLOTS; number++) {
    if (filled.has(number)) continue;
    events.push(`Dialogue: 1,${fmt(0)},${end},ListItem,,0,0,0,,{\\pos(50,${rowY(number)})\\an7}${numberTag(number)}`);
  }

  // Channel label in a black box at the bottom
  const label = assEscape(overlay.label || '').slice(0, 24);
  if (label) events.push(`Dialogue: 1,${fmt(0)},${end},ChannelTag,,0,0,0,,${label}`);

  if (!events.length) return null;
  const assPath = `${dir}/captions_top.ass`;
  fs.writeFileSync(assPath, `${header.concat(events).join('\n')}\n`, 'utf8');
  return assPath;
}

function writeTopCaptionAss(dir) {
  const srt = fs.readFileSync(`${dir}/captions.srt`, 'utf8');
  const blocks = [...srt.matchAll(/(?:^|\n)\d+\s*\n(\d{2}:\d{2}:\d{2},\d{3})\s*-->\s*(\d{2}:\d{2}:\d{2},\d{3})[^\n]*\n([\s\S]*?)(?=\n\s*\n|$)/g)];
  if (!blocks.length) throw new Error('no subtitle blocks in captions.srt');

  const header = [
    '[Script Info]',
    'ScriptType: v4.00+',
    'PlayResX: 1080',
    'PlayResY: 1920',
    'WrapStyle: 2',
    'ScaledBorderAndShadow: yes',
    '',
    '[V4+ Styles]',
    'Format: Name,Fontname,Fontsize,PrimaryColour,SecondaryColour,OutlineColour,BackColour,Bold,Italic,Underline,StrikeOut,ScaleX,ScaleY,Spacing,Angle,BorderStyle,Outline,Shadow,Alignment,MarginL,MarginR,MarginV,Encoding',
    'Style: CoreLabel,Arial,30,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,-1,0,0,0,100,100,0,0,1,3,0,2,80,80,360,1',
    '',
    '[Events]',
    'Format: Layer,Start,End,Style,Name,MarginL,MarginR,MarginV,Effect,Text',
  ];

  const events = blocks.map(match => {
    const start = assTime(match[1]);
    const end = assTime(match[2]);
    const text = assEscape(match[3]).slice(0, 36);
    return `Dialogue: 0,${start},${end},CoreLabel,,0,0,0,,${text}`;
  });

  const assPath = `${dir}/captions_top.ass`;
  fs.writeFileSync(assPath, `${header.concat(events).join('\n')}\n`, 'utf8');
  return assPath;
}

async function probeVideoSize(file) {
  const raw = (await sh(`ffprobe -v error -select_streams v:0 -show_entries stream=width,height -of csv=s=x:p=0 ${shellQuote(file)} 2>/dev/null || true`)).trim();
  const m = raw.match(/(\d+)x(\d+)/);
  if (!m) return null;
  return { width: Number(m[1]), height: Number(m[2]) };
}

// Mean luma of a filtered region via signalstats — used as edge-density /
// motion proxy. Returns null when measurement fails (treat as "no signal").
async function regionStat(file, vf, ss = 1) {
  try {
    const raw = await sh(
      `ffmpeg -hide_banner -ss ${ss} -t 3 -i ${shellQuote(file)} ` +
      `-vf ${shellQuote(`${vf},signalstats,metadata=print:key=lavfi.signalstats.YAVG`)} -f null - 2>&1 | ` +
      `grep -o 'YAVG=[0-9.]*' || true`,
      { timeout: 30000 }
    );
    const vals = [...raw.matchAll(/YAVG=([0-9.]+)/g)].map(m => Number(m[1]));
    if (!vals.length) return null;
    return vals.reduce((a, b) => a + b, 0) / vals.length;
  } catch (e) {
    return null;
  }
}

async function blurScore(file) {
  try {
    const raw = await sh(
      `ffmpeg -hide_banner -ss 1 -t 3 -i ${shellQuote(file)} -vf blurdetect -f null - 2>&1 | ` +
      `grep -io 'blur mean: *[0-9.]*' || true`,
      { timeout: 30000 }
    );
    const m = raw.match(/([0-9.]+)/);
    return m ? Number(m[1]) : null;
  } catch (e) {
    return null;
  }
}

async function clipLooksClean(file) {
  const size = await probeVideoSize(file);
  if (!size || !size.width || !size.height) return true;

  const raw = (await sh(
    `ffmpeg -hide_banner -ss 1 -i ${shellQuote(file)} -t 2 ` +
    `-vf cropdetect=24:16:0 -f null - 2>&1 | ` +
    `grep -o 'crop=[0-9]*:[0-9]*:[0-9]*:[0-9]*' | tail -1 || true`
  )).trim();
  const m = raw.match(/crop=(\d+):(\d+):(\d+):(\d+)/);
  if (m) {
    const widthRatio = Number(m[1]) / size.width;
    const heightRatio = Number(m[2]) / size.height;
    // Reject videos that are mostly black bars or phone footage embedded inside a landscape canvas.
    if (widthRatio < 0.72 || heightRatio < 0.72) {
      console.log(`clean-reject crop ${widthRatio.toFixed(2)}x${heightRatio.toFixed(2)} ${file}`);
      return false;
    }
  }

  // Audit Cycle 1: B&W trail-cam / IR night-cam clips (nightjar nest cam,
  // Bushnell night footage with timestamp) leaked even with clean titles. The
  // reference style is 100% daylight color; true monochrome/IR reads SATAVG ~0
  // while a drab desert owl still measures ~2. Reject below 1.0.
  const satRaw = await sh(
    `ffmpeg -hide_banner -ss 1 -t 2 -i ${shellQuote(file)} ` +
    `-vf signalstats,metadata=print:key=lavfi.signalstats.SATAVG -f null - 2>&1 | ` +
    `grep -o 'SATAVG=[0-9.]*' | head -10 || true`
  ).catch(() => '');
  const sats = [...String(satRaw).matchAll(/SATAVG=([0-9.]+)/g)].map(m => Number(m[1]));
  if (sats.length) {
    const avgSat = sats.reduce((a, b) => a + b, 0) / sats.length;
    if (avgSat < 1.0) {
      console.log(`clean-reject grayscale SATAVG=${avgSat.toFixed(2)} ${file}`);
      return false;
    }
  }

  // Static-overlay filter. Metadata blacklists miss clips with clean titles
  // but burned-in channel logos / subscribe banners / promo slides.
  // tmix averages 45 frames so moving footage washes out while persistent
  // overlays keep sharp edges. Calibrated on real failures: channel logo 3.1,
  // promo slide 6.8 vs clean footage 0.02–1.13; a clean clip measured 2.40
  // (false reject) → threshold 3.0, below the weakest real overlay (3.1).
  const overlayRegions = [
    'crop=iw/3:ih/5:0:0',        // top-left (channel logos)
    'crop=iw/3:ih/5:2*iw/3:0',   // top-right
    'crop=iw/3:ih/5:0:4*ih/5',   // bottom-left
    'crop=iw/3:ih/5:2*iw/3:4*ih/5', // bottom-right
    'crop=iw:ih/4:0:3*ih/4',     // bottom band (subscribe banners, burned subs)
  ];
  // Reject still photos uploaded as video (audit Video 9: photographer-signed
  // photo at t=15). Mean luma frame difference: still image 0.35 (encode
  // noise only), real footage 2.3+.
  const motion = await regionStat(file, 'tblend=all_mode=difference');
  if (motion !== null && motion < 0.5) {
    console.log(`clean-reject still-photo motion=${motion.toFixed(3)} ${file}`);
    return false;
  }

  // A flat threshold on any single region false-rejects static scenes
  // (tripod shot of a perched owl: every region keeps sharp edges). Real
  // overlays are LOCALIZED — one region far above the rest — while ad
  // slides are globally sharp (calibration: slide 4.1–8.4 all regions,
  // median 7.2; clean moving footage ~0; logo 3.1 in one corner only).
  const regionVals = [];
  for (const region of overlayRegions) {
    const staticEdge = await regionStat(file, `${region},tmix=frames=45,edgedetect`);
    if (staticEdge !== null) regionVals.push(staticEdge);
  }
  if (regionVals.length >= 3) {
    const sorted = [...regionVals].sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)];
    const max = sorted[sorted.length - 1];
    // Floor 2.0: a corner watermark (meneerspoor.nl, audit Video 9) slipped
    // under the old 3.0 floor; clean footage corners measure <= 1.13.
    if (max > 2.0 && max > 3 * (median + 0.1)) {
      console.log(`clean-reject localized-overlay max=${max.toFixed(2)} med=${median.toFixed(2)} ${file}`);
      return false;
    }
    if (median > 6) {
      console.log(`clean-reject static-slide med=${median.toFixed(2)} ${file}`);
      return false;
    }
  }

  // Reject garbage/detail-less footage (blurry pans, empty walls).
  // IMPORTANT: calibrate on RAW source clips, not final renders — re-encoded
  // 1080x1920 output measures much higher edge density than soft raw footage
  // (a legitimate raw owl clip measures ≈ 0.10; an early 0.4 threshold
  // rejected every candidate in a batch). 0.03 only catches near-empty frames.
  // Sample both an early and a mid-clip window — audit caught a clip whose
  // opening frame had the owl but whose middle was an empty doorway.
  // Subject prominence: center-half edge density vs full frame. A framed
  // subject concentrates detail centrally (close-up owl ratio 1.44, normal
  // clip 0.78); an empty center or frame-out subject collapses it (0.05).
  // This is a presence PROXY — true species detection needs a vision model.
  for (const ss of [1, 4]) {
    const fullEdge = await regionStat(file, 'edgedetect', ss);
    if (fullEdge !== null && fullEdge < 0.03) {
      console.log(`clean-reject full-edge ${fullEdge.toFixed(4)} @ss=${ss} ${file}`);
      return false;
    }
    const centerEdge = await regionStat(file, 'crop=iw/2:ih/2:iw/4:ih/4,edgedetect', ss);
    if (fullEdge !== null && centerEdge !== null && fullEdge > 0.05 && centerEdge / fullEdge < 0.2) {
      console.log(`clean-reject empty-center ratio=${(centerEdge / fullEdge).toFixed(3)} @ss=${ss} ${file}`);
      return false;
    }
  }

  // Reject very soft/low-detail sources (upscaled or out-of-focus footage).
  // Reference footage measures ≈ 8.8–9.2; higher blurdetect mean = blurrier.
  const blur = await blurScore(file);
  if (blur !== null && blur > 16) {
    console.log(`clean-reject blur ${blur.toFixed(2)} ${file}`);
    return false;
  }

  return true;
}

// Last subtitle end time in seconds, from captions.srt
function srtDuration(dir) {
  const srt = fs.readFileSync(`${dir}/captions.srt`, 'utf8');
  const ends = [...srt.matchAll(/-->\s*(\d{2}):(\d{2}):(\d{2}),(\d{3})/g)]
    .map(m => (+m[1]) * 3600 + (+m[2]) * 60 + (+m[3]) + (+m[4]) / 1000);
  if (!ends.length) throw new Error('no timestamps in captions.srt');
  return Math.max(...ends) + 0.5;
}

async function handleMkdir(body) {
  const { row_number } = JSON.parse(body);
  if (!validRow(row_number)) throw new Error('invalid row_number');
  const dir = `/data/animal-rescue/${row_number}`;
  await sh(`mkdir -p ${dir} && chmod -R 777 ${dir}`);
  // Default countdown SRT (22s "Owl Core"); /run reads this for total length.
  // The full n8n SRT branch can still overwrite it. Only write if absent.
  if (!fs.existsSync(`${dir}/captions.srt`)) {
    fs.writeFileSync(`${dir}/captions.srt`, '1\n00:00:00,000 --> 00:00:22,000\nOwl Core\n');
  }
  return { success: true, dir, row_number };
}

// Download one CC-BY YouTube clip segment per scene query
async function handleFetch(body) {
  const { row_number, species, queries } = JSON.parse(body);
  if (!validRow(row_number)) throw new Error('invalid row_number');
  if (!Array.isArray(queries) || !queries.length) throw new Error('queries[] required');
  const dir = `/data/animal-rescue/${row_number}`;
  await sh(`mkdir -p ${dir}`);
  await sh(`rm -f ${shellQuote(dir)}/scene_*.mp4 ${shellQuote(dir)}/attribution.txt`);

  const usedClipHistory = loadUsedClips();
  const usedIds = new Set(usedClipHistory.map(e => e.id));
  // Candidates that already failed the frame-quality checks this fetch —
  // don't re-download the same watermarked clip for every scene.
  const qualityRejected = new Set();
  const attributions = [];
  const failed = [];

  const fetchStart = Date.now();
  for (let i = 0; i < queries.length; i++) {
    // Countdown format needs only 5 clips; stop at 6 successes (one spare)
    // so an 8-query batch can't push /fetch past n8n's 20-minute timeout.
    if (attributions.length >= 6) break;
    // Hard deadline below n8n's 20-minute node timeout: better to render
    // with the clips we have than to die mid-scene with nothing returned.
    if (Date.now() - fetchStart > 15 * 60 * 1000) {
      console.log(`fetch deadline hit after scene ${i}, returning ${attributions.length} clips`);
      break;
    }

    const q = queries[i];
    const num = String(i + 1).padStart(2, '0');
    const cutPoints = [0.35];
    let picked = null;
    let pickedFiles = [];
    let candidates = [];
    try {
      const byId = new Map();
      // Search variants are independent — run them in parallel; sequential
      // searches were the main contributor to the 20-minute fetch timeout.
      const searchResults = await Promise.all(
        searchQueries(species, q).slice(0, 5).map(async searchTerm => {
          const searchUrl = `https://www.youtube.com/results?search_query=${encodeURIComponent(searchTerm)}&sp=${CC_SP}`;
          try {
            const out = await sh(
              `${YTDLP} ${shellQuote(searchUrl)} --playlist-end 15 --no-download ` +
              `--print '%(id)s\t%(duration)s\t%(width)s\t%(height)s\t%(title)s\t%(uploader)s\t%(webpage_url)s' 2>/dev/null`,
              { timeout: 60000 }
            );
            return { searchTerm, lines: out.trim().split('\n').filter(Boolean) };
          } catch (e) {
            return { searchTerm, lines: [] };
          }
        })
      );

      const rejectStats = {};
      const allCandidates = [];
      for (const { searchTerm, lines } of searchResults) {
        lines.forEach(line => {
          const [id, dur, width, height, title, uploader, url] = line.split('\t');
          if (!id) return;
          allCandidates.push({
            id,
            duration: parseFloat(dur),
            width: parseInt(width),
            height: parseInt(height),
            title,
            uploader,
            url,
            searchTerm,
          });
        });
      }

      // Species is a hard gate — no relaxed fallback. The fallback shipped a
      // cat-opener into an owl video (audit Video 9); a thin pool and a
      // shorter video are the acceptable cost.
      for (const candidate of allCandidates) {
        if (usedIds.has(candidate.id) || qualityRejected.has(candidate.id)) { rejectStats.used = (rejectStats.used || 0) + 1; continue; }
        const reason = rejectCandidate(candidate, species);
        if (reason) { rejectStats[reason] = (rejectStats[reason] || 0) + 1; continue; }
        candidate.score = scoreCandidate(candidate, species, q);
        const existing = byId.get(candidate.id);
        if (!existing || candidate.score > existing.score) byId.set(candidate.id, candidate);
      }
      // Native vertical sources always outrank landscape ones (reference
      // style is 100% full-frame vertical); score only breaks ties within
      // each group.
      candidates = [...byId.values()]
        .filter(c => c.score >= 3)
        .sort((a, b) =>
          ((b.height > b.width) - (a.height > a.width)) || (b.score - a.score));
      console.log(`scene ${num} "${q}": ${allCandidates.length} raw, ${candidates.length} eligible, rejects=${JSON.stringify(rejectStats)}`);
    } catch (e) { console.log(`scene ${num} search error: ${e.message}`); }

    for (const candidate of candidates.slice(0, 5)) {
      await sh(`rm -f ${shellQuote(dir)}/tmp_scene_${num}_*.mp4`);
      for (let ci = 0; ci < cutPoints.length; ci++) {
        const frac = cutPoints[ci];
        const start = Math.max(0, Math.min(candidate.duration * frac, candidate.duration - 9));
        const end = Math.min(start + 8, candidate.duration);
        try {
          await sh(
            `${YTDLP} ${shellQuote(`https://www.youtube.com/watch?v=${candidate.id}`)} ` +
            `--download-sections '*${start.toFixed(1)}-${end.toFixed(1)}' --force-keyframes-at-cuts ` +
            `-f 'bv*[height<=1080]+ba/b[height<=1080]/b' --remux-video mp4 ` +
            `-o ${shellQuote(`${dir}/tmp_scene_${num}_${ci + 1}.%(ext)s`)} --no-playlist 2>/dev/null`,
            { timeout: 90000 }
          );
        } catch (e) { /* this cut failed, try next */ }
      }

      const downloaded = (await sh(`ls ${shellQuote(dir)}/tmp_scene_${num}_*.mp4 2>/dev/null || true`)).trim().split('\n').filter(Boolean);
      const cleanDownloaded = [];
      for (const file of downloaded) {
        if (await clipLooksClean(file)) {
          cleanDownloaded.push(file);
        } else {
          qualityRejected.add(candidate.id);
          console.log(`scene ${num}: quality-reject ${candidate.id} ("${candidate.title}")`);
          try { await sh(`rm -f ${shellQuote(file)}`); } catch (e) { /* ignore cleanup failure */ }
        }
      }
      if (cleanDownloaded.length) {
        picked = candidate;
        pickedFiles = cleanDownloaded;
        break;
      }
    }

    if (picked && pickedFiles.length) {
      for (let fileIndex = 0; fileIndex < pickedFiles.length; fileIndex++) {
        await sh(`mv -f ${shellQuote(pickedFiles[fileIndex])} ${shellQuote(`${dir}/scene_${num}_${fileIndex + 1}.mp4`)}`);
      }
      usedIds.add(picked.id);
      usedClipHistory.push({ id: picked.id, row: String(row_number), date: new Date().toISOString().slice(0, 10) });
      attributions.push({ scene: i + 1, title: picked.title, uploader: picked.uploader, url: picked.url, license: 'CC BY' });
    } else {
      await sh(`rm -f ${shellQuote(dir)}/tmp_scene_${num}_*.mp4`);
      failed.push({ scene: i + 1, query: q, error: candidates.length ? 'no clean clip passed quality checks' : 'no matching candidate' });
    }
  }

  if (!attributions.length) throw new Error('no clips could be downloaded: ' + JSON.stringify(failed));

  saveUsedClips(usedClipHistory);
  const credits = attributions.map(a => `Scene ${a.scene}: "${a.title}" by ${a.uploader} (${a.url}) - Creative Commons Attribution`).join('\n');
  fs.writeFileSync(`${dir}/attribution.txt`, credits);
  await sh(`chmod -R 777 ${dir}`);
  return { success: true, row_number, clips: attributions.length, attributions, credits, failed };
}

async function handleRun(body) {
  const { row_number, overlay } = JSON.parse(body);
  if (!validRow(row_number)) throw new Error('invalid row_number');
  const dir = `/data/animal-rescue/${row_number}`;

  const allClips = (await sh(`ls ${shellQuote(dir)}/scene_*.mp4 2>/dev/null || true`)).trim().split('\n').filter(Boolean);
  const clips = [];
  for (const f of allClips) {
    try {
      if (parseInt((await sh(`stat -c %s ${shellQuote(f)}`)).trim()) > 10000) clips.push(f);
    } catch { /* skip unreadable file */ }
  }
  if (!clips.length) throw new Error('no scene clips found in ' + dir);
  // Audit Video 6: a 1-clip render produced a useless 5s video. The countdown
  // format needs at least 3 list items to work — fail loudly instead.
  if (clips.length < 3) throw new Error(`only ${clips.length} clip(s) in ${dir}; countdown format needs >= 3 — re-run fetch`);

  // Hook rule: open with the most detail-rich clip. An empty motion-blurred
  // perch (audit, hook score 2) measures near-zero edge density; a close-up
  // animal shot measures high. Sort by detail so the weakest clips are the
  // ones dropped by the 5-clip cap below.
  if (clips.length > 1) {
    const detail = new Map();
    for (const c of clips) {
      detail.set(c, (await regionStat(c, 'edgedetect')) || 0);
    }
    clips.sort((a, b) => detail.get(b) - detail.get(a));
  }

  // Countdown format: max 5 clips, 4-5s each (benchmark: 22s tight edit).
  // Drop the least detail-rich clips when more survive filtering.
  if (clips.length > 5) clips.length = 5;

  // Hook gate (audit Video 10: distant shaky owl opened the video). Detail
  // alone isn't enough — the opener must also be close (center-prominent)
  // and alive (motion). Promote the first clip that passes; if none do,
  // keep detail order.
  if (clips.length > 1) {
    for (let i = 0; i < clips.length; i++) {
      const motion = await regionStat(clips[i], 'tblend=all_mode=difference');
      const center = await regionStat(clips[i], 'crop=iw/2:ih/2:iw/4:ih/4,edgedetect');
      const full = await regionStat(clips[i], 'edgedetect');
      const prominent = center !== null && full !== null && full > 0.05 && center / full >= 0.6;
      if ((motion === null || motion >= 0.8) && prominent) {
        if (i > 0) clips.unshift(clips.splice(i, 1)[0]);
        break;
      }
    }
  }

  // Closing matters almost as much as the hook (audit: weakest clip ended
  // the video). Keep the best clip first, move the runner-up to the end,
  // and bury the weakest in the middle.
  if (clips.length >= 3) clips.push(clips.splice(1, 1)[0]);

  // Captions keyed by scene number survive the reordering above — caption
  // text must describe its actual clip (audit Video 10: planning-stage
  // captions drifted from the downloaded content). Falls back to the
  // positional captions array for old payloads.
  if (overlay && overlay.captions_by_scene) {
    overlay.captions = clips.map((f, i) => {
      const m = f.match(/scene_(\d+)_/);
      const byScene = m && overlay.captions_by_scene[String(parseInt(m[1], 10))];
      return byScene || (overlay.captions || [])[i] || '';
    });
  }

  // Auto-generated captions are gone with the vision layer (Phase 3): captions
  // are written by the user. In /build they come from the clip filenames; here
  // they must arrive in the payload, otherwise the list renders numbers only.

  // Total video length follows the subtitle track (story length), but cap
  // each clip at 5s — when few clips survive filtering, stretching them to
  // fill the target produces 12s+ static scenes (audit finding). A shorter,
  // well-paced video beats a padded one.
  const targetTotal = srtDuration(dir);
  const per = Math.min(targetTotal / clips.length, 5).toFixed(3);
  const total = Number(per) * clips.length;
  const assPath = (overlay && buildCountdownAss(dir, overlay, clips.length, Number(per), total))
    || writeTopCaptionAss(dir);

  // Hybrid audio mix (Baş Agent spec): clip audio is primary (~0.9), a
  // royalty-free music bed is secondary (~0.15). A clip whose audio is a loud
  // overlaid track (montage music / narration / countdown) is MUTED so only
  // natural ambient owl sound survives; the final mix is loudness-normalized.
  const keepAudio = [];
  const clipGain = [];
  for (const c of clips) {
    let m = { keep: false, gain: 0 };
    try { m = await measureClipAudio(c); } catch { /* unreadable audio -> mute */ }
    keepAudio.push(m.keep);
    clipGain.push(m.gain);
  }

  // Music off by default (user rule 2026-08-31) — legacy /run follows the same
  // rule as /build so the two paths cannot drift apart on sound.
  const bedFile = MUSIC_DEFAULT_ON
    ? (await sh(`ls /data/animal-rescue/_assets/music_bed.* 2>/dev/null | head -1 || true`)).trim()
    : '';
  const bedLead = await musicLeadOffset(bedFile);
  const inputs = clips.map(c => `-i ${shellQuote(c)}`).join(' ') +
    (bedFile ? ` -stream_loop -1 -i ${shellQuote(bedFile)}` : '');
  const parts = [];
  const pairs = [];
  clips.forEach((c, i) => {
    parts.push(`[${i}:v]trim=duration=${per},setpts=PTS-STARTPTS,fps=30,setsar=1,split=2[v${i}bgsrc][v${i}fgsrc]`);
    parts.push(`[v${i}bgsrc]scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,gblur=sigma=24,setsar=1[bg${i}]`);
    parts.push(`[v${i}fgsrc]scale=1080:1920:force_original_aspect_ratio=decrease,setsar=1[fg${i}]`);
    parts.push(`[bg${i}][fg${i}]overlay=(W-w)/2:(H-h)/2,setsar=1[v${i}]`);
    if (keepAudio[i]) {
      parts.push(`[${i}:a]atrim=duration=${per},asetpts=PTS-STARTPTS,aresample=44100,aformat=channel_layouts=stereo,volume=${clipGain[i]}dB,volume=0.9[a${i}]`);
    } else {
      parts.push(`anullsrc=r=44100:cl=stereo,atrim=duration=${per}[a${i}]`);
    }
    pairs.push(`[v${i}][a${i}]`);
  });
  const concat = `${pairs.join('')}concat=n=${clips.length}:v=1:a=1[vc][ac]`;
  const sub = `[vc]subtitles=${shellQuote(assPath)},setsar=1[vout]`;
  const bedIdx = clips.length;
  const audioChain = bedFile
    ? `${bedFilter(bedIdx, total, bedLead)};` +
      `[ac][bed]amix=inputs=2:duration=first:dropout_transition=0:normalize=0[amx];` +
      `[amx]alimiter=limit=0.891:level=disabled[aout]`
    : `[ac]alimiter=limit=0.891:level=disabled[aout]`;

  const cmd = `ffmpeg -y ${inputs} ` +
    `-filter_complex "${parts.join(';')};${concat};${sub};${audioChain}" ` +
    `-map '[vout]' -map '[aout]' ` +
    `-c:v libx264 -preset medium -crf 19 -pix_fmt yuv420p -c:a aac -b:a 192k ` +
    `-movflags +faststart ${shellQuote(`${dir}/output.mp4`)}`;

  await sh(cmd, { timeout: 300000 });
  try { await normalizeOutputTo14(`${dir}/output.mp4`); }
  catch (e) { console.log('final loudness pass failed: ' + e.message); }

  // Mark vault clips as used now that a video actually shipped (dedup budget
  // is spent on success only, never on a failed fetch/curate).
  try {
    const pickPath = `${dir}/_vault_pick.json`;
    if (fs.existsSync(pickPath)) {
      const ids = new Set(JSON.parse(fs.readFileSync(pickPath, 'utf8')));
      const vault = loadVault();
      let touched = false;
      for (const v of vault) if (ids.has(v.video_id)) {
        v.use_count = (v.use_count || 0) + 1;
        v.last_used = new Date().toISOString().slice(0, 10);
        (v.used_rows = v.used_rows || []).push({ row: String(row_number), date: new Date().toISOString() });
        touched = true;
      }
      if (touched) saveVault(vault);
    }
  } catch (e) { console.log('vault-usage mark skipped: ' + e.message); }

  return { success: true, output_path: `${dir}/output.mp4`, row_number, clips: clips.length, duration: total };
}

// ---- Clip vault (human-curated, Phase 3) ----
// Discovery only DOWNLOADS. Nothing is auto-rejected, nothing is auto-selected,
// nothing is auto-scored: the user is the single quality gate. Layout:
//   _vault/inbox/     downloads. The user reviews these and DELETES the junk,
//                     so whatever survives here is the approved pool. There is
//                     deliberately no separate approved/ folder: /build never
//                     read it, so it was a shelf with no job.
//   _vault/videos/<row - TITLE - LABEL>/
//                     one folder per video, COPIED (not moved) out of inbox so
//                     a clip can be reused later; each FILENAME (minus
//                     extension) IS that clip's on-screen caption
// Attribution survives the rename because the YouTube id is stamped into the
// mp4 `comment` tag at download time and read back by /build.
const VAULT_DIR = '/data/animal-rescue/_vault';
const VAULT_JSON = `${VAULT_DIR}/vault.json`;
const VAULT_INBOX = `${VAULT_DIR}/inbox`;
const VAULT_VIDEOS = `${VAULT_DIR}/videos`;
const VAULT_CLIPS = `${VAULT_DIR}/clips`;      // legacy pool (pre-Phase-3 downloads)
const MUSIC_DIR = '/data/animal-rescue/_assets/music';
const VIDEO_EXT_RE = /\.(mp4|mov|mkv|webm|m4v)$/i;
const ID_TAG = 'owlvault:';
// User rules (2026-08-05): the list always shows 5 ranks, but the video plays
// only 4 clips — #1 stays an unrevealed teaser. Title is picked at random from
// a pool when the folder name says AUTO; the bottom channel label was dropped.
const LIST_SLOTS = 5;
const MAX_CLIPS = LIST_SLOTS - 1;              // 4 clips fill a slot each, #1 never does
// Which list row each clip opens, in play order (user rule 2026-09-01). Not the
// old 5,4,3,2 countdown: the rows fill out of sequence so the next one cannot be
// guessed. #1 is absent on purpose — it stays an unrevealed teaser.
const REVEAL_ORDER = [2, 4, 5, 3];
const slotForClip = i => REVEAL_ORDER[i] || (LIST_SLOTS - i);
// Species-NEUTRAL headlines (user rule 2026-09-03): one video may now mix owls
// and cats, so a title that names a species would be wrong half the time. The
// owl-only titles were removed for exactly that reason — do not re-add them
// unless single-species videos come back.
const TITLE_POOL = [
  'TOP 5 CUTEST ANIMALS',
  'TOP 5 FUNNY ANIMALS',
  'TOP 5 CUTE ANIMAL MOMENTS',
  'TOP 5 DERPY PETS',
  'TOP 5 SLEEPY PETS',
  'TOP 5 GRUMPY PETS',
  'TOP 5 TINY PETS',
  'TOP 5 ANIMAL REACTIONS',
  'TOP 5 CUTEST PETS',
  'TOP 5 FUNNIEST PETS',
];
const AUTO_TITLE_RE = /^(AUTO|RANDOM)$/i;

const OWL_TARGETS = [
  'pet owl on hand', 'owl being petted', 'owl head scratches',
  'owl hand feeding', 'owl perched on arm', 'cute owl close up',
  'owl blinking close up', 'baby owl with owner', 'owl cuddling owner',
  'funny pet owl',
  'owlet cute fluffy', 'little owl pet', 'screech owl pet', 'owl on finger',
  'owl head tilt close up', 'owl preening feathers', 'owl yawning cute',
  'owl sleepy blinking', 'pet owl playing', 'owl scratching head paw',
  'baby owl fluffy close up', 'owl bonding owner', 'tame owl indoor',
  'owl enjoying pets', 'spectacled owl pet', 'burrowing owl cute',
  // Japanese pet-owl content is abundant and very cute-core (owl cafés, tame
  // companion owls) — a rich source of clean close-up clips.
  'フクロウ ペット', 'フクロウ なつく', 'フクロウ カフェ', 'コキンメフクロウ',
  'フクロウ かわいい', 'メンフクロウ ペット', 'アオバズク', 'フクロウ 撫でる',
  'ペット フクロウ 飼育', 'フクロウ 甘える',
  'owl on shoulder pet', 'owl gets head rubs', 'owl loves cuddles',
  'hand raised owl', 'owl wants attention', 'owl close up eyes blink',
  'baby owlet hand fed', 'owl happy chirping', 'domestic owl cute moments',
  'owl sanctuary handling',
];

// Second content line (user 2026-09-03): funny cats. Terms lean on the same
// thing that made the owl pool work — close-up, hand-interaction, reaction
// moments with the animal's OWN sound, not montage compilations (a compilation
// carries burned overlays and an overlaid music track, which the own-sound gate
// rejects anyway).
const CAT_TARGETS = [
  'funny cat close up', 'cat being petted purring', 'cat head scratches',
  'cat reaction funny', 'cat meowing close up', 'kitten cute close up',
  'cat gets belly rubs', 'cat surprised jump', 'cat sitting in box',
  'cat talking meow', 'cat grumpy face close up', 'cat stretching cute',
  'cat kneading blanket', 'cat purring loud', 'cat headbutt owner',
  'cat playing with toy funny', 'cat sleepy blinking', 'cat licking paw close up',
  'cat chirping birds window', 'cat begging for food funny',
  // Japanese cat content is as abundant and cute-core as the owl equivalent.
  '猫 かわいい', '猫 面白い', '子猫 かわいい', '猫 なでる', '猫 鳴く',
  'ねこ 甘える', '猫 リアクション',
  'cat wants attention', 'cat funny sound', 'cat close up eyes',
  'cat being brushed', 'cat sitting funny pose', 'cat zoomies funny',
];

// Back-compat: /fetch and the legacy chain still reference DISCOVER_TARGETS.
const DISCOVER_TARGETS = OWL_TARGETS;

// Which search terms a discovery sweep uses. `queries` (explicit list) wins,
// then `species`; default stays owl so old callers behave exactly as before.
const SPECIES_TARGETS = { owl: OWL_TARGETS, cat: CAT_TARGETS };
function discoveryQueries(species, queries) {
  if (Array.isArray(queries) && queries.length) return queries.map(String).filter(Boolean);
  const key = String(species || 'owl').toLowerCase();
  if (key === 'mixed' || key === 'all') {
    // Interleave so a capped sweep does not spend its whole budget on one species.
    const out = [];
    for (let i = 0; i < Math.max(OWL_TARGETS.length, CAT_TARGETS.length); i++) {
      if (OWL_TARGETS[i]) out.push(OWL_TARGETS[i]);
      if (CAT_TARGETS[i]) out.push(CAT_TARGETS[i]);
    }
    return out;
  }
  return SPECIES_TARGETS[key] || OWL_TARGETS;
}
const CC_LICENSE_RE = /creative commons|cc by/i;

function loadVault() {
  try {
    const v = JSON.parse(fs.readFileSync(VAULT_JSON, 'utf8').replace(/^﻿/, ''));
    return Array.isArray(v) ? v : [];
  } catch { return []; }
}
function saveVault(list) {
  fs.mkdirSync(VAULT_DIR, { recursive: true });
  fs.writeFileSync(VAULT_JSON, JSON.stringify(list, null, 1), 'utf8');
}

function listMediaFiles(dir) {
  try {
    return fs.readdirSync(dir).filter(f => VIDEO_EXT_RE.test(f)).sort();
  } catch { return []; }
}

function youtubeId(value) {
  const s = String(value || '').trim();
  const m = s.match(/(?:v=|youtu\.be\/|\/shorts\/|\/embed\/)([A-Za-z0-9_-]{6,})/);
  if (m) return m[1];
  return /^[A-Za-z0-9_-]{6,}$/.test(s) ? s : null;
}

// Read the source id back out of the container metadata, so a clip the user
// renamed to its caption can still be credited in attribution.txt.
async function sourceIdOf(file) {
  try {
    const raw = (await sh(`ffprobe -v error -show_entries format_tags=comment -of default=nw=1:nk=1 ${shellQuote(file)} 2>/dev/null || true`)).trim();
    const m = raw.match(new RegExp(ID_TAG + '([A-Za-z0-9_-]{6,})'));
    return m ? m[1] : null;
  } catch { return null; }
}

async function probeDuration(file) {
  const raw = (await sh(`ffprobe -v error -show_entries format=duration -of csv=p=0 ${shellQuote(file)} 2>/dev/null || true`)).trim();
  const d = parseFloat(raw);
  return Number.isFinite(d) && d > 0 ? d : 0;
}

// A clip must carry its OWN sound (user rule 2026-09-02): a silent source is
// never downloaded. Audio is the one thing the user cannot fix by trimming, so
// this is a HARD download gate, not a build-time warning. The threshold is the
// same mean_volume scale /build mutes on (see measureClipAudio): at or below
// this the track is digital silence or unusable hiss.
const OWN_SOUND_MIN_MEAN_DB = -50;

// Cheap own-sound probe for the download gate: audio stream present AND the
// track is not near-silent. No loudnorm pass here — the mute/gain decision
// still belongs to /build, this only answers "is there real sound at all".
async function ownSoundProfile(file) {
  const has = (await sh(`ffprobe -v error -select_streams a -show_entries stream=codec_type -of csv=p=0 ${shellQuote(file)} 2>/dev/null || true`)).trim().length > 0;
  if (!has) return { has: false, mean: null, ok: false };
  const vd = await sh(`ffmpeg -hide_banner -i ${shellQuote(file)} -af volumedetect -f null - 2>&1 | grep mean_volume || true`);
  const mm = vd.match(/mean_volume:\s*(-?\d+(?:\.\d+)?)/);
  const mean = mm ? parseFloat(mm[1]) : -99;
  return { has: true, mean, ok: mean > OWN_SOUND_MIN_MEAN_DB };
}

// Download-only discovery: search targets and/or explicit user URLs land in
// _vault/inbox untouched. No CONTENT gate — reviewing is the user's job — but
// a silent clip is rejected and deleted before the user ever sees it.
async function handleVaultDiscover(body) {
  const { target_count, per_query, allow_standard, urls, species, queries } = JSON.parse(body || '{}');
  const targets = discoveryQueries(species, queries);
  const wantTotal = Math.min(Math.max(target_count || 8, 1), 60);
  const perQ = Math.min(Math.max(per_query || 3, 1), 10);
  fs.mkdirSync(VAULT_INBOX, { recursive: true });
  const vault = loadVault();
  const haveIds = new Set(vault.map(v => v.video_id));
  for (const f of listMediaFiles(VAULT_INBOX)) haveIds.add(f.replace(VIDEO_EXT_RE, ''));
  const added = [], failed = [];
  const startT = Date.now();

  async function grab(c) {
    if (!c.id || haveIds.has(c.id)) return false;
    haveIds.add(c.id);
    const seg = `${VAULT_INBOX}/${c.id}.mp4`;
    // The user trims clips by hand, so keep real material: short videos come
    // down whole, long ones as a 30s window from the 25% mark.
    const dur = Number(c.dur) || 0;
    let section = '';
    if (dur > 120) {
      const start = Math.max(0, dur * 0.25);
      section = `--download-sections '*${start.toFixed(1)}-${Math.min(start + 30, dur).toFixed(1)}' --force-keyframes-at-cuts`;
    }
    try {
      await sh(`${YTDLP} ${shellQuote('https://www.youtube.com/watch?v=' + c.id)} ${section} -f 'bv*[height<=1920]+ba/b[acodec!=none]' --remux-video mp4 -o ${shellQuote(seg)} --no-playlist 2>/dev/null`, { timeout: 180000 });
    } catch { failed.push({ video_id: c.id, reason: 'download-failed' }); return false; }
    if (!fs.existsSync(seg)) { failed.push({ video_id: c.id, reason: 'no-file' }); return false; }
    try {
      const tagged = `${seg}.tag.mp4`;
      await sh(`ffmpeg -y -loglevel error -i ${shellQuote(seg)} -c copy -metadata comment=${shellQuote(ID_TAG + c.id)} -movflags +faststart ${shellQuote(tagged)} && mv ${shellQuote(tagged)} ${shellQuote(seg)}`);
    } catch { /* the id tag is a convenience; a missing tag only costs credit */ }
    // OWN-SOUND GATE. Runs before the vault record is written, so a rejected
    // clip leaves neither a file on disk nor a row in vault.json.
    let snd = { has: false, mean: null, ok: false };
    try { snd = await ownSoundProfile(seg); }
    catch { snd = { has: false, mean: null, ok: false }; }
    if (!snd.ok) {
      try { fs.unlinkSync(seg); } catch { /* already gone */ }
      failed.push({
        video_id: c.id,
        reason: snd.has ? `silent-source (mean ${snd.mean} dB)` : 'no-audio-stream',
      });
      return false;
    }
    const isCC = CC_LICENSE_RE.test(c.license || '') || CC_LICENSE_RE.test(c.title || '');
    const rec = {
      clip_id: c.id, video_id: c.id, file: seg, status: 'inbox',
      source_url: `https://www.youtube.com/watch?v=${c.id}`,
      channel: c.uploader || '', title: c.title || '',
      license: isCC ? 'CC BY' : (c.license || 'standard'),
      attribution: `"${c.title || ''}" by ${c.uploader || ''} (https://www.youtube.com/watch?v=${c.id})`,
      width: c.w || 0, height: c.h || 0, vertical: !!(c.h && c.w && c.h > c.w),
      duration: await probeDuration(seg),
      audio_mean_db: snd.mean,
      // >= -20 dB is usually an overlaid music/narration track: the clip has
      // sound, so it passes the download gate, but /build will mute it. Flagged
      // here so the user can see it while curating instead of after a build.
      audio_note: snd.mean >= -20 ? 'loud — likely overlaid music/narration, /build will mute it' : 'own ambient sound',
      species: String(species || 'owl').toLowerCase(),   // which content line this sweep was for
      added: new Date().toISOString().slice(0, 10),
    };
    vault.push(rec); added.push(rec);
    // Save after EVERY clip, not once at the end: a restart / timeout / killed
    // connection mid-sweep used to leave downloaded files on disk with no
    // vault record, so their source URL and licence were lost.
    try { saveVault(vault); } catch (e) { console.log('vault save failed: ' + e.message); }
    return true;
  }

  // 1) Explicit URLs the user handed over always run, ignoring the search cap.
  for (const u of (Array.isArray(urls) ? urls : [])) {
    const id = youtubeId(u);
    if (!id) { failed.push({ video_id: String(u), reason: 'unrecognised-url' }); continue; }
    let meta = { id };
    try {
      const out = await sh(`${YTDLP} ${shellQuote('https://www.youtube.com/watch?v=' + id)} --no-download --no-playlist --print '%(duration)s\t%(width)s\t%(height)s\t%(title)s\t%(uploader)s\t%(license)s' 2>/dev/null`, { timeout: 60000 });
      const [d, w, h, title, uploader, license] = out.trim().split('\t');
      meta = { id, dur: parseFloat(d), w: parseInt(w, 10), h: parseInt(h, 10), title, uploader, license };
    } catch { /* metadata lookup failed; download anyway */ }
    await grab(meta);
  }

  // 2) Automatic search sweep.
  for (const target of targets) {
    if (added.length >= wantTotal) break;
    if (Date.now() - startT > 9 * 60 * 1000) break;   // stay inside the HTTP read timeout; call again to go deeper
    const searches = [`https://www.youtube.com/results?search_query=${encodeURIComponent(target)}&sp=${CC_SP}`];
    if (allow_standard) searches.push(`https://www.youtube.com/results?search_query=${encodeURIComponent(target)}`);
    const seen = [];
    for (const url of searches) {
      try {
        const out = await sh(`${YTDLP} ${shellQuote(url)} --playlist-end 25 --no-download --print '%(id)s\t%(duration)s\t%(width)s\t%(height)s\t%(title)s\t%(uploader)s\t%(license)s' 2>/dev/null`, { timeout: 60000 });
        out.trim().split('\n').filter(Boolean).forEach(l => {
          const [id, dur, w, h, title, uploader, license] = l.split('\t');
          if (id) seen.push({ id, dur: parseFloat(dur), w: parseInt(w, 10), h: parseInt(h, 10), title, uploader, license });
        });
      } catch { /* search failed */ }
    }
    let picks = 0;
    for (const c of seen) {
      if (added.length >= wantTotal || picks >= perQ) break;
      if (!c.dur || c.dur < 3 || c.dur > 1800) continue;
      if (await grab(c)) picks++;
    }
  }

  saveVault(vault);
  await sh(`chmod -R 777 ${VAULT_DIR} 2>/dev/null || true`);
  return {
    success: true, added: added.length, failed: failed.length,
    inbox_total: listMediaFiles(VAULT_INBOX).length,
    inbox_after: listMediaFiles(VAULT_INBOX).length,
    added_clips: added.map(r => ({ video_id: r.video_id, title: r.title, channel: r.channel, license: r.license, duration: r.duration, vertical: r.vertical, audio_mean_db: r.audio_mean_db, audio_note: r.audio_note })),
    rejected_silent: failed.filter(f => /no-audio-stream|silent-source/.test(f.reason)).length,
    own_sound_gate: `every kept clip has its own sound (mean_volume > ${OWN_SOUND_MIN_MEAN_DB} dB); silent sources are deleted, not stored`,
    species: String(species || 'owl').toLowerCase(),
    queries_used: targets.length,
    failed_sample: failed.slice(0, 12),
    next_step: `review ${VAULT_INBOX}, delete the junk, copy keepers into a _vault/videos/<row - TITLE - LABEL>/ folder`,
  };
}

// Snapshot of the human-curated state: what is in the pool, which video
// folders are ready to build, which music exists.
async function handleVaultList() {
  const inbox = listMediaFiles(VAULT_INBOX);
  const meta = new Map(loadVault().map(v => [v.video_id, v]));
  let folders = [];
  try {
    folders = fs.readdirSync(VAULT_VIDEOS, { withFileTypes: true })
      .filter(d => d.isDirectory())
      .map(d => {
        const parts = d.name.split(' - ').map(s => s.trim()).filter(Boolean);
        return {
          folder: d.name, row: parts[0] || '', title: parts[1] || '', label: parts[2] || '',
          clips: listMediaFiles(`${VAULT_VIDEOS}/${d.name}`).length,
        };
      });
  } catch { /* no videos dir yet */ }
  // THE POOL IS EVERY LOOSE CLIP IN _vault/videos (user rule 2026-09-08).
  // Folders are builds, not pool members; a loose file is a pool member, full
  // stop. `mean_db` is reported so the caller can see how loud a clip is, but
  // it decides NOTHING — there is no own_sound verdict any more and no clip is
  // marked unbuildable. The engine does not re-filter what the human approved.
  const poolFiles = listMediaFiles(VAULT_VIDEOS);
  const pool = [];
  for (const f of poolFiles) {
    let mean = null, has = false;
    try { const pr = await ownSoundProfile(`${VAULT_VIDEOS}/${f}`); mean = pr.mean; has = pr.has; }
    catch { /* unreadable -> report as unknown */ }
    pool.push({
      file: f, mean_db: mean, buildable: true,
      note: !has ? 'no audio stream — builds silent' : 'own sound plays',
    });
  }

  return {
    success: true,
    inbox: inbox.length,
    pool_clips_total: pool.length,
    pool_clips_buildable: pool.length,   // all of them (user rule 2026-09-08)
    pool_clips: pool,
    inbox_clips: inbox.map(f => {
      const m = meta.get(f.replace(VIDEO_EXT_RE, ''));
      return { file: f, title: m ? m.title : '', channel: m ? m.channel : '', license: m ? m.license : '' };
    }),
    video_folders: folders,
    music_tracks: listMusic().map(t => t.split('/').pop()),
    legacy_clips: listMediaFiles(VAULT_CLIPS).length,
  };
}

function listMusic() {
  try {
    return fs.readdirSync(MUSIC_DIR)
      .filter(f => /\.(mp3|m4a|aac|wav|ogg|opus)$/i.test(f)).sort()
      .map(f => `${MUSIC_DIR}/${f}`);
  } catch { return []; }
}

// MUSIC OFF by default (user rule 2026-09-03, reinstating the 2026-08-31 rule
// and replacing the bed-at-0.25 setting of 2026-09-01): a video plays the clips'
// own sound and nothing else.
//
// Why the 2026-09-01 objection no longer applies: the bed came back because the
// mute gate silenced clips and left dead air (test221 opened on 6.02s of
// silence). Since the own-sound gate (2026-09-02) a clip that would be muted
// cannot enter a build at all, so a music-free mix has no silence to cover.
//
// `music: "<file>"` still forces a bed for a deliberate one-off; BED_VOLUME
// below stays as the level such a bed would use.
const MUSIC_DEFAULT_ON = false;
// 0.15 -> 0.075 -> 0.09 -> 0.25 (user 2026-09-01). The earlier numbers were all
// set by feel and every one of them landed inaudible: measured against the clip
// audio (clips normalized to -20 LUFS, then x0.9), a 0.09 bed sits 18.7 dB down
// and 0.15 sits 14.3 dB down, so the music vanished the moment a clip made any
// sound. 0.25 puts it 9.8 dB under — present as a floor, still clearly behind
// the clips. Set this from the ratio table, never by halving/doubling blind.
const BED_VOLUME = 0.25;

// Explicit track wins; otherwise rotate so two consecutive videos never share
// a bed. Falls back to the single legacy _assets/music_bed.* if the folder is
// empty, and to no music at all if there is nothing to play.
async function pickMusic(explicit) {
  if (explicit === false || explicit === 'none' || explicit === '') return null;
  if (!explicit && !MUSIC_DEFAULT_ON) return null;   // clips' own audio only
  const tracks = listMusic();
  if (explicit) {
    const hit = tracks.find(t => t.endsWith('/' + explicit));
    if (hit) return hit;
    if (fs.existsSync(explicit)) return explicit;
    throw new Error(`music "${explicit}" not found in ${MUSIC_DIR}`);
  }
  if (!tracks.length) {
    const legacy = (await sh(`ls /data/animal-rescue/_assets/music_bed.* 2>/dev/null | head -1 || true`)).trim();
    return legacy || null;
  }
  const statePath = `${MUSIC_DIR}/.rotation.json`;
  let last = -1;
  try { last = JSON.parse(fs.readFileSync(statePath, 'utf8')).last; } catch { /* first run */ }
  const idx = (Number.isInteger(last) ? last + 1 : 0) % tracks.length;
  try { fs.writeFileSync(statePath, JSON.stringify({ last: idx, track: tracks[idx].split('/').pop() })); } catch { /* read-only fs */ }
  return tracks[idx];
}

// Music must be audible from frame 1 (user rule 2026-08-31). A downloaded bed
// often opens with silence or a fade-in — music_bed.m4a carries 5.28s of digital
// silence — and playing it from t=0 means the video starts bare and the track
// only arrives a third of the way in. Measure that lead-in once per build and
// skip it in the filter graph, so every bed enters on the first frame.
// Returns seconds to drop from the head (0 when the track already starts loud).
const MUSIC_LEAD_SCAN_S = 30;       // beds start within the first half minute
const MUSIC_LEAD_MAX_S = 20;        // beyond this it is not a fade-in, leave it
async function musicLeadOffset(file) {
  if (!file) return 0;
  try {
    const out = await sh(
      `ffmpeg -hide_banner -t ${MUSIC_LEAD_SCAN_S} -i ${shellQuote(file)} ` +
      `-af silencedetect=noise=-50dB:d=0.3 -f null - 2>&1 | grep silence_ || true`);
    // Only a silence block that starts at the very head counts as a lead-in.
    const first = out.match(/silence_start:\s*(-?\d+(?:\.\d+)?)[\s\S]*?silence_end:\s*(\d+(?:\.\d+)?)/);
    if (!first || parseFloat(first[1]) > 0.05) return 0;
    const lead = parseFloat(first[2]);
    if (!Number.isFinite(lead) || lead <= 0.05 || lead > MUSIC_LEAD_MAX_S) return 0;
    return Number(lead.toFixed(3));
  } catch { return 0; }              // unreadable -> play the bed as-is
}

// Bed branch of the audio graph, shared by /build and legacy /run: drop the
// lead-in, restamp to zero, pad in case the track is shorter than the video,
// cut to length, duck under the clip audio.
function bedFilter(bedIdx, total, lead, vol = BED_VOLUME) {
  const head = lead > 0 ? `atrim=start=${lead.toFixed(3)},asetpts=PTS-STARTPTS,` : '';
  return `[${bedIdx}:a]${head}aresample=44100,aformat=channel_layouts=stereo,` +
         `apad,atrim=duration=${total.toFixed(3)},asetpts=PTS-STARTPTS,volume=${vol}[bed]`;
}

function writeEditScoreForm(dir, info) {
  const path = `${dir}/edit_score.md`;
  if (fs.existsSync(path)) return path;    // never overwrite a filled-in form
  const lines = [
    `# Edit Score — ${info.folder}`,
    '',
    `Video: \`${info.row}/output.mp4\` · ${info.clips} klip · ${info.duration.toFixed(1)}s · müzik: ${info.music || 'yok'}`,
    `Kuruldu: ${new Date().toISOString().slice(0, 16).replace('T', ' ')}`,
    '',
    'Her ekseni 1-10 puanla ve altına tek cümle not yaz. Boş bırakılan eksen ölçülmemiş sayılır.',
    '',
    '## 1. Ritim & sıra',
    'Puan: ',
    'Not: ',
    '',
    '## 2. Overlay & yazı düzeni',
    'Puan: ',
    'Not: ',
    '',
    '## 3. Kadraj & geçişler',
    'Puan: ',
    'Not: ',
    '',
    '## 4. Müzik & ses',
    'Puan: ',
    'Not: ',
    '',
    '## Ortalama: ',
    '## Bir sonraki videoda düzeltilecek TEK şey: ',
    '',
  ];
  fs.writeFileSync(path, lines.join('\n'), 'utf8');
  return path;
}

// Clip-to-clip loudness match. The final mix is already normalized to -14 LUFS,
// but that levels the timeline as a WHOLE: a quiet clip sitting next to a loud
// one still makes the viewer reach for the volume knob. So every clip is
// measured and given a static gain toward a common mean before the concat.
// Static measured gain, not per-clip loudnorm: single-pass loudnorm ramps its
// gain in at the head of the chain, which is audible on 5-30s clips.
// The gain is computed from integrated LUFS, not from RMS mean_volume: matching
// RMS left an audible 5.1 LU spread between clips because loudness is perceptual
// and RMS is not. mean_volume still decides the MUTE, since that threshold was
// tuned on it.
const CLIP_TARGET_LUFS = -20;      // every kept clip is pulled to this
const CLIP_MAX_GAIN_DB = 12;       // cap: lifting further just raises hiss
const CLIP_HEADROOM_DB = -1;       // keep peaks under 0 dBFS going into the mix

function clipGainDb(lufs, tp) {
  if (!Number.isFinite(lufs)) return 0;
  let g = CLIP_TARGET_LUFS - lufs;
  g = Math.max(-CLIP_MAX_GAIN_DB, Math.min(CLIP_MAX_GAIN_DB, g));
  if (Number.isFinite(tp)) g = Math.min(g, CLIP_HEADROOM_DB - tp);
  return Number(g.toFixed(2));
}

// Measure one clip: the level match comes from here.
//
// NO SECONDARY FILTERING (user rule 2026-09-08). The pool is every loose clip
// in _vault/videos and the user already approved it; the engine does not judge
// a clip's audio a second time. Every clip that HAS an audio stream plays its
// own sound, matched to the common level. The old -50 < mean < -20 dB window
// muted loud clips as "overlaid music/narration" and near-silent ones as
// "nothing worth keeping" — that was the engine overruling the human's pick,
// and it shrank a 42-clip pool to 29. Removed. `mean` is still measured and
// reported, as information only.
async function measureClipAudio(file) {
  const has = (await sh(`ffprobe -v error -select_streams a -show_entries stream=codec_type -of csv=p=0 ${shellQuote(file)}`)).trim().length > 0;
  if (!has) return { keep: false, gain: 0, mean: null, lufs: null };
  const vd = await sh(`ffmpeg -hide_banner -i ${shellQuote(file)} -af volumedetect -f null - 2>&1 | grep mean_volume || true`);
  const mm = vd.match(/mean_volume:\s*(-?\d+(?:\.\d+)?)/);
  const mean = mm ? parseFloat(mm[1]) : -99;
  const keep = true;   // audio stream present -> it plays. No level gate.
  let lufs = null, tp = NaN;
  try {
    const ln = await sh(`ffmpeg -hide_banner -i ${shellQuote(file)} -af loudnorm=I=${CLIP_TARGET_LUFS}:TP=-1.5:LRA=11:print_format=json -f null - 2>&1 | tail -20`);
    const j = ln.match(/\{[\s\S]*\}/);
    if (j) {
      const p = JSON.parse(j[0]);
      lufs = parseFloat(p.input_i);
      tp = parseFloat(p.input_tp);
    }
  } catch { /* fall through: no measurement -> no gain, clip plays as-is */ }
  return { keep, gain: clipGainDb(lufs, tp), mean, lufs };
}

// Land the finished file ON -14 LUFS. The loudnorm inside the render graph is
// single-pass: it works from a running estimate and lands 2-4 LU short (-16.6
// measured on a 4-clip build). This is the standard second pass — measure the
// rendered mix, feed the numbers back, re-encode audio only with the video
// stream copied, so it costs seconds and cannot change a single frame.
async function measureLufs(file) {
  const out = await sh(`ffmpeg -hide_banner -i ${shellQuote(file)} -af ebur128=peak=true:framelog=quiet -f null - 2>&1 | tail -25`);
  const i = out.match(/I:\s*(-?\d+(?:\.\d+)?)\s*LUFS/);
  const p = out.match(/Peak:\s*(-?\d+(?:\.\d+)?)\s*dBFS/);
  return { lufs: i ? parseFloat(i[1]) : null, peak: p ? parseFloat(p[1]) : null };
}

async function normalizeOutputTo14(outFile) {
  const before = await measureLufs(outFile);
  if (!Number.isFinite(before.lufs) || before.lufs < -60) return null;   // silent
  // A plain measured gain, NOT loudnorm. loudnorm=linear=true silently falls
  // back to its DYNAMIC mode whenever the linear gain would breach the true-peak
  // target, and that per-moment gain riding put a 3-4 LU swing back between
  // clips that had just been matched. A single volume gain cannot do that; the
  // limiter after it only touches peaks, at -1.5 dBFS so the AAC encoder's
  // overshoot still lands under 0.
  const gain = Number((-14 - before.lufs).toFixed(2));
  // alimiter caps SAMPLE peaks. True (inter-sample) peaks read ~1.5 dB higher on
  // dense material, so a -1.5 dBFS sample ceiling measures ~0 dBFS true peak —
  // exactly what row test229 did. The knob is therefore the LIMITER CEILING, not
  // the gain: trimming gain only made the file quieter while the limiter kept
  // pushing peaks back up to its own ceiling (-17.7 LUFS and still 0 dBFS).
  // Start at -2 dBFS, measure, and lower the ceiling by the overshoot if needed.
  const TP_CEILING = -0.5;
  let limitDb = -2.0;
  let after = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    const tmp = `${outFile}.ln.mp4`;
    const limit = Math.pow(10, limitDb / 20).toFixed(4);
    await sh(`ffmpeg -y -loglevel error -i ${shellQuote(outFile)} -c:v copy ` +
      `-af volume=${gain}dB,alimiter=limit=${limit}:level=disabled ` +
      `-c:a aac -b:a 192k -movflags +faststart ${shellQuote(tmp)}`, { timeout: 300000 });
    const m = await measureLufs(tmp);
    const last = attempt === 2;
    if (!Number.isFinite(m.peak) || m.peak <= TP_CEILING || last) {
      await sh(`mv ${shellQuote(tmp)} ${shellQuote(outFile)}`);   // outFile untouched until a take passes
      after = m;
      break;
    }
    limitDb = Number((limitDb - (m.peak - TP_CEILING) - 0.3).toFixed(2));
    await sh(`rm -f ${shellQuote(tmp)}`);
  }
  if (!after) after = await measureLufs(outFile);
  return {
    before_lufs: before.lufs, gain_db: gain, target_lufs: -14,
    limiter_ceiling_dbfs: limitDb,
    measured_lufs: after.lufs, true_peak_dbfs: after.peak,
  };
}

// Build one video from a hand-assembled folder.
// The user chose the clips, trimmed them and named them; /build only edits:
// order (hook first, runner-up last; slots follow REVEAL_ORDER), 1080x1920 blur-bar fit, countdown
// overlay from the filenames, hybrid audio. It never cuts and never drops.
async function handleBuild(body) {
  const { folder, highlight, music, overwrite, allow_silent_clips } = JSON.parse(body || '{}');
  if (!folder || /[\\/]/.test(folder)) throw new Error('folder required: a directory name under _vault/videos');
  const src = `${VAULT_VIDEOS}/${folder}`;
  if (!fs.existsSync(src)) throw new Error(`no such video folder: ${src}`);

  // "216 - AUTO" -> row / random title; "216 - TOP 5 GRUMPY OWLS" -> fixed title.
  // A third " - LABEL" part still parses for old folders, but the user rule
  // (2026-09-01) is that no label is written any more.
  const parts = folder.split(' - ').map(s => s.trim()).filter(Boolean);
  const row_number = parts[0];
  let title = parts[1] || '';
  const label = parts[2] || '';
  if (!validRow(row_number) || !title) {
    throw new Error(`folder name must be "<row> - <TITLE>" or "<row> - <TITLE> - <LABEL>"; got "${folder}"`);
  }
  // "<row> - AUTO" picks a random headline from the pool (user rule): the
  // titles rotate so the channel does not ship the same header every time.
  const title_source = AUTO_TITLE_RE.test(title) ? 'random' : 'folder';
  if (title_source === 'random') title = TITLE_POOL[Math.floor(Math.random() * TITLE_POOL.length)];

  const names = listMediaFiles(src);
  // A truncated/unreadable clip STOPS the build (user rule: never drop a clip
  // the caller put in the folder without saying so). This used to filter them
  // out silently, which shipped a 3-clip video from a 4-clip folder.
  const broken = names.filter(n => {
    try { return fs.statSync(`${src}/${n}`).size <= 10000; } catch { return true; }
  });
  if (broken.length) {
    throw new Error(`unreadable or truncated clips (<=10KB): ${broken.join(', ')} — fix or remove them, the build never drops a clip silently`);
  }
  let clips = names
    .map(n => `${src}/${n}`)
    .map(f => ({
      file: f,
      // filename IS the caption; an optional "01_" ordering prefix is dropped
      caption: f.split('/').pop().replace(VIDEO_EXT_RE, '').replace(/^\d{1,2}[_.]\s*/, '').trim(),
    }));
  if (clips.length < 3) throw new Error(`countdown format needs >= 3 clips; folder has ${clips.length}`);
  // User rule (2026-08-05): a countdown short is at most 5 clips. More than
  // that overflows the on-screen list (row test217: 35 clips, only 17 fit) and
  // pushes the runtime past the 180s Shorts ceiling.
  if (clips.length > MAX_CLIPS) {
    throw new Error(`max ${MAX_CLIPS} clips per video (user rule: ${LIST_SLOTS} ranks listed, #1 stays a teaser); folder has ${clips.length} — remove ${clips.length - MAX_CLIPS}`);
  }
  // Captions must be English (user rule). Non-ASCII letters mean the source
  // filename was never translated. This catches Turkish diacritics, not every
  // untranslated word — the agent is still responsible for the wording.
  const nonEnglish = clips.map(c => c.caption).filter(c => /[^\x00-\x7F]/.test(c));
  if (nonEnglish.length) {
    throw new Error(`captions must be English; non-ASCII found: ${nonEnglish.join(', ')}`);
  }

  // Order rule (user decision): the most alive clip opens as the hook, the
  // runner-up plays LAST. Last position is not rank #1 — REVEAL_ORDER puts the
  // 4th clip in slot #3 and #1 is never revealed (teaser).
  if (clips.length > 1) {
    for (const c of clips) c.motion = (await regionStat(c.file, 'tblend=all_mode=difference')) || 0;
    clips.sort((a, b) => b.motion - a.motion);
    if (clips.length >= 3) clips.push(clips.splice(1, 1)[0]);
  }

  // No trimming: every clip plays at its own full length (the user cuts).
  let total = 0;
  const reveals = [];
  for (const c of clips) {
    reveals.push(total);
    c.duration = await probeDuration(c.file);
    if (!c.duration) throw new Error(`unreadable duration: ${c.file}`);
    total += c.duration;
  }

  const dir = `/data/animal-rescue/${row_number}`;
  const outFile = `${dir}/output.mp4`;
  if (fs.existsSync(outFile) && !overwrite) {
    throw new Error(`${outFile} already exists — pass overwrite:true to replace it`);
  }
  await sh(`mkdir -p ${shellQuote(dir)}`);

  const assPath = buildCountdownAss(dir, {
    title, label, highlight: highlight || '',
    captions: clips.map(c => c.caption),
  }, clips.length, reveals, total);
  if (!assPath) throw new Error('overlay build failed (no title and no captions)');

  // Hybrid audio: clip ambient is primary, the music bed sits under it. A clip
  // whose own audio is a loud overlaid track (montage music / narration) is
  // muted so only natural sound survives; kept clips are matched to a common
  // level, then the whole mix is loudness-normalized to -14 LUFS.
  const keepAudio = [];
  const clipGain = [];
  const clipLufs = [];
  const clipMean = [];
  for (const c of clips) {
    let m = { keep: false, gain: 0, lufs: null, mean: null };
    try { m = await measureClipAudio(c.file); } catch { /* unreadable audio -> mute */ }
    keepAudio.push(m.keep);
    clipGain.push(m.gain);
    clipLufs.push(m.lufs);
    clipMean.push(m.mean);
  }

  // NO OWN-SOUND GATE (user rule 2026-09-08, supersedes the 2026-09-02 gate).
  // The pool is the user's approved set; the engine does not reject a clip on
  // its audio level. The only clip that carries no sound is one with no audio
  // stream at all, and that is reported, not refused.
  const mutedClips = clips.map((c, i) => ({ c, i })).filter(x => !keepAudio[x.i]).map(x => ({
    caption: x.c.caption, file: x.c.file.split('/').pop(),
    mean_db: clipMean[x.i], reason: 'no audio stream',
  }));

  const bedFile = await pickMusic(music);
  const bedLead = await musicLeadOffset(bedFile);

  // Where the clips' own sound drops out — either the source is silent or the
  // mute gate cut an overlaid music/narration track. Reported so the caller
  // knows what the mix does; the clip choice is theirs and is never second-
  // guessed here (the pool is already the user's approved set).
  const silentSpans = [];
  let at = 0;
  clips.forEach((c, i) => {
    if (!keepAudio[i]) {
      silentSpans.push({
        clip: i + 1, caption: c.caption,
        from: Number(at.toFixed(2)), to: Number((at + c.duration).toFixed(2)),
        reason: clipMean[i] == null ? 'no audio stream'
          : clipMean[i] >= -20 ? `overlaid music/narration (mean ${clipMean[i]} dB)`
          : `near-silent source (mean ${clipMean[i]} dB)`,
      });
    }
    at += c.duration;
  });
  const silentSeconds = silentSpans.reduce((s, x) => s + (x.to - x.from), 0);

  const inputs = clips.map(c => `-i ${shellQuote(c.file)}`).join(' ') +
    (bedFile ? ` -stream_loop -1 -i ${shellQuote(bedFile)}` : '');
  const parts2 = [];
  const pairs = [];
  clips.forEach((c, i) => {
    const d = c.duration.toFixed(3);
    parts2.push(`[${i}:v]setpts=PTS-STARTPTS,fps=30,setsar=1,split=2[v${i}bgsrc][v${i}fgsrc]`);
    parts2.push(`[v${i}bgsrc]scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,gblur=sigma=24,setsar=1[bg${i}]`);
    parts2.push(`[v${i}fgsrc]scale=1080:1920:force_original_aspect_ratio=decrease,setsar=1[fg${i}]`);
    parts2.push(`[bg${i}][fg${i}]overlay=(W-w)/2:(H-h)/2,setsar=1[v${i}]`);
    if (keepAudio[i]) {
      parts2.push(`[${i}:a]atrim=duration=${d},asetpts=PTS-STARTPTS,aresample=44100,aformat=channel_layouts=stereo,apad,atrim=duration=${d},volume=${clipGain[i]}dB,volume=0.9[a${i}]`);
    } else {
      parts2.push(`anullsrc=r=44100:cl=stereo,atrim=duration=${d}[a${i}]`);
    }
    pairs.push(`[v${i}][a${i}]`);
  });
  const concat = `${pairs.join('')}concat=n=${clips.length}:v=1:a=1[vc][ac]`;
  const sub = `[vc]subtitles=${shellQuote(assPath)},setsar=1[vout]`;
  const bedIdx = clips.length;
  // No loudnorm here on purpose. Single-pass loudnorm is DYNAMIC: it lifts quiet
  // stretches and ducks loud ones as it goes, which re-created the clip-to-clip
  // level swing the measured gains had just removed (5 LU of it). This stage only
  // limits for safety; all loudness normalization happens in the linear second
  // pass on the finished file, which cannot change clips relative to each other.
  const audioChain = bedFile
    ? `${bedFilter(bedIdx, total, bedLead)};` +
      `[ac][bed]amix=inputs=2:duration=first:dropout_transition=0:normalize=0[amx];` +
      `[amx]alimiter=limit=0.891:level=disabled[aout]`
    : `[ac]alimiter=limit=0.891:level=disabled[aout]`;

  const cmd = `ffmpeg -y ${inputs} ` +
    `-filter_complex "${parts2.join(';')};${concat};${sub};${audioChain}" ` +
    `-map '[vout]' -map '[aout]' ` +
    `-c:v libx264 -preset medium -crf 19 -pix_fmt yuv420p -c:a aac -b:a 192k ` +
    `-movflags +faststart ${shellQuote(outFile)}`;
  await sh(cmd, { timeout: 600000 });

  let loudness = null;
  try { loudness = await normalizeOutputTo14(outFile); }
  catch (e) { console.log('final loudness pass failed, keeping single-pass mix: ' + e.message); }

  // Attribution from the stamped source ids (survives the caption rename).
  const vaultMeta = new Map(loadVault().map(v => [v.video_id, v]));
  const attribution = [];
  for (let i = 0; i < clips.length; i++) {
    // Prefer the stamped tag; fall back to the filename for clips downloaded
    // before tagging existed (they are still named after their video id).
    const id = (await sourceIdOf(clips[i].file))
      || clips[i].file.split('/').pop().replace(VIDEO_EXT_RE, '');
    const m = id ? vaultMeta.get(id) : null;
    attribution.push(m
      ? `Scene ${i + 1}: ${m.attribution} [${m.license}]`
      : `Scene ${i + 1}: ${clips[i].caption} [source unknown — clip carries no vault id]`);
  }
  fs.writeFileSync(`${dir}/attribution.txt`, attribution.join('\n') + '\n', 'utf8');

  const manifest = {
    folder, row_number, title, title_source, label,
    list_slots: LIST_SLOTS,
    teaser_rank: 1,          // shown as a number, never captioned
    music: bedFile ? bedFile.split('/').pop() : null,
    duration: Number(total.toFixed(2)),
    built_at: new Date().toISOString(),
    clips: clips.map((c, i) => ({
      order: i + 1, rank: slotForClip(i), caption: c.caption,
      source_file: c.file.split('/').pop(),
      duration: Number(c.duration.toFixed(2)),
      motion: c.motion == null ? null : Number(c.motion.toFixed(3)),
      audio_kept: keepAudio[i],
      audio_lufs_in: clipLufs[i] == null ? null : Number(clipLufs[i].toFixed(1)),
      audio_gain_db: keepAudio[i] ? clipGain[i] : null,
    })),
    audio: {
      clip_target_lufs: CLIP_TARGET_LUFS,
      output_lufs: -14,
      music_lead_trimmed_s: bedLead,   // silence cut off the head of the bed
      music_starts_at_s: bedFile ? 0 : null,   // rule: a bed, if any, plays from frame 1
      music_bed_volume: bedFile ? BED_VOLUME : null,   // 0.25 = user-approved level (test226), ~9.8 dB under the clips
      silent_spans: silentSpans,       // stretches with no sound at all (no bed to cover them)
      silent_seconds: Number(silentSeconds.toFixed(2)),
      own_sound_gate: 'removed (user rule 2026-09-08) — no secondary audio filtering; every pool clip is buildable',
      final_pass: loudness,   // null = second pass skipped, mix is single-pass
    },
  };
  fs.writeFileSync(`${dir}/build.json`, JSON.stringify(manifest, null, 1), 'utf8');
  const scorePath = writeEditScoreForm(dir, { folder, row: row_number, clips: clips.length, duration: total, music: manifest.music });
  await sh(`chmod -R 777 ${shellQuote(dir)} 2>/dev/null || true`);

  return {
    success: true, row_number, folder, title, title_source, label,
    output_path: outFile, clips: clips.length, duration: manifest.duration,
    music: manifest.music, edit_score_form: scorePath,
    order: manifest.clips.map(c => `#${c.rank} ${c.caption}`),
    // Surfaced, not buried in the manifest: dead air is the one defect of a
    // no-music build and it has to be visible without opening the file.
    ...(silentSpans.length ? {
      // Informational only (user rule 2026-09-01): the pool is the user's own
      // curated set, so the engine reports what the mix will sound like and
      // does not tell the caller to change their clips.
      warning: `${silentSeconds.toFixed(2)}s of ${manifest.duration}s has no clip audio` +
        (bedFile ? ' — music bed plays alone there' : ' — dead air, no bed'),
      silent_spans: silentSpans.map(s => `#${slotForClip(s.clip - 1)} "${s.caption}" ${s.from}-${s.to}s — ${s.reason}`),
    } : {}),
  };
}

// Phase 3 endpoints. /vault-discover downloads, the user curates by moving
// files, /build edits one hand-assembled folder. /fetch and /run are the
// legacy auto-search chain, kept working but no longer part of the flow.
const routes = {
  '/mkdir': handleMkdir,
  '/vault-discover': handleVaultDiscover,
  '/vault-list': handleVaultList,
  '/build': handleBuild,
  '/fetch': handleFetch,
  '/run': handleRun,
};

http.createServer(async (req, res) => {
  if (req.method === 'GET' && req.url === '/health') {
    jsonRes(res, 200, { ok: true });
    return;
  }

  const handler = req.method === 'POST' && routes[req.url];
  if (!handler) {
    res.writeHead(404);
    res.end();
    return;
  }

  const body = await readBody(req);
  try {
    jsonRes(res, 200, await handler(body));
  } catch (e) {
    jsonRes(res, 500, { success: false, error: e.message, stderr: e.stderr ? e.stderr.toString() : null });
  }
}).listen(3939, () => console.log('ffmpeg-runner listening on 3939'));
