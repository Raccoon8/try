/* Study Mix: make a lighter, smoother copy of a video's picture (no sound) on the phone.
   Reads the file in pieces with mp4box, decodes and re-encodes it with the browser's
   hardware video codecs (WebCodecs), scaled to at most 1280 px on the long side and
   at most 30 frames per second, and writes a fragmented MP4 with mp4-muxer.
   Needs lib/mp4box.all.min.js and lib/mp4-muxer.js loaded first. */
(function () {
  "use strict";

  const CHUNK = 4 * 1024 * 1024;
  const MAX_SIDE = 1280;
  const MIN_FRAME_GAP = 1e6 / 31; // microseconds: keep at most ~30 frames per second
  const KEY_EVERY = 2e6;          // a keyframe every 2 seconds, for quick seeking

  function supported() {
    return typeof VideoDecoder !== "undefined" && typeof VideoEncoder !== "undefined" &&
      typeof VideoFrame !== "undefined" && typeof OffscreenCanvas !== "undefined" &&
      typeof MP4Box !== "undefined" && typeof Mp4Muxer !== "undefined";
  }

  function codecDescription(file, trackId) {
    const trak = file.getTrackById(trackId);
    for (const entry of trak.mdia.minf.stbl.stsd.entries) {
      const box = entry.avcC || entry.hvcC || entry.vpcC || entry.av1C;
      if (box) {
        const stream = new DataStream(undefined, 0, DataStream.BIG_ENDIAN);
        box.write(stream);
        return new Uint8Array(stream.buffer, 8); // drop the box header
      }
    }
    return undefined;
  }

  function even(n) { return Math.max(2, Math.round(n / 2) * 2); }

  async function pickEncoderConfig(w, h) {
    const pixels = w * h;
    const bitrate = pixels >= 800000 ? 1500000 : pixels >= 350000 ? 1000000 : 700000;
    for (const codec of ["avc1.4d0028", "avc1.42e028", "avc1.42001f"]) {
      const cfg = { codec, width: w, height: h, bitrate, framerate: 30, avc: { format: "avc" } };
      try {
        const r = await VideoEncoder.isConfigSupported(cfg);
        if (r.supported) return r.config || cfg;
      } catch (e) { /* try the next one */ }
    }
    throw new Error("This phone can't make H.264 video in the browser.");
  }

  // onProgress(fraction 0..1, framesDone, framesTotal)
  async function makeSmoothVideo(file, onProgress, isCancelled) {
    if (!supported()) throw new Error("unsupported");
    const cancelled = () => (isCancelled ? isCancelled() : false);

    const mp4 = MP4Box.createFile();
    let info = null, track = null;
    const pending = []; // demuxed samples waiting to be decoded
    let demuxError = null;

    const ready = new Promise((resolve, reject) => {
      mp4.onReady = (i) => { info = i; resolve(); };
      mp4.onError = (e) => { demuxError = new Error("Couldn't read this video file: " + e); reject(demuxError); };
    });
    mp4.onSamples = (id, user, samples) => { for (const s of samples) pending.push(s); };

    // Feed the file until the movie header is parsed.
    let pos = 0;
    async function feedOnce() {
      if (pos >= file.size) return false;
      const buf = await file.slice(pos, Math.min(file.size, pos + CHUNK)).arrayBuffer();
      buf.fileStart = pos;
      const next = mp4.appendBuffer(buf);
      pos = typeof next === "number" && next !== pos ? next : pos + buf.byteLength;
      return true;
    }
    while (!info) {
      if (demuxError) throw demuxError;
      if (!(await feedOnce())) { mp4.flush(); break; }
      if (cancelled()) throw new Error("cancelled");
    }
    if (!info) throw demuxError || new Error("Couldn't read this video file.");
    ready.catch(() => {});

    track = info.videoTracks && info.videoTracks[0];
    if (!track) throw new Error("No video picture found in this file.");
    const total = track.nb_samples || 1;

    const srcW = track.video ? track.video.width : track.track_width;
    const srcH = track.video ? track.video.height : track.track_height;
    const scale = Math.min(1, MAX_SIDE / Math.max(srcW, srcH));
    const W = even(srcW * scale), H = even(srcH * scale);

    const decCfg = { codec: track.codec, codedWidth: srcW, codedHeight: srcH, description: codecDescription(mp4, track.id) };
    const decOk = await VideoDecoder.isConfigSupported(decCfg).catch(() => ({ supported: false }));
    if (!decOk.supported) throw new Error("This phone can't decode this video's format (" + track.codec + ") in the browser.");
    const encCfg = await pickEncoderConfig(W, H);

    // Output: fragmented MP4 written in pieces, so no single huge buffer is needed.
    const parts = [];
    let written = 0;
    let failure = null;
    const muxer = new Mp4Muxer.Muxer({
      target: new Mp4Muxer.StreamTarget({
        onData: (data, position) => {
          // Fragmented output is written front to back; anything else would corrupt the file.
          if (position !== written) { failure = failure || new Error("Unexpected write while saving the smooth copy."); return; }
          parts.push(new Blob([data]));
          written += data.byteLength;
        }
      }),
      video: { codec: "avc", width: W, height: H },
      fastStart: "fragmented",
      firstTimestampBehavior: "offset"
    });

    const encoder = new VideoEncoder({
      output: (chunk, meta) => muxer.addVideoChunk(chunk, meta),
      error: (e) => { failure = failure || e; }
    });
    encoder.configure(encCfg);

    const canvas = new OffscreenCanvas(W, H);
    const ctx = canvas.getContext("2d", { alpha: false });
    let lastKept = -Infinity, lastKey = -Infinity, done = 0;

    const decoder = new VideoDecoder({
      output: (frame) => {
        done++;
        const ts = frame.timestamp;
        if (ts - lastKept < MIN_FRAME_GAP || failure) { frame.close(); return; }
        lastKept = ts;
        let out = frame;
        if (W !== frame.displayWidth || H !== frame.displayHeight) {
          ctx.drawImage(frame, 0, 0, W, H);
          out = new VideoFrame(canvas, { timestamp: ts, duration: frame.duration || undefined });
          frame.close();
        }
        const key = ts - lastKey >= KEY_EVERY;
        if (key) lastKey = ts;
        try { encoder.encode(out, { keyFrame: key }); } catch (e) { failure = failure || e; }
        out.close();
      },
      error: (e) => { failure = failure || e; }
    });
    decoder.configure(decCfg);

    mp4.setExtractionOptions(track.id, null, { nbSamples: 60 });
    mp4.start();
    // If the picture data comes before the movie header, it was skipped while looking
    // for the header, so go back to it. Otherwise keep reading from where we are.
    try {
      const boxes = mp4.boxes || [];
      const moovAt = boxes.findIndex((bx) => bx.type === "moov");
      const mdatAt = boxes.findIndex((bx) => bx.type === "mdat");
      if (mdatAt > -1 && moovAt > -1 && mdatAt < moovAt) {
        const sk = mp4.seek(0, true);
        if (sk && typeof sk.offset === "number") pos = sk.offset;
      }
    } catch (e) {}

    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    let lastReport = 0;
    async function drain() {
      while (pending.length) {
        if (failure) throw failure;
        if (cancelled()) throw new Error("cancelled");
        while (decoder.decodeQueueSize > 12 || encoder.encodeQueueSize > 12) {
          await sleep(4);
          if (failure) throw failure;
        }
        const s = pending.shift();
        if (!s.data) continue;
        decoder.decode(new EncodedVideoChunk({
          type: s.is_sync ? "key" : "delta",
          timestamp: Math.round(1e6 * s.cts / s.timescale),
          duration: Math.round(1e6 * s.duration / s.timescale),
          data: s.data
        }));
        mp4.releaseUsedSamples(track.id, s.number);
        const now = performance.now();
        if (onProgress && now - lastReport > 250) { lastReport = now; onProgress(Math.min(0.99, done / total), done, total); }
      }
    }

    await drain();
    while (await feedOnce()) {
      await drain();
    }
    mp4.flush();
    await drain();
    await decoder.flush();
    await encoder.flush();
    if (failure) throw failure;
    decoder.close(); encoder.close();
    muxer.finalize();
    if (onProgress) onProgress(1, total, total);
    return new Blob(parts, { type: "video/mp4" });
  }

  window.StudySmooth = { supported, makeSmoothVideo };
})();
