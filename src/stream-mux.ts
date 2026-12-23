import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  computeFaststartReserve,
  patchFaststartHeader,
  type AudioChunk,
  type AvccSegment,
  type AvccSegmentMeta,
  type ExtractedAudioTrack
} from './mp4-muxer.js';

export interface SegmentWriterOptions {
  outputPath: string;
  width: number;
  height: number;
  fps: number;
  /** Frames of each segment, in order. */
  segmentFrames: number[];
  audioTrack?: ExtractedAudioTrack | null;
  /** Whether the encoder may reorder frames (B-frames); reserves header room for their display times. */
  reorders: boolean;
  /** Segments that finish early wait in memory up to this many bytes; more go to a file in `spillDir`. */
  maxWaitingBytes: number;
  spillDir: string;
}

export interface SegmentWriter {
  /** Takes one encoded segment, in any order; writes every segment whose turn has come. */
  push(index: number, seg: AvccSegment): void;
  /** Writes the header. Call once, after every segment was pushed. */
  finish(): { outputBytes: number; muxMs: number };
  /** Removes the unfinished file; an existing file at `outputPath` stays as it was. */
  abort(): void;
}

/**
 * Where the MP4 is written while it renders, and where it goes when done. A regular file (or a new one)
 * is written next to its final place under a temporary name and renamed over it at the end: in the
 * same folder the rename moves no data, and a failed render leaves the previous file untouched. A
 * symbolic link is followed, so the file it points to is replaced, not the link. Anything else, such
 * as /dev/null, is written in place as before. `suffix` ends the temporary name, for ffmpeg, which picks
 * the container by the extension.
 */
export function resolveWriteTarget(outputPath: string, suffix = ''): { writePath: string; finalPath: string | null; mode?: number } {
  let st: fs.Stats | null = null;
  try { st = fs.statSync(outputPath); } catch {}
  if (st && !st.isFile()) return { writePath: outputPath, finalPath: null };
  const finalPath = st ? fs.realpathSync(outputPath) : path.resolve(outputPath);
  const dir = path.dirname(finalPath);
  const name = `.${path.basename(finalPath).slice(0, 180)}.${process.pid}-${crypto.randomBytes(4).toString('hex')}.part${suffix}`;
  return { writePath: path.join(dir, name), finalPath, ...(st ? { mode: st.mode & 0o7777 } : {}) };
}

function writeFully(fd: number, buf: Buffer, position: number): void {
  for (let done = 0; done < buf.length;) {
    const n = fs.writeSync(fd, buf, done, buf.length - done, position + done);
    if (n <= 0) throw new Error('Short write while writing the MP4 output');
    done += n;
  }
}

/**
 * Writes an MP4 (+faststart) while it is rendered: every segment goes straight to its final place
 * after a reserved header, so the video is written to disk once. Segments are written in order, so
 * the bytes do not depend on which worker finished first.
 */
