const express = require("express");
const cors = require("cors");
const crypto = require("node:crypto");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { Readable } = require("node:stream");
const { pipeline } = require("node:stream/promises");
const { S3Client, PutObjectCommand, GetObjectCommand } = require("@aws-sdk/client-s3");
const { getSignedUrl } = require("@aws-sdk/s3-request-presigner");

const PORT = process.env.PORT || 3000;
const BUCKET = process.env.R2_BUCKET || "lion-prime-video";
const FONT = "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf";

// ---------------------------------------------------------------- R2 client

const s3 = new S3Client({
  region: "auto",
  endpoint: `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
  credentials: {
    accessKeyId: process.env.R2_ACCESS_KEY_ID,
    secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
  },
});

// ------------------------------------------------------------------- ffmpeg

/** Escape a string for ffmpeg drawtext. */
function esc(text) {
  return String(text == null ? "" : text)
    .replace(/\\/g, "\\\\")
    .replace(/:/g, "\\:")
    .replace(/'/g, "\\'")
    .replace(/%/g, "\\%")
    .replace(/\r?\n/g, " ");
}

/** Build the overlay filter chain shared by every render path. */
function buildFilters(o) {
  const filters = [
    "scale=720:1280:force_original_aspect_ratio=increase",
    "crop=720:1280",
  ];

  const overlay = (text, size, y, opacity) => {
    if (!text) return;
    filters.push(
      `drawtext=fontfile=${FONT}:text='${esc(text)}'` +
        `:fontcolor=white:fontsize=${size}` +
        `:box=1:boxcolor=black@${opacity}:boxborderw=${Math.round(size / 2.5)}` +
        `:x=(w-text_w)/2:y=${y}`,
    );
  };

  overlay(o.hook, 64, "h*0.12", 0.55);
  overlay(o.hookSub, 40, "h*0.12+92", 0.45);
  overlay(o.title, 52, "h*0.45", 0.55);
  overlay(o.cta, 56, "h*0.78", 0.6);
  overlay(o.ctaSub, 38, "h*0.78+82", 0.45);

  return filters.join(",");
}

/** Encoding flags. Identical for every segment so concat can stream-copy. */
const ENCODE = [
  "-c:v", "libx264",
  "-preset", "ultrafast",
  "-threads", "1",
  "-crf", "23",
  "-pix_fmt", "yuv420p",
  "-c:a", "aac",
  "-b:a", "128k",
];

function runFfmpeg(args) {
  return new Promise((resolve, reject) => {
    const proc = spawn("ffmpeg", args, { stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    proc.stderr.on("data", (d) => {
      err += d.toString();
      if (err.length > 8000) err = err.slice(-8000);
    });
    proc.on("error", reject);
    proc.on("close", (code) =>
      code === 0
        ? resolve()
        : reject(new Error(`ffmpeg exited ${code}: ${err.slice(-1200)}`)),
    );
  });
}

/** Encode a slice of a remote source. -ss before -i uses HTTP range requests. */
async function renderSegment(input, output, o) {
  const seconds = Math.max(1, Math.min(600, Number(o.duration) || 180));
  const start = Math.max(0, Number(o.start) || 0);

  await runFfmpeg([
    "-y",
    "-ss", String(start),
    "-i", input,
    "-t", String(seconds),
    "-vf", buildFilters(o),
    ...ENCODE,
    "-movflags", "+faststart",
    output,
  ]);
}

/** Join segments with a stream copy — no re-encode. */
async function concatSegments(listFile, output) {
  await runFfmpeg([
    "-y",
    "-f", "concat",
    "-safe", "0",
    "-i", listFile,
    "-c", "copy",
    "-movflags", "+faststart",
    output,
  ]);
}

// ------------------------------------------------------------------ helpers

async function download(url, dest) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`download failed: HTTP ${res.status}`);
  await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(dest));
}

async function upload(file, key, contentType) {
  await s3.send(
    new PutObjectCommand({
      Bucket: BUCKET,
      Key: key,
      Body: fs.createReadStream(file),
      ContentType: contentType || "video/mp4",
    }),
  );
}

async function presign(key, expiresIn) {
  return getSignedUrl(
    s3,
    new GetObjectCommand({ Bucket: BUCKET, Key: key }),
    { expiresIn: expiresIn || 3600 },
  );
}

function postCallback(callbackUrl, payload) {
  if (!callbackUrl) return;
  fetch(callbackUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  }).catch(() => {});
}

// --------------------------------------------------------------------- app

const app = express();
app.use(cors());
app.use(express.json({ limit: "1mb" }));

app.get("/", (_req, res) => {
  res.json({
    service: "video-engine",
    status: "ok",
    routes: [
      "GET /health",
      "GET /r2-test",
      "POST /render-main",
      "POST /render-segment",
      "POST /render-concat",
    ],
  });
});

app.get("/health", (_req, res) => {
  res.status(200).json({ ok: true, uptime: process.uptime(), bucket: BUCKET });
});

// ------------------------------------------------- short form: single clip

app.post("/render-main", async (req, res) => {
  const body = req.body || {};
  if (!body.videoUrl && !body.sourceKey) {
    return res.status(400).json({ success: false, error: "videoUrl or sourceKey is required" });
  }

  const job = {
    jobId: body.postId || body.jobId || crypto.randomUUID(),
    videoUrl: body.videoUrl || (await presign(body.sourceKey, 3600)),
    duration: body.duration || 10,
    hook: body.hook || "",
    hookSub: body.hookSub || "",
    title: body.title || "",
    cta: body.cta || "",
    ctaSub: body.ctaSub || "",
  };

  const work = async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "render-"));
    const input = path.join(dir, "in.mp4");
    const output = path.join(dir, "out.mp4");
    try {
      await download(job.videoUrl, input);
      await renderSegment(input, output, job);
      const key = `renders/${job.jobId}.mp4`;
      await upload(output, key);
      const stat = await fsp.stat(output);
      return { key, videoUrl: key, bytes: stat.size, duration: job.duration };
    } finally {
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  };

  if (body.callbackUrl) {
    res.status(202).json({ success: true, accepted: true, jobId: job.jobId });
    work()
      .then((r) => postCallback(body.callbackUrl, { jobId: job.jobId, success: true, ...r }))
      .catch((e) => postCallback(body.callbackUrl, { jobId: job.jobId, success: false, error: String(e.message || e) }));
    return;
  }

  try {
    const result = await work();
    res.json({ success: true, jobId: job.jobId, ...result });
  } catch (e) {
    res.status(500).json({ success: false, error: String(e.message || e) });
  }
});

// ------------------------------------------- long form: one slice at a time

app.post("/render-segment", async (req, res) => {
  const b = req.body || {};
  if (!b.sourceUrl) {
    return res.status(400).json({ success: false, error: "sourceUrl is required" });
  }
  if (!b.jobId) {
    return res.status(400).json({ success: false, error: "jobId is required" });
  }

  const index = Number(b.index) || 0;
  const job = {
    jobId: b.jobId,
    index,
    sourceUrl: b.sourceUrl,
    start: Number(b.start) || 0,
    duration: Number(b.duration) || 180,
    hook: b.hook || "",
    hookSub: b.hookSub || "",
    title: b.title || "",
    cta: b.cta || "",
    ctaSub: b.ctaSub || "",
  };

  const work = async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "seg-"));
    const output = path.join(dir, "seg.mp4");
    try {
      // No download: ffmpeg reads the remote source with range requests.
      await renderSegment(job.sourceUrl, output, job);
      const key = `renders/${job.jobId}/seg-${String(index).padStart(3, "0")}.mp4`;
      await upload(output, key);
      const stat = await fsp.stat(output);
      return { key, index, bytes: stat.size, start: job.start, duration: job.duration };
    } finally {
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  };

  if (b.callbackUrl) {
    res.status(202).json({ success: true, accepted: true, jobId: job.jobId, index });
    work()
      .then((r) => postCallback(b.callbackUrl, { jobId: job.jobId, success: true, ...r }))
      .catch((e) => postCallback(b.callbackUrl, { jobId: job.jobId, index, success: false, error: String(e.message || e) }));
    return;
  }

  try {
    const result = await work();
    res.json({ success: true, jobId: job.jobId, ...result });
  } catch (e) {
    res.status(500).json({ success: false, error: String(e.message || e) });
  }
});

// ------------------------------------------------------- long form: the join

app.post("/render-concat", async (req, res) => {
  const b = req.body || {};
  const keys = Array.isArray(b.keys) ? b.keys : [];
  if (!b.jobId) {
    return res.status(400).json({ success: false, error: "jobId is required" });
  }
  if (keys.length === 0) {
    return res.status(400).json({ success: false, error: "keys[] is required" });
  }

  const work = async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "cat-"));
    const listFile = path.join(dir, "list.txt");
    const output = path.join(dir, "final.mp4");
    try {
      // Presign each segment so the concat demuxer can read it over HTTPS.
      const lines = [];
      for (const key of keys) {
        const url = await presign(key, 7200);
        lines.push(`file '${url}'`);
      }
      await fsp.writeFile(listFile, lines.join("\n") + "\n");

      await concatSegments(listFile, output);

      const finalKey = `renders/${b.jobId}.mp4`;
      await upload(output, finalKey);
      const stat = await fsp.stat(output);
      return { key: finalKey, videoUrl: finalKey, bytes: stat.size, segments: keys.length };
    } finally {
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  };

  if (b.callbackUrl) {
    res.status(202).json({ success: true, accepted: true, jobId: b.jobId });
    work()
      .then((r) => postCallback(b.callbackUrl, { jobId: b.jobId, success: true, ...r }))
      .catch((e) => postCallback(b.callbackUrl, { jobId: b.jobId, success: false, error: String(e.message || e) }));
    return;
  }

  try {
    const result = await work();
    res.json({ success: true, jobId: b.jobId, ...result });
  } catch (e) {
    res.status(500).json({ success: false, error: String(e.message || e) });
  }
});

// ------------------------------------------------------- R2 credential probe

app.get("/r2-test", async (_req, res) => {
  const env = {
    R2_ACCOUNT_ID: process.env.R2_ACCOUNT_ID
      ? `${process.env.R2_ACCOUNT_ID.length} chars (expect 32)`
      : "MISSING",
    R2_ACCESS_KEY_ID: process.env.R2_ACCESS_KEY_ID
      ? `${process.env.R2_ACCESS_KEY_ID.length} chars (expect 32)`
      : "MISSING",
    R2_SECRET_ACCESS_KEY: process.env.R2_SECRET_ACCESS_KEY
      ? `${process.env.R2_SECRET_ACCESS_KEY.length} chars (expect 64)`
      : "MISSING",
    R2_BUCKET: process.env.R2_BUCKET || "lion-prime-video",
  };

  try {
    await s3.send(
      new PutObjectCommand({
        Bucket: BUCKET,
        Key: "_healthcheck/probe.txt",
        Body: "probe " + new Date().toISOString(),
        ContentType: "text/plain",
      }),
    );
    return res.json({ success: true, message: "R2 write OK", env });
  } catch (e) {
    return res.status(500).json({
      success: false,
      error: {
        name: e.name,
        code: e.Code || e.code,
        message: e.message,
        httpStatus: e.$metadata && e.$metadata.httpStatusCode,
        requestId: e.$metadata && e.$metadata.requestId,
      },
      env,
    });
  }
});

// ------------------------------------------------------------------- 404

app.use((_req, res) => {
  res.status(404).json({ success: false, error: "not found" });
});

app.listen(PORT, () => {
  console.log(`video-engine listening on :${PORT}`);
});
 