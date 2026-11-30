const express = require("express");
const cors = require("cors");
const path = require("path");
const fs = require("fs");
const os = require("os");
const fsp = require("fs/promises");
const crypto = require("crypto");
const { spawn } = require("child_process");
const { bundle } = require("@remotion/bundler");
const { renderMedia, selectComposition } = require("@remotion/renderer");
const ffmpegPath = require("ffmpeg-static");
const { S3Client, PutObjectCommand, GetObjectCommand } = require("@aws-sdk/client-s3");
const { getSignedUrl } = require("@aws-sdk/s3-request-presigner");

const app = express();
app.use(cors());
app.use(express.json({ limit: "10mb" }));

const PORT = process.env.PORT || 3000;
const BUCKET = process.env.R2_BUCKET || "lion-prime-video";
const OUTPUT_DIR = path.join(__dirname, "..", "public", "videos");
if (!fs.existsSync(OUTPUT_DIR)) fs.mkdirSync(OUTPUT_DIR, { recursive: true });
app.use("/videos", express.static(OUTPUT_DIR));

// ---------------------------------------------------------------- R2 client

const s3 = new S3Client({
  region: "auto",
  endpoint: `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
  credentials: {
    accessKeyId: process.env.R2_ACCESS_KEY_ID,
    secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
  },
});

async function presign(key, expiresIn) {
  return getSignedUrl(s3, new GetObjectCommand({ Bucket: BUCKET, Key: key }), {
    expiresIn: expiresIn || 3600,
  });
}

async function uploadToR2(file, key, contentType) {
  await s3.send(
    new PutObjectCommand({
      Bucket: BUCKET,
      Key: key,
      Body: fs.createReadStream(file),
      ContentType: contentType || "video/mp4",
    }),
  );
}

// ------------------------------------------------------------------- ffmpeg

function runFfmpeg(args) {
  return new Promise((resolve, reject) => {
    const proc = spawn(ffmpegPath, args, { stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    proc.stderr.on("data", (d) => {
      err += d.toString();
      if (err.length > 8000) err = err.slice(-8000);
    });
    proc.on("error", reject);
    proc.on("close", (code) =>
      code === 0 ? resolve() : reject(new Error(`ffmpeg exited ${code}: ${err.slice(-1200)}`)),
    );
  });
}

/** Mux an audio track onto a silent video. Stream-copies video, encodes audio. */
async function muxAudio(videoPath, audioPath, outPath) {
  await runFfmpeg([
    "-y",
    "-i", videoPath,
    "-i", audioPath,
    "-c:v", "copy",
    "-c:a", "aac",
    "-b:a", "128k",
    "-shortest",
    "-movflags", "+faststart",
    outPath,
  ]);
}

async function download(url, dest) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`download failed: HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  await fsp.writeFile(dest, buf);
}

function postCallback(callbackUrl, payload) {
  if (!callbackUrl) return;
  fetch(callbackUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  }).catch(() => {});
}

// --------------------------------------------------------------------- jobs

const jobs = {};
const JOB_TTL_MS = 60 * 60 * 1000;

function pruneJobs() {
  const cutoff = Date.now() - JOB_TTL_MS;
  for (const id of Object.keys(jobs)) {
    if (jobs[id].startedAt && jobs[id].startedAt < cutoff) delete jobs[id];
  }
}

// ------------------------------------------------------------------- bundle

let bundleLocation = null;
async function getBundle() {
  if (!bundleLocation) {
    bundleLocation = await bundle({
      entryPoint: path.join(__dirname, "..", "remotion", "index.ts"),
      webpackOverride: (c) => c,
    });
  }
  return bundleLocation;
}

// ------------------------------------------------------- the sequential job