export function createSegmentWriter(opts: SegmentWriterOptions): SegmentWriter {
  const { outputPath, segmentFrames, fps } = opts;
  const audio = opts.audioTrack && opts.audioTrack.sampleSizes.length > 0 ? opts.audioTrack : undefined;
  const totalFrames = segmentFrames.reduce((a, b) => a + b, 0);
  const reserveBytes = computeFaststartReserve({
    totalFrames, segmentCount: segmentFrames.length, reorders: opts.reorders,
    audioSamples: audio?.sampleSizes.length,
    audioStsdBytes: audio?.stsdBox.length,
    audioSttsEntries: audio?.sttsEntries.length,
    audioChunks: audio ? segmentFrames.length : undefined
  });

  let fd: number | null = null;
  let target: ReturnType<typeof resolveWriteTarget> | null = null;
  let cursor = reserveBytes;
  let next = 0;
  let framesWritten = 0;
  let waitingBytes = 0;
  let muxMs = 0;
  const waiting = new Map<number, { seg: AvccSegment; spillPath?: string }>();
  const metas: AvccSegmentMeta[] = [];
  const videoOffsets: bigint[] = [];

  // Audio goes between the video segments, so a player reading the file front to back has both.
  const audioChunks: AudioChunk[] = [];
  let audioSample = 0;
  let audioByte = 0;
  let audioTicks = 0;
  let sttsEntry = 0;
  let sttsUsed = 0;
  const writeAudioUntil = (seconds: number) => {
    if (!audio) return;
    const untilTicks = seconds * audio.timescale + audio.primingDelay;
    const firstSample = audioSample;
    const firstByte = audioByte;
    while (audioSample < audio.sampleSizes.length && audioTicks < untilTicks) {
      audioByte += audio.sampleSizes[audioSample++];
      audioTicks += audio.sttsEntries[sttsEntry]?.delta ?? 0;
      if (++sttsUsed >= (audio.sttsEntries[sttsEntry]?.count ?? 0)) { sttsEntry++; sttsUsed = 0; }
    }
    if (audioSample === firstSample) return;
    audioChunks.push({ samples: audioSample - firstSample, offset: BigInt(cursor) });
    writeFully(fd!, audio.mdat.subarray(firstByte, audioByte), cursor);
    cursor += audioByte - firstByte;
  };

  const write = (seg: AvccSegment, mdat: Buffer) => {
    if (fd === null) {
      // Opened only now, so a render that fails before its first segment creates nothing.
      fs.mkdirSync(path.dirname(outputPath), { recursive: true });
      target = resolveWriteTarget(outputPath);
      fd = fs.openSync(target.writePath, target.finalPath ? 'wx' : 'w');
    }
    if (metas.length > 0 && !(metas[0].sps.equals(seg.sps) && metas[0].pps.equals(seg.pps))) {
      throw new Error('the encoder changed its H.264 parameters between segments; set SEEK2MP4_MUX=ffmpeg to join them with ffmpeg');
    }
    videoOffsets.push(BigInt(cursor));
    writeFully(fd, mdat, cursor);
    cursor += mdat.length;
    metas.push({
      sps: seg.sps, pps: seg.pps, sampleSizes: seg.sampleSizes, syncSamples: seg.syncSamples,
      displayOrder: seg.displayOrder, mdatBytes: mdat.length
    });
    framesWritten += seg.sampleSizes.length;
    next++;
    writeAudioUntil(next === segmentFrames.length ? Infinity : framesWritten / fps);
  };

  return {
    push(index, seg) {
      const t0 = performance.now();
      if (seg.sampleSizes.length !== segmentFrames[index]) {
        throw new Error(`segment ${index}: the encoder returned ${seg.sampleSizes.length} frames, expected ${segmentFrames[index]}`);
      }
      if (index !== next) {
        if (waitingBytes + seg.mdat.length > opts.maxWaitingBytes) {
          const spillPath = path.join(opts.spillDir, `segment-${index}.avcc`);
          fs.writeFileSync(spillPath, seg.mdat);
          waiting.set(index, { seg: { ...seg, mdat: Buffer.alloc(0) }, spillPath });
        } else {
          waitingBytes += seg.mdat.length;
          waiting.set(index, { seg });
        }
      } else {
        write(seg, seg.mdat);
        for (let w = waiting.get(next); w; w = waiting.get(next)) {
          waiting.delete(next);
          waitingBytes -= w.seg.mdat.length;
          write(w.seg, w.spillPath ? fs.readFileSync(w.spillPath) : w.seg.mdat);
          if (w.spillPath) fs.unlinkSync(w.spillPath);
        }
      }
      muxMs += performance.now() - t0;
    },
    finish() {
      const t0 = performance.now();
      if (next !== segmentFrames.length || fd === null || target === null) throw new Error(`Missing encoded segment ${next} of ${segmentFrames.length}`);
      const closing = fd;
      fd = null;
      fs.closeSync(closing);
      const { totalBytes } = patchFaststartHeader({
        outputPath: target.writePath, reserveBytes, width: opts.width, height: opts.height, fps,
        segments: metas, videoOffsets,
        ...(audio ? { audioTrack: audio, audioChunks } : {})
      });
      if (target.finalPath) {
        if (target.mode !== undefined) fs.chmodSync(target.writePath, target.mode);
        fs.renameSync(target.writePath, target.finalPath);
      }
      target = null;
      return { outputBytes: totalBytes, muxMs: Math.round(muxMs + performance.now() - t0) };
    },
    abort() {
      waiting.clear();
      if (fd !== null) { try { fs.closeSync(fd); } catch {} }
      fd = null;
      // Only the temporary file goes; a non-regular target (written in place) is left as it is.
      if (target?.finalPath) { try { fs.unlinkSync(target.writePath); } catch {} }
      target = null;
    }
  };
}