async function doRenderMain(jobId, body) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "render-"));
  try {
    const {
      hook = "", hookSub = "", title = "", cta = "", ctaSub = "",
      videoUrl = "", sourceKey = "", audioUrl = "", audioKey = "",
      duration = 30, callbackUrl = "",
    } = body;

    if (!videoUrl && !sourceKey) throw new Error("videoUrl or sourceKey is required");

    const source = videoUrl || (await presign(sourceKey, 3600));
    const audioSource = audioUrl || (audioKey ? await presign(audioKey, 3600) : "");

    const serveUrl = await getBundle();

    // Stage 1 — Remotion renders the composition (silent)
    const probe = await selectComposition({
      serveUrl,
      id: "MainVideo",
      inputProps: { hook, hookSub, title, cta, ctaSub, videoUrl: source, durationInFrames: 90 },
    });
    const fps = probe.fps || 30;
    const durationInFrames = Math.max(90, Math.round(Number(duration) * fps));
    const inputProps = { hook, hookSub, title, cta, ctaSub, videoUrl: source, durationInFrames };

    const composition = await selectComposition({ serveUrl, id: "MainVideo", inputProps });
    const silentPath = path.join(dir, "silent.mp4");
    await renderMedia({
      composition,
      serveUrl,
      codec: "h264",
      outputLocation: silentPath,
      inputProps,
      concurrency: 1,
      chromiumOptions: { gl: "swangle" },
    });

    // Stage 2 — ffmpeg muxes the voiceover (sequential, after Remotion exits)
    let finalPath = silentPath;
    if (audioSource) {
      const audioPath = path.join(dir, "voice.mp3");
      await download(audioSource, audioPath);
      finalPath = path.join(dir, "final.mp4");
      await muxAudio(silentPath, audioPath, finalPath);
    }

    // Stage 3 — upload to R2
    const key = `renders/${jobId}.mp4`;
    await uploadToR2(finalPath, key);
    const stat = await fsp.stat(finalPath);

    const result = {
      key,
      videoUrl: key,
      bytes: stat.size,
      sizeMb: Number((stat.size / (1024 * 1024)).toFixed(2)),
      duration,
      fps,
      width: composition.width,
      height: composition.height,
      withAudio: Boolean(audioSource),
      renderMs: Date.now() - jobs[jobId].startedAt,
    };

    jobs[jobId] = { status: "done", ...result };
    postCallback(callbackUrl, { jobId, success: true, ...result });
    return result;
  } catch (e) {
    console.error("render error:", e);
    jobs[jobId] = { status: "error", error: e.message };
    postCallback(body.callbackUrl, { jobId, success: false, error: String(e.message || e) });
    throw e;
  } finally {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

// -------------------------------------------------------------------- routes

app.post("/render-main", (req, res) => {
  pruneJobs();
  const jobId = Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  jobs[jobId] = { status: "processing", startedAt: Date.now() };
  res.json({ success: true, accepted: true, jobId, status: "processing", checkUrl: "/job/" + jobId });
  doRenderMain(jobId, req.body || {}).catch(() => {});
});

app.get("/job/:id", (req, res) => {
  const job = jobs[req.params.id];
  if (!job) return res.status(404).json({ error: "Job not found" });
  res.json(job);
});

app.get("/composition", async (_req, res) => {
  try {
    const serveUrl = await getBundle();
    const c = await selectComposition({
      serveUrl, id: "MainVideo",
      inputProps: { hook: "", hookSub: "", title: "", cta: "", ctaSub: "", videoUrl: "", durationInFrames: 90 },
    });
    res.json({ ok: true, id: c.id, width: c.width, height: c.height, fps: c.fps });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.get("/health", (_req, res) =>
  res.json({ ok: true, uptime: process.uptime(), bucket: BUCKET, ffmpeg: Boolean(ffmpegPath) }),
);

app.listen(PORT, () => console.log(`Video engine running on port ${PORT}`));

Before you deploy
Check /composition after it's live. It returns the width, height and fps from remotion/index.ts. If that says 1080×1920, expect memory pressure on 512 MB — you'd want to drop it to 720×1280 there. If it already says 720×1280, you're fine.

The -shortest flag on the mux means if your voiceover is shorter than the video, the video gets cut to match. If you'd rather keep the full video and pad the audio, tell me and I'll change it.

Support
Type @ to tag a resource or ? for shortcuts

