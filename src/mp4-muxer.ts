import fs from 'node:fs';

export interface AvccSegment {
  /** SPS NAL unit bytes (without start code or length prefix; first byte has nal_unit_type = 7). */
  sps: Buffer;
  /** PPS NAL unit bytes (without start code or length prefix; first byte has nal_unit_type = 8). */
  pps: Buffer;
  /** Concatenated AVCC samples (each NAL prefixed with 4-byte big-endian length). */
  mdat: Buffer;
  /** Byte length of each video frame sample in `mdat`. */
  sampleSizes: Uint32Array | number[];
  /** 1-based indices within this segment of IDR keyframes (e.g. [1, 251]). */
  syncSamples: Uint32Array | number[];
  /** Display position (0-based, within this segment) of each sample; absent when frames are not reordered. */
  displayOrder?: Uint32Array | number[];
}

export interface AvccSegmentMeta {
  sps: Buffer;
  pps: Buffer;
  sampleSizes: Uint32Array | number[];
  syncSamples: Uint32Array | number[];
  displayOrder?: Uint32Array | number[];
  mdatBytes: number;
}

export interface ExtractedAudioTrack {
  /** Verbatim 'stsd' box bytes from the source MP4 audio track (e.g. mp4a + esds). */
  stsdBox: Buffer;
  /** Audio media timescale from source mdhd (e.g. 48000). */
  timescale: number;
  /** Total media duration of included audio samples in audio timescale units. */
  mediaDuration: bigint;
  /** Optional priming delay from source elst media_time in audio timescale units (e.g. 1024 for AAC). */
  primingDelay: number;
  /** Compact stts run-length entries for included audio samples. */
  sttsEntries: Array<{ count: number; delta: number }>;
  /** Byte size of each included audio sample. */
  sampleSizes: Uint32Array;
  /** Contiguous raw audio sample payload bytes appended as a single chunk inside mdat. */
  mdat: Buffer;
  /** 4CC codec tag from stsd (e.g. 'mp4a'). */
  codec: string;
  sampleRate: number;
  channels: number;
  /** Source file path this track was extracted from (optional). */
  sourcePath?: string;
}

export interface FaststartMp4Options {
  width: number;
  height: number;
  fps: number;
  segments: AvccSegment[];
  outputPath: string;
  audioTrack?: ExtractedAudioTrack;
}

export interface FaststartReserveOptions {
  totalFrames: number;
  segmentCount: number;
  audioSamples?: number;
  audioStsdBytes?: number;
  audioSttsEntries?: number;
  /** Chunks the audio is split into (default 1). */
  audioChunks?: number;
  /** The encoder may reorder frames (B-frames): reserve room for a display time per frame. */
  reorders?: boolean;
}

/** Consecutive audio samples stored together at a byte offset of the output file. */
export interface AudioChunk {
  samples: number;
  offset: bigint;
}

export interface PatchFaststartHeaderOptions {
  outputPath: string;
  reserveBytes: number;
  width: number;
  height: number;
  fps: number;
  segments: AvccSegmentMeta[];
  audioTrack?: ExtractedAudioTrack;
  /** Exact file byte offset where audioTrack.mdat was written (defaults to mdatDataStart + videoMdatBytes). */
  audioMdatOffset?: bigint;
  /** File offset of each segment, when they are not stored back to back. */
  videoOffsets?: bigint[];
  /** Where the audio samples were written, when they are split into several chunks. */
  audioChunks?: AudioChunk[];
}

export interface Fmp4InitOptions {
  width: number;
  height: number;
  fps: number;
  sps: Buffer;
  pps: Buffer;
}

export interface Fmp4MediaSegmentOptions {
  /** 1-based fragment sequence number. */
  sequenceNumber: number;
  /** Decode timestamp of first sample in timescale units. */
  baseMediaDecodeTime: bigint;
  /** Duration of each sample in timescale units. */
  sampleDelta: number;
  /** Concatenated AVCC sample payloads for this fragment. */
  mdat: Buffer;
  /** Byte length of each frame sample in `mdat`. */
  sampleSizes: Uint32Array | number[];
  /** 1-based indices within this fragment of IDR keyframes. */
  syncSamples: Uint32Array | number[];
}

export function resolveMp4Timescale(fps: number): { timescale: number; sampleDelta: number } {
  if (Number.isInteger(fps) && fps > 0) {
    return { timescale: fps * 1000, sampleDelta: 1000 };
  }
  if (Math.abs(fps - 24000 / 1001) < 0.005) return { timescale: 24000, sampleDelta: 1001 };
  if (Math.abs(fps - 30000 / 1001) < 0.005) return { timescale: 30000, sampleDelta: 1001 };
  if (Math.abs(fps - 60000 / 1001) < 0.005) return { timescale: 60000, sampleDelta: 1001 };
  const scale = Math.max(1000, Math.round(fps * 1000));
  return { timescale: scale, sampleDelta: 1000 };
}

function box(type: string, ...parts: Buffer[]): Buffer {
  let payloadLen = 0;
  for (const p of parts) payloadLen += p.length;
  const out = Buffer.allocUnsafe(8 + payloadLen);
  out.writeUInt32BE(8 + payloadLen, 0);
  out.write(type, 4, 4, 'ascii');
  let off = 8;
  for (const p of parts) {
    p.copy(out, off);
    off += p.length;
  }
  return out;
}

function fullBox(type: string, version: number, flags: number, ...parts: Buffer[]): Buffer {
  const hdr = Buffer.allocUnsafe(4);
  hdr.writeUInt32BE(((version & 0xff) << 24) | (flags & 0xffffff), 0);
  return box(type, hdr, ...parts);
}

function buildFtyp(fragmented = false): Buffer {
  if (fragmented) {
    const b = Buffer.allocUnsafe(28);
    b.write('isom', 0, 4, 'ascii');
    b.writeUInt32BE(512, 4);
    b.write('isom', 8, 4, 'ascii');
    b.write('iso5', 12, 4, 'ascii');
    b.write('iso6', 16, 4, 'ascii');
    b.write('avc1', 20, 4, 'ascii');
    b.write('mp41', 24, 4, 'ascii');
    return box('ftyp', b);
  }
  const b = Buffer.allocUnsafe(24);
  b.write('isom', 0, 4, 'ascii');
  b.writeUInt32BE(512, 4);
  b.write('isom', 8, 4, 'ascii');
  b.write('iso2', 12, 4, 'ascii');
  b.write('avc1', 16, 4, 'ascii');
  b.write('mp41', 20, 4, 'ascii');
  return box('ftyp', b);
}

function writeUnityMatrix(buf: Buffer, off: number): void {
  buf.fill(0, off, off + 36);
  buf.writeUInt32BE(0x00010000, off + 0);
  buf.writeUInt32BE(0x00010000, off + 16);
  buf.writeUInt32BE(0x40000000, off + 32);
}

function buildMvhd(timescale: number, duration: bigint, nextTrackId = 2): Buffer {
  const use64 = duration > 0xffffffffn;
  if (!use64) {
    const b = Buffer.alloc(96);
    b.writeUInt32BE(0, 0);
    b.writeUInt32BE(0, 4);
    b.writeUInt32BE(timescale >>> 0, 8);
    b.writeUInt32BE(Number(duration) >>> 0, 12);
    b.writeUInt32BE(0x00010000, 16);
    b.writeUInt16BE(0x0100, 20);
    writeUnityMatrix(b, 32);
    b.writeUInt32BE(nextTrackId >>> 0, 92);
    return fullBox('mvhd', 0, 0, b);
  }
  const b = Buffer.alloc(108);
  b.writeBigUInt64BE(0n, 0);
  b.writeBigUInt64BE(0n, 8);
  b.writeUInt32BE(timescale >>> 0, 16);
  b.writeBigUInt64BE(duration, 20);
  b.writeUInt32BE(0x00010000, 28);
  b.writeUInt16BE(0x0100, 32);
  writeUnityMatrix(b, 44);
  b.writeUInt32BE(nextTrackId >>> 0, 104);
  return fullBox('mvhd', 1, 0, b);
}

function buildTkhd(width: number, height: number, duration: bigint): Buffer {
  const use64 = duration > 0xffffffffn;
  if (!use64) {
    const b = Buffer.alloc(80);
    b.writeUInt32BE(0, 0);
    b.writeUInt32BE(0, 4);
    b.writeUInt32BE(1, 8);
    b.writeUInt32BE(0, 12);
    b.writeUInt32BE(Number(duration) >>> 0, 16);
    writeUnityMatrix(b, 36);
    b.writeUInt32BE((width << 16) >>> 0, 72);
    b.writeUInt32BE((height << 16) >>> 0, 76);
    return fullBox('tkhd', 0, 0x000003, b);
  }
  const b = Buffer.alloc(92);
  b.writeBigUInt64BE(0n, 0);
  b.writeBigUInt64BE(0n, 8);
  b.writeUInt32BE(1, 16);
  b.writeUInt32BE(0, 20);
  b.writeBigUInt64BE(duration, 24);
  writeUnityMatrix(b, 48);
  b.writeUInt32BE((width << 16) >>> 0, 84);
  b.writeUInt32BE((height << 16) >>> 0, 88);
  return fullBox('tkhd', 1, 0x000003, b);
}

function buildMdhd(timescale: number, duration: bigint): Buffer {
  const use64 = duration > 0xffffffffn;
  if (!use64) {
    const b = Buffer.alloc(20);
    b.writeUInt32BE(timescale >>> 0, 8);
    b.writeUInt32BE(Number(duration) >>> 0, 12);
    b.writeUInt16BE(0x55c4, 16); // 'und'
    return fullBox('mdhd', 0, 0, b);
  }
  const b = Buffer.alloc(32);
  b.writeUInt32BE(timescale >>> 0, 16);
  b.writeBigUInt64BE(duration, 20);
  b.writeUInt16BE(0x55c4, 28);
  return fullBox('mdhd', 1, 0, b);
}

function buildHdlr(): Buffer {
  const name = Buffer.from('VideoHandler\0', 'ascii');
  const b = Buffer.alloc(20 + name.length);
  b.write('vide', 4, 4, 'ascii');
  name.copy(b, 20);
  return fullBox('hdlr', 0, 0, b);
}

function buildVmhd(): Buffer {
  return fullBox('vmhd', 0, 1, Buffer.alloc(8));
}

function buildDinf(): Buffer {
  const urlBox = fullBox('url ', 0, 1);
  const cnt = Buffer.allocUnsafe(4);
  cnt.writeUInt32BE(1, 0);
  return box('dinf', fullBox('dref', 0, 0, cnt, urlBox));
}

function buildAvcC(sps: Buffer, pps: Buffer): Buffer {
  if (sps.length < 4 || pps.length < 1) {
    throw new Error(`Invalid H.264 SPS/PPS length (sps=${sps.length}, pps=${pps.length})`);
  }
  const profileIdc = sps[1];
  const needExt = profileIdc === 100 || profileIdc === 110 || profileIdc === 122 || profileIdc === 144;
  const b = Buffer.allocUnsafe(11 + sps.length + pps.length + (needExt ? 4 : 0));
  let o = 0;
  b[o++] = 1;
  b[o++] = sps[1];
  b[o++] = sps[2];
  b[o++] = sps[3];
  b[o++] = 0xff; // 4-byte NAL length size
  b[o++] = 0xe1; // 1 SPS
  b.writeUInt16BE(sps.length, o); o += 2;
  sps.copy(b, o); o += sps.length;
  b[o++] = 1; // 1 PPS
  b.writeUInt16BE(pps.length, o); o += 2;
  pps.copy(b, o); o += pps.length;
  if (needExt) {
    b[o++] = 0xfd; // chroma_format = 1 (4:2:0)
    b[o++] = 0xf8; // bit_depth_luma_minus8 = 0
    b[o++] = 0xf8; // bit_depth_chroma_minus8 = 0
    b[o++] = 0x00; // numOfSequenceParameterSetExt = 0
  }
  return box('avcC', b);
}

function buildColrBt709Tv(): Buffer {
  const b = Buffer.allocUnsafe(11);
  b.write('nclx', 0, 4, 'ascii');
  b.writeUInt16BE(1, 4); // BT.709 primaries
  b.writeUInt16BE(1, 6); // BT.709 transfer
  b.writeUInt16BE(1, 8); // BT.709 matrix
  b[10] = 0x00; // full_range_flag = 0 (TV / limited range)
  return box('colr', b);
}

function buildPasp(): Buffer {
  const b = Buffer.allocUnsafe(8);
  b.writeUInt32BE(1, 0);
  b.writeUInt32BE(1, 4);
  return box('pasp', b);
}

function buildStsd(width: number, height: number, sps: Buffer, pps: Buffer): Buffer {
  const hdr = Buffer.alloc(78);
  hdr.writeUInt16BE(1, 6);
  hdr.writeUInt16BE(width, 24);
  hdr.writeUInt16BE(height, 26);
  hdr.writeUInt32BE(0x00480000, 28);
  hdr.writeUInt32BE(0x00480000, 32);
  hdr.writeUInt16BE(1, 40);
  hdr.writeUInt16BE(0x0018, 74);
  hdr.writeInt16BE(-1, 76);
  const avc1 = box('avc1', hdr, buildAvcC(sps, pps), buildColrBt709Tv(), buildPasp());
  const cnt = Buffer.allocUnsafe(4);
  cnt.writeUInt32BE(1, 0);
  return fullBox('stsd', 0, 0, cnt, avc1);
}

function buildStts(totalFrames: number, sampleDelta: number): Buffer {
  if (totalFrames === 0) {
    const z = Buffer.alloc(4);
    return fullBox('stts', 0, 0, z);
  }
  const b = Buffer.allocUnsafe(12);
  b.writeUInt32BE(1, 0);
  b.writeUInt32BE(totalFrames >>> 0, 4);
  b.writeUInt32BE(sampleDelta >>> 0, 8);
  return fullBox('stts', 0, 0, b);
}

function buildStss(syncSamples: number[]): Buffer {
  const b = Buffer.allocUnsafe(4 + syncSamples.length * 4);
  b.writeUInt32BE(syncSamples.length >>> 0, 0);
  for (let i = 0; i < syncSamples.length; i++) {
    b.writeUInt32BE(syncSamples[i] >>> 0, 4 + i * 4);
  }
  return fullBox('stss', 0, 0, b);
}

/**
 * Display times of reordered frames (B-frames): each frame's offset from its decode time, and the
 * delay (in frames) that keeps every offset at or above zero. The edit list skips that delay again.
 */
function buildCtts(segments: AvccSegmentMeta[], sampleDelta: number): { ctts: Buffer; delay: number } | null {
  let delay = 0;
  for (const { displayOrder } of segments) {
    if (displayOrder) for (let i = 0; i < displayOrder.length; i++) delay = Math.max(delay, i - displayOrder[i]);
  }
  if (delay === 0) return null;
  const runs: Array<[number, number]> = [];
  for (const seg of segments) {
    for (let i = 0; i < seg.sampleSizes.length; i++) {
      const offset = (seg.displayOrder ? seg.displayOrder[i] : i) - i + delay;
      const last = runs[runs.length - 1];
      if (last && last[1] === offset) last[0]++;
      else runs.push([1, offset]);
    }
  }
  const b = Buffer.allocUnsafe(4 + runs.length * 8);
  b.writeUInt32BE(runs.length, 0);
  runs.forEach(([count, offset], i) => {
    b.writeUInt32BE(count, 4 + i * 8);
    b.writeUInt32BE(offset * sampleDelta, 8 + i * 8);
  });
  return { ctts: fullBox('ctts', 0, 0, b), delay };
}

function buildStsc(chunkSampleCounts: number[]): Buffer {
  if (chunkSampleCounts.length === 0) {
    return fullBox('stsc', 0, 0, Buffer.alloc(4));
  }
  const entries: Array<[number, number]> = [];
  for (let i = 0; i < chunkSampleCounts.length; i++) {
    const spc = chunkSampleCounts[i];
    if (entries.length === 0 || entries[entries.length - 1][1] !== spc) {
      entries.push([i + 1, spc]);
    }
  }
  const b = Buffer.allocUnsafe(4 + entries.length * 12);
  b.writeUInt32BE(entries.length >>> 0, 0);
  for (let i = 0; i < entries.length; i++) {
    const o = 4 + i * 12;
    b.writeUInt32BE(entries[i][0] >>> 0, o);
    b.writeUInt32BE(entries[i][1] >>> 0, o + 4);
    b.writeUInt32BE(1, o + 8);
  }
  return fullBox('stsc', 0, 0, b);
}

function buildStsz(totalFrames: number, segments: Array<{ sampleSizes: Uint32Array | number[] }>): Buffer {
  const b = Buffer.allocUnsafe(8 + totalFrames * 4);
  b.writeUInt32BE(0, 0);
  b.writeUInt32BE(totalFrames >>> 0, 4);
  let o = 8;
  for (const seg of segments) {
    const sizes = seg.sampleSizes;
    for (let i = 0; i < sizes.length; i++) {
      b.writeUInt32BE(sizes[i] >>> 0, o);
      o += 4;
    }
  }
  return fullBox('stsz', 0, 0, b);
}

function buildChunkOffsets(offsets: bigint[], useCo64: boolean): Buffer {
  if (!useCo64) {
    const b = Buffer.allocUnsafe(4 + offsets.length * 4);
    b.writeUInt32BE(offsets.length >>> 0, 0);
    for (let i = 0; i < offsets.length; i++) b.writeUInt32BE(Number(offsets[i]) >>> 0, 4 + i * 4);
    return fullBox('stco', 0, 0, b);
  }
  const b = Buffer.allocUnsafe(4 + offsets.length * 8);
  b.writeUInt32BE(offsets.length >>> 0, 0);
  for (let i = 0; i < offsets.length; i++) b.writeBigUInt64BE(offsets[i], 4 + i * 8);
  return fullBox('co64', 0, 0, b);
}

function buildAudioTkhd(trackId: number, duration: bigint): Buffer {
  const use64 = duration > 0xffffffffn;
  if (!use64) {
    const b = Buffer.alloc(80);
    b.writeUInt32BE(trackId >>> 0, 8);
    b.writeUInt32BE(Number(duration) >>> 0, 16);
    b.writeUInt16BE(1, 30); // alternate_group = 1
    b.writeUInt16BE(0x0100, 32); // volume = 1.0 (8.8 fixed-point)
    writeUnityMatrix(b, 36);
    return fullBox('tkhd', 0, 0x000003, b);
  }
  const b = Buffer.alloc(92);
  b.writeUInt32BE(trackId >>> 0, 16);
  b.writeBigUInt64BE(duration, 24);
  b.writeUInt16BE(1, 42);
  b.writeUInt16BE(0x0100, 44);
  writeUnityMatrix(b, 48);
  return fullBox('tkhd', 1, 0x000003, b);
}

function buildEdts(segmentDurationMovie: bigint, mediaTime: number): Buffer {
  const use64 = segmentDurationMovie > 0xffffffffn || mediaTime > 0x7fffffff || mediaTime < -0x80000000;
  if (!use64) {
    const b = Buffer.allocUnsafe(16);
    b.writeUInt32BE(1, 0);
    b.writeUInt32BE(Number(segmentDurationMovie) >>> 0, 4);
    b.writeInt32BE(mediaTime | 0, 8);
    b.writeInt16BE(1, 12);
    b.writeInt16BE(0, 14);
    return box('edts', fullBox('elst', 0, 0, b));
  }
  const b = Buffer.allocUnsafe(24);
  b.writeUInt32BE(1, 0);
  b.writeBigUInt64BE(segmentDurationMovie, 4);
  b.writeBigInt64BE(BigInt(mediaTime), 12);
  b.writeInt16BE(1, 20);
  b.writeInt16BE(0, 22);
  return box('edts', fullBox('elst', 1, 0, b));
}

function buildSoundHdlr(): Buffer {
  const name = Buffer.from('SoundHandler\0', 'ascii');
  const b = Buffer.alloc(20 + name.length);
  b.write('soun', 4, 4, 'ascii');
  name.copy(b, 20);
  return fullBox('hdlr', 0, 0, b);
}

function buildSmhd(): Buffer {
  return fullBox('smhd', 0, 0, Buffer.alloc(4));
}

function buildAudioStts(entries: Array<{ count: number; delta: number }>): Buffer {
  const b = Buffer.allocUnsafe(4 + entries.length * 8);
  b.writeUInt32BE(entries.length >>> 0, 0);
  for (let i = 0; i < entries.length; i++) {
    b.writeUInt32BE(entries[i].count >>> 0, 4 + i * 8);
    b.writeUInt32BE(entries[i].delta >>> 0, 8 + i * 8);
  }
  return fullBox('stts', 0, 0, b);
}

function buildAudioStsz(sampleSizes: Uint32Array): Buffer {
  const b = Buffer.allocUnsafe(8 + sampleSizes.length * 4);
  b.writeUInt32BE(0, 0);
  b.writeUInt32BE(sampleSizes.length >>> 0, 4);
  for (let i = 0; i < sampleSizes.length; i++) {
    b.writeUInt32BE(sampleSizes[i] >>> 0, 8 + i * 4);
  }
  return fullBox('stsz', 0, 0, b);
}

function buildAudioTrak(
  trackId: number,
  audio: ExtractedAudioTrack,
  movieTimescale: number,
  videoMovieDuration: bigint,
  audioChunks: AudioChunk[],
  useCo64: boolean
): Buffer {
  const playableTicks = audio.mediaDuration > BigInt(audio.primingDelay)
    ? audio.mediaDuration - BigInt(audio.primingDelay)
    : audio.mediaDuration;
  let audioMovieDuration = audio.timescale > 0
    ? (playableTicks * BigInt(movieTimescale)) / BigInt(audio.timescale)
    : videoMovieDuration;
  if (audioMovieDuration > videoMovieDuration) audioMovieDuration = videoMovieDuration;
  if (audioMovieDuration <= 0n) audioMovieDuration = videoMovieDuration;

  const stbl = box(
    'stbl',
    audio.stsdBox,
    buildAudioStts(audio.sttsEntries),
    buildStsc(audioChunks.map((c) => c.samples)),
    buildAudioStsz(audio.sampleSizes),
    buildChunkOffsets(audioChunks.map((c) => c.offset), useCo64)
  );
  const minf = box('minf', buildSmhd(), buildDinf(), stbl);
  const mdia = box('mdia', buildMdhd(audio.timescale, audio.mediaDuration), buildSoundHdlr(), minf);
  const tkhd = buildAudioTkhd(trackId, audioMovieDuration);
  if (audio.primingDelay > 0) {
    return box('trak', tkhd, buildEdts(audioMovieDuration, audio.primingDelay), mdia);
  }
  return box('trak', tkhd, mdia);
}

/**
 * Computes a deterministic, 4096-byte-aligned leading byte reservation for
 * `ftyp + moov + free + mdat_largesize_hdr(16B)` so C++ NVENC threads can stream
 * AVCC video frames directly into the final MP4 file starting at `reserveBytes`
 * while rendering, and finish in <1 ms by patching only the leading header.
 *
 * Depends solely on (totalFrames, segmentCount), never on worker count, guaranteeing
 * byte-identical MP4 output across --workers 1 and --workers N.
 */
export function computeFaststartReserve(opts: FaststartReserveOptions): number {
  const frames = Math.max(1, Math.floor(opts.totalFrames));
  const segs = Math.max(1, Math.floor(opts.segmentCount));
  // Fixed MP4 box overhead (~1.2 KB with SPS/PPS up to 512 B) + stsz (4 B/frame)
  // + stss (4 B/IDR; conservatively reserve up to 1 IDR per 8 frames + 4 per segment)
  // + stsc (12 B/seg) + co64 (8 B/seg) + free header (8 B) + 16-byte mdat header.
  const maxSyncEntries = Math.min(frames, Math.max(segs * 4, Math.ceil(frames / 8) + segs * 2 + 16));
  const audioSamples = opts.audioSamples ? Math.max(0, Math.floor(opts.audioSamples)) : 0;
  const audioExtra = audioSamples > 0
    ? 1024 + (opts.audioStsdBytes ?? 256) + audioSamples * 4 + (opts.audioSttsEntries ?? 4) * 8
      + ((opts.audioChunks ?? 1) - 1) * 20
    : 0;
  const reorderExtra = opts.reorders ? frames * 8 + 64 : 0; // ctts + edit list
  const raw = 2048 + frames * 4 + maxSyncEntries * 4 + segs * 20 + audioExtra + reorderExtra + 64;
  return Math.ceil(raw / 4096) * 4096;
}

/**
 * Patches `[0 .. reserveBytes)` of a pre-streamed MP4 file with `ftyp + moov + free + mdat_hdr(16B)`
 * in a single small write (~few KB, <0.5 ms regardless of video file size).
 */
export function patchFaststartHeader(opts: PatchFaststartHeaderOptions): { totalBytes: number; headerBytes: number } {
  const { outputPath, reserveBytes, width, height, fps, segments, audioTrack } = opts;
  if (segments.length === 0) throw new Error('patchFaststartHeader requires at least one segment');
  const first = segments.find((s) => s.sps.length > 0 && s.pps.length > 0) ?? segments[0];
  const { timescale, sampleDelta } = resolveMp4Timescale(fps);

  let totalFrames = 0;
  let totalMdatBytes = 0n;
  const chunkSampleCounts: number[] = [];
  const syncSamples: number[] = [];
  const relativeChunkOffsets: bigint[] = [];

  for (const seg of segments) {
    const n = seg.sampleSizes.length;
    if (n === 0) continue;
    relativeChunkOffsets.push(totalMdatBytes);
    chunkSampleCounts.push(n);
    for (let i = 0; i < seg.syncSamples.length; i++) {
      syncSamples.push(totalFrames + Number(seg.syncSamples[i]));
    }
    totalFrames += n;
    totalMdatBytes += BigInt(seg.mdatBytes);
  }
  if (totalFrames === 0) throw new Error('patchFaststartHeader received 0 video samples');

  const duration = BigInt(totalFrames) * BigInt(sampleDelta);
  const ftyp = buildFtyp(false);
  const stsd = buildStsd(width, height, first.sps, first.pps);
  const stts = buildStts(totalFrames, sampleDelta);
  const stss = syncSamples.length > 0 ? buildStss(syncSamples) : null;
  const stsc = buildStsc(chunkSampleCounts);
  const stsz = buildStsz(totalFrames, segments);

  const mdatDataStart = BigInt(reserveBytes);
  const videoMdatBytes = totalMdatBytes;
  const audioBytes = audioTrack && audioTrack.sampleSizes.length > 0 ? BigInt(audioTrack.mdat.length) : 0n;
  totalMdatBytes = videoMdatBytes + audioBytes;
  const audioChunks = opts.audioChunks
    ?? [{ samples: audioTrack?.sampleSizes.length ?? 0, offset: opts.audioMdatOffset ?? (mdatDataStart + videoMdatBytes) }];
  const useCo64 = mdatDataStart + totalMdatBytes > 0xffffffffn
    || (audioBytes > 0n && !opts.audioChunks && audioChunks[0].offset + audioBytes > 0xffffffffn);
  const finalOffsets = opts.videoOffsets ?? relativeChunkOffsets.map((rel) => mdatDataStart + rel);
  const reorder = buildCtts(segments, sampleDelta);
  const stbl = box(
    'stbl', stsd, stts, ...(reorder ? [reorder.ctts] : []), ...(stss ? [stss] : []), stsc, stsz,
    buildChunkOffsets(finalOffsets, useCo64)
  );
  const minf = box('minf', buildVmhd(), buildDinf(), stbl);
  const mdia = box('mdia', buildMdhd(timescale, duration), buildHdlr(), minf);
  const tkhd = buildTkhd(width, height, duration);
  const trak = reorder
    ? box('trak', tkhd, buildEdts(duration, reorder.delay * sampleDelta), mdia)
    : box('trak', tkhd, mdia);
  const moov = audioTrack && audioTrack.sampleSizes.length > 0
    ? box('moov', buildMvhd(timescale, duration, 3), trak, buildAudioTrak(2, audioTrack, timescale, duration, audioChunks, useCo64))
    : box('moov', buildMvhd(timescale, duration, 2), trak);

  // Always use 16-byte largesize mdat header so mdat payload starts at exact byte `reserveBytes`.
  const mdatHdrLen = 16;
  const usedBeforeMdat = ftyp.length + moov.length;
  const freeBytes = reserveBytes - mdatHdrLen - usedBeforeMdat;
  if (freeBytes !== 0 && freeBytes < 8) {
    throw new Error(`Reserved faststart header (${reserveBytes} B) too small for moov (${usedBeforeMdat} B)`);
  }

  const header = Buffer.alloc(reserveBytes);
  let o = 0;
  ftyp.copy(header, o); o += ftyp.length;
  moov.copy(header, o); o += moov.length;
  if (freeBytes >= 8) {
    header.writeUInt32BE(freeBytes >>> 0, o);
    header.write('free', o + 4, 4, 'ascii');
    o += freeBytes;
  }
  header.writeUInt32BE(1, o); // largesize sentinel
  header.write('mdat', o + 4, 4, 'ascii');
  header.writeBigUInt64BE(totalMdatBytes + 16n, o + 8);

  const fd = fs.openSync(outputPath, 'r+');
  try {
    let written = 0;
    while (written < header.length) {
      const n = fs.writeSync(fd, header, written, header.length - written, written);
      if (n <= 0) throw new Error('Short write while patching MP4 faststart header');
      written += n;
    }
  } finally {
    fs.closeSync(fd);
  }
  return { totalBytes: Number(mdatDataStart + totalMdatBytes), headerBytes: reserveBytes };
}

/**
 * Builds an ISO-BMFF Fragmented MP4 (fMP4) initialization segment (`ftyp + moov[mvex/trex]`),
 * suitable for live streaming (MSE, HLS/DASH, HTTP chunked transfer, stdout pipes).
 */
export function buildFmp4InitSegment(opts: Fmp4InitOptions): Buffer {
  const { width, height, fps, sps, pps } = opts;
  const { timescale, sampleDelta } = resolveMp4Timescale(fps);
  const ftyp = buildFtyp(true);
  const stsd = buildStsd(width, height, sps, pps);
  const stbl = box('stbl', stsd, buildStts(0, sampleDelta), buildStsc([]), buildStsz(0, []), buildChunkOffsets([], false));
  const minf = box('minf', buildVmhd(), buildDinf(), stbl);
  const mdia = box('mdia', buildMdhd(timescale, 0n), buildHdlr(), minf);
  const trak = box('trak', buildTkhd(width, height, 0n), mdia);

  const trexBody = Buffer.allocUnsafe(20);
  trexBody.writeUInt32BE(1, 0); // track_ID
  trexBody.writeUInt32BE(1, 4); // default_sample_description_index
  trexBody.writeUInt32BE(sampleDelta >>> 0, 8); // default_sample_duration
  trexBody.writeUInt32BE(0, 12); // default_sample_size
  trexBody.writeUInt32BE(0x01010000, 16); // default_sample_flags (non-sync P-frame)
  const mvex = box('mvex', fullBox('trex', 0, 0, trexBody));
  const moov = box('moov', buildMvhd(timescale, 0n), trak, mvex);
  return Buffer.concat([ftyp, moov]);
}

/**
 * Builds an ISO-BMFF Fragmented MP4 media segment (`moof[mfhd + traf(tfhd + tfdt + trun)] + mdat`).
 * Returns separate `[moof, mdatHdr, mdat]` buffers or concatenated fragment for zero-copy streaming.
 */
export function buildFmp4MediaSegmentParts(opts: Fmp4MediaSegmentOptions): Buffer[] {
  const { sequenceNumber, baseMediaDecodeTime, mdat, sampleSizes, syncSamples } = opts;
  const n = sampleSizes.length;
  if (n === 0) throw new Error('buildFmp4MediaSegment requires at least one sample');

  const syncSet = new Set<number>();
  for (let i = 0; i < syncSamples.length; i++) syncSet.add(Number(syncSamples[i]));

  const mfhdBody = Buffer.allocUnsafe(4);
  mfhdBody.writeUInt32BE(sequenceNumber >>> 0, 0);
  const mfhd = fullBox('mfhd', 0, 0, mfhdBody);

  // tfhd: flags 0x020000 = default-base-is-moof
  const tfhdBody = Buffer.allocUnsafe(4);
  tfhdBody.writeUInt32BE(1, 0); // track_ID
  const tfhd = fullBox('tfhd', 0, 0x020000, tfhdBody);

  // tfdt v1 (64-bit baseMediaDecodeTime)
  const tfdtBody = Buffer.allocUnsafe(8);
  tfdtBody.writeBigUInt64BE(baseMediaDecodeTime, 0);
  const tfdt = fullBox('tfdt', 1, 0, tfdtBody);

  // trun: data-offset-present (0x1) | sample-size-present (0x200) | sample-flags-present (0x400)
  const trunFlags = 0x000001 | 0x000200 | 0x000400;
  const trunBody = Buffer.allocUnsafe(8 + n * 8);
  trunBody.writeUInt32BE(n >>> 0, 0);
  trunBody.writeInt32BE(0, 4); // placeholder for data_offset, patched once moof size is known
  let to = 8;
  for (let i = 0; i < n; i++) {
    trunBody.writeUInt32BE(sampleSizes[i] >>> 0, to);
    const isSync = syncSet.has(i + 1);
    trunBody.writeUInt32BE(isSync ? 0x02000000 : 0x01010000, to + 4);
    to += 8;
  }
  const trunPlaceholder = fullBox('trun', 0, trunFlags, trunBody);
  const trafPlaceholder = box('traf', tfhd, tfdt, trunPlaceholder);
  const moofSize = 8 + mfhd.length + trafPlaceholder.length;
  const mdatLarge = BigInt(mdat.length) + 8n > 0xffffffffn;
  const mdatHdrLen = mdatLarge ? 16 : 8;
  const dataOffset = moofSize + mdatHdrLen;

  trunBody.writeInt32BE(dataOffset, 4);
  const trun = fullBox('trun', 0, trunFlags, trunBody);
  const traf = box('traf', tfhd, tfdt, trun);
  const moof = box('moof', mfhd, traf);

  const mdatHdr = Buffer.allocUnsafe(mdatHdrLen);
  if (mdatLarge) {
    mdatHdr.writeUInt32BE(1, 0);
    mdatHdr.write('mdat', 4, 4, 'ascii');
    mdatHdr.writeBigUInt64BE(BigInt(mdat.length) + 16n, 8);
  } else {
    mdatHdr.writeUInt32BE((mdat.length + 8) >>> 0, 0);
    mdatHdr.write('mdat', 4, 4, 'ascii');
  }
  return mdat.length > 0 ? [moof, mdatHdr, mdat] : [moof, mdatHdr];
}

export function buildFmp4MediaSegment(opts: Fmp4MediaSegmentOptions): Buffer {
  return Buffer.concat(buildFmp4MediaSegmentParts(opts));
}

/**
 * Writes a standards-compliant, +faststart (moov before mdat) H.264 MP4 directly from in-memory
 * AVCC segments in a single sequential disk write pass (zero temp files, zero ffmpeg spawn).
 */
export function writeFaststartMp4(opts: FaststartMp4Options): number {
  const { width, height, fps, segments, outputPath, audioTrack } = opts;
  if (segments.length === 0) throw new Error('writeFaststartMp4 requires at least one segment');
  const first = segments.find((s) => s.sps.length > 0 && s.pps.length > 0) ?? segments[0];
  const { timescale, sampleDelta } = resolveMp4Timescale(fps);

  let totalFrames = 0;
  let totalMdatBytes = 0n;
  const chunkSampleCounts: number[] = [];
  const syncSamples: number[] = [];
  const relativeChunkOffsets: bigint[] = [];

  for (const seg of segments) {
    const n = seg.sampleSizes.length;
    if (n === 0) continue;
    relativeChunkOffsets.push(totalMdatBytes);
    chunkSampleCounts.push(n);
    for (let i = 0; i < seg.syncSamples.length; i++) {
      syncSamples.push(totalFrames + Number(seg.syncSamples[i]));
    }
    totalFrames += n;
    totalMdatBytes += BigInt(seg.mdat.length);
  }
  if (totalFrames === 0) throw new Error('writeFaststartMp4 received 0 video samples');

  const duration = BigInt(totalFrames) * BigInt(sampleDelta);
  const ftyp = buildFtyp(false);
  const stsd = buildStsd(width, height, first.sps, first.pps);
  const stts = buildStts(totalFrames, sampleDelta);
  const stss = syncSamples.length > 0 ? buildStss(syncSamples) : null;
  const stsc = buildStsc(chunkSampleCounts);
  const stsz = buildStsz(totalFrames, segments);

  const hasAudio = Boolean(audioTrack && audioTrack.sampleSizes.length > 0 && audioTrack.mdat.length > 0);
  const videoMdatBytes = totalMdatBytes;
  if (hasAudio && audioTrack) totalMdatBytes += BigInt(audioTrack.mdat.length);

  const mdatLarge = totalMdatBytes + 8n > 0xffffffffn;
  const mdatHdrLen = mdatLarge ? 16n : 8n;

  const assembleMoov = (offsets: bigint[], audioOffset: bigint, useCo64: boolean): Buffer => {
    const stblChildren = stss
      ? [stsd, stts, stss, stsc, stsz, buildChunkOffsets(offsets, useCo64)]
      : [stsd, stts, stsc, stsz, buildChunkOffsets(offsets, useCo64)];
    const stbl = box('stbl', ...stblChildren);
    const minf = box('minf', buildVmhd(), buildDinf(), stbl);
    const mdia = box('mdia', buildMdhd(timescale, duration), buildHdlr(), minf);
    const trak = box('trak', buildTkhd(width, height, duration), mdia);
    if (hasAudio && audioTrack) {
      return box('moov', buildMvhd(timescale, duration, 3), trak, buildAudioTrak(2, audioTrack, timescale, duration, [{ samples: audioTrack.sampleSizes.length, offset: audioOffset }], useCo64));
    }
    return box('moov', buildMvhd(timescale, duration, 2), trak);
  };

  let useCo64 = false;
  let probeMoov = assembleMoov(relativeChunkOffsets, videoMdatBytes, false);
  let mdatDataStart = BigInt(ftyp.length) + BigInt(probeMoov.length) + mdatHdrLen;
  if (mdatDataStart + totalMdatBytes > 0xffffffffn) {
    useCo64 = true;
    probeMoov = assembleMoov(relativeChunkOffsets, videoMdatBytes, true);
    mdatDataStart = BigInt(ftyp.length) + BigInt(probeMoov.length) + mdatHdrLen;
  }
  const finalOffsets = relativeChunkOffsets.map((rel) => mdatDataStart + rel);
  const moov = assembleMoov(finalOffsets, mdatDataStart + videoMdatBytes, useCo64);

  const mdatHdr = mdatLarge ? Buffer.allocUnsafe(16) : Buffer.allocUnsafe(8);
  if (mdatLarge) {
    mdatHdr.writeUInt32BE(1, 0);
    mdatHdr.write('mdat', 4, 4, 'ascii');
    mdatHdr.writeBigUInt64BE(totalMdatBytes + 16n, 8);
  } else {
    mdatHdr.writeUInt32BE(Number(totalMdatBytes + 8n) >>> 0, 0);
    mdatHdr.write('mdat', 4, 4, 'ascii');
  }

  const chunks: Buffer[] = [ftyp, moov, mdatHdr];
  for (const seg of segments) {
    if (seg.mdat.length > 0) chunks.push(seg.mdat);
  }
  if (hasAudio && audioTrack) {
    chunks.push(audioTrack.mdat);
  }

  const fd = fs.openSync(outputPath, 'w');
  let written = 0;
  try {
    const MAX_IOV = 64;
    for (let i = 0; i < chunks.length; i += MAX_IOV) {
      const slice = chunks.slice(i, i + MAX_IOV);
      let sliceTotal = 0;
      for (const b of slice) sliceTotal += b.length;
      let done = 0;
      let idx = 0;
      let off = 0;
      while (done < sliceTotal) {
        const views: Buffer[] = [];
        if (off > 0) views.push(slice[idx].subarray(off));
        else views.push(slice[idx]);
        for (let j = idx + 1; j < slice.length; j++) views.push(slice[j]);
        const n = fs.writevSync(fd, views);
        if (n <= 0) throw new Error('Short write while writing MP4 output');
        done += n;
        written += n;
        let rem = n;
        while (rem > 0 && idx < slice.length) {
          const avail = slice[idx].length - off;
          if (rem >= avail) {
            rem -= avail;
            idx++;
            off = 0;
          } else {
            off += rem;
            rem = 0;
          }
        }
      }
    }
  } finally {
    fs.closeSync(fd);
  }
  return written;
}

/**
 * Helper: converts a raw H.264 Annex-B bitstream (with 1 access unit per IDR/non-IDR frame)
 * into an AvccSegment for testing or file-based fallback.
 */
export function annexBToAvccSegment(annexB: Buffer): AvccSegment {
  const nals: Buffer[] = [];
  const len = annexB.length;
  const findStart = (pos: number): [number, number] => {
    for (let p = pos; p + 2 < len; p++) {
      if (annexB[p] === 0 && annexB[p + 1] === 0) {
        if (annexB[p + 2] === 1) return [p, 3];
        if (p + 3 < len && annexB[p + 2] === 0 && annexB[p + 3] === 1) return [p, 4];
      }
    }
    return [-1, 0];
  };
  let [cur, sc] = findStart(0);
  while (cur !== -1) {
    const nalStart = cur + sc;
    const [next, nextSc] = findStart(nalStart);
    const nalEnd = next === -1 ? len : next;
    if (nalEnd > nalStart) nals.push(annexB.subarray(nalStart, nalEnd));
    cur = next;
    sc = nextSc;
  }

  let sps = Buffer.alloc(0);
  let pps = Buffer.alloc(0);
  const sampleParts: Buffer[] = [];
  const sampleSizes: number[] = [];
  const syncSamples: number[] = [];
  let curSampleNals: Buffer[] = [];
  let curSampleIsIdr = false;
  let curHasVcl = false;

  const flushSample = () => {
    if (!curHasVcl) return;
    let sz = 0;
    for (const n of curSampleNals) {
      const lp = Buffer.allocUnsafe(4);
      lp.writeUInt32BE(n.length >>> 0, 0);
      sampleParts.push(lp, n);
      sz += 4 + n.length;
    }
    sampleSizes.push(sz);
    if (curSampleIsIdr) syncSamples.push(sampleSizes.length);
    curSampleNals = [];
    curSampleIsIdr = false;
    curHasVcl = false;
  };

  for (const nal of nals) {
    const nalType = nal[0] & 0x1f;
    if (nalType === 7) {
      if (curHasVcl) flushSample();
      if (sps.length === 0) sps = Buffer.from(nal);
      continue;
    }
    if (nalType === 8) {
      if (pps.length === 0) pps = Buffer.from(nal);
      continue;
    }
    if (nalType === 9) {
      if (curHasVcl) flushSample();
      continue;
    }
    const isVcl = nalType >= 1 && nalType <= 5;
    if (isVcl && curHasVcl) {
      if (nal.length >= 2 && (nal[1] & 0x80) !== 0) {
        flushSample();
      }
    }
    if (isVcl) {
      curHasVcl = true;
      if (nalType === 5) curSampleIsIdr = true;
    }
    curSampleNals.push(nal);
  }
  flushSample();

  return { sps, pps, mdat: Buffer.concat(sampleParts), sampleSizes, syncSamples };
}


interface Mp4BoxSlice {
  type: string;
  start: number;
  headerSize: number;
  end: number;
}

function listChildBoxes(buf: Buffer, start: number, end: number): Mp4BoxSlice[] {
  const out: Mp4BoxSlice[] = [];
  let off = start;
  while (off + 8 <= end) {
    let size = buf.readUInt32BE(off);
    const type = buf.toString('ascii', off + 4, off + 8);
    let headerSize = 8;
    if (size === 1) {
      if (off + 16 > end) break;
      const big = buf.readBigUInt64BE(off + 8);
      if (big > BigInt(end - off)) break;
      size = Number(big);
      headerSize = 16;
    } else if (size === 0) {
      size = end - off;
    }
    if (size < headerSize || off + size > end) break;
    out.push({ type, start: off, headerSize, end: off + size });
    off += size;
  }
  return out;
}

function findChildBox(buf: Buffer, start: number, end: number, type: string): Mp4BoxSlice | null {
  for (const b of listChildBoxes(buf, start, end)) {
    if (b.type === type) return b;
  }
  return null;
}

function readTopLevelBox(fd: number, fileSize: number, targetType: string): Buffer | null {
  const hdr = Buffer.allocUnsafe(16);
  let pos = 0;
  while (pos + 8 <= fileSize) {
    const n = fs.readSync(fd, hdr, 0, Math.min(16, fileSize - pos), pos);
    if (n < 8) break;
    let size = hdr.readUInt32BE(0);
    const type = hdr.toString('ascii', 4, 8);
    let headerSize = 8;
    if (size === 1) {
      if (n < 16) break;
      const big = hdr.readBigUInt64BE(8);
      if (big > BigInt(fileSize - pos)) break;
      size = Number(big);
      headerSize = 16;
    } else if (size === 0) {
      size = fileSize - pos;
    }
    if (size < headerSize || pos + size > fileSize) break;
    if (type === targetType) {
      const boxBuf = Buffer.allocUnsafe(size);
      let got = 0;
      while (got < size) {
        const r = fs.readSync(fd, boxBuf, got, size - got, pos + got);
        if (r <= 0) break;
        got += r;
      }
      return got === size ? boxBuf : null;
    }
    pos += size;
  }
  return null;
}

/**
 * Extracts and trims the first ISO-BMFF audio ('soun') track from an MP4/M4A/MOV file
 * directly without spawning FFmpeg. Reads only the 'moov' box and the needed audio sample
 * bytes (typically <500 KB for 15 s of AAC) in <1 ms.
 *
 * Returns null if the file is not an ISO-BMFF container or has no usable audio track.
 */
export function extractMp4AudioTrack(filePath: string, maxDurationSec?: number): ExtractedAudioTrack | null {
  if (!fs.existsSync(filePath)) return null;
  const stat = fs.statSync(filePath);
  if (!stat.isFile() || stat.size < 24) return null;

  const fd = fs.openSync(filePath, 'r');
  try {
    const moov = readTopLevelBox(fd, stat.size, 'moov');
    if (!moov) return null;
    const moovHdr = moov.readUInt32BE(0) === 1 ? 16 : 8;
    const traks = listChildBoxes(moov, moovHdr, moov.length).filter((b) => b.type === 'trak');

    for (const trak of traks) {
      const mdia = findChildBox(moov, trak.start + trak.headerSize, trak.end, 'mdia');
      if (!mdia) continue;
      const hdlr = findChildBox(moov, mdia.start + mdia.headerSize, mdia.end, 'hdlr');
      if (!hdlr || hdlr.end - hdlr.start < hdlr.headerSize + 12) continue;
      const handlerType = moov.toString('ascii', hdlr.start + hdlr.headerSize + 8, hdlr.start + hdlr.headerSize + 12);
      if (handlerType !== 'soun') continue;

      const mdhd = findChildBox(moov, mdia.start + mdia.headerSize, mdia.end, 'mdhd');
      const minf = findChildBox(moov, mdia.start + mdia.headerSize, mdia.end, 'minf');
      if (!mdhd || !minf) continue;
      const stbl = findChildBox(moov, minf.start + minf.headerSize, minf.end, 'stbl');
      if (!stbl) continue;

      const mdhdOff = mdhd.start + mdhd.headerSize;
      const mdhdVer = moov[mdhdOff];
      const timescale = mdhdVer === 1
        ? moov.readUInt32BE(mdhdOff + 20)
        : moov.readUInt32BE(mdhdOff + 12);
      if (!timescale || timescale <= 0) continue;

      // Optional priming delay from edts/elst (e.g. 1024 samples for AAC-LC).
      let primingDelay = 0;
      const edts = findChildBox(moov, trak.start + trak.headerSize, trak.end, 'edts');
      if (edts) {
        const elst = findChildBox(moov, edts.start + edts.headerSize, edts.end, 'elst');
        if (elst && elst.end - elst.start >= elst.headerSize + 8) {
          const eo = elst.start + elst.headerSize;
          const elstVer = moov[eo];
          const elstCnt = moov.readUInt32BE(eo + 4);
          if (elstCnt >= 1) {
            const entryOff = eo + 8;
            if (elstVer === 1 && entryOff + 20 <= elst.end) {
              const mt = Number(moov.readBigInt64BE(entryOff + 8));
              if (mt > 0 && Number.isSafeInteger(mt)) primingDelay = mt;
            } else if (elstVer === 0 && entryOff + 12 <= elst.end) {
              const mt = moov.readInt32BE(entryOff + 4);
              if (mt > 0) primingDelay = mt;
            }
          }
        }
      }

      const stblStart = stbl.start + stbl.headerSize;
      const stsd = findChildBox(moov, stblStart, stbl.end, 'stsd');
      const stts = findChildBox(moov, stblStart, stbl.end, 'stts');
      const stsc = findChildBox(moov, stblStart, stbl.end, 'stsc');
      const stsz = findChildBox(moov, stblStart, stbl.end, 'stsz');
      const stco = findChildBox(moov, stblStart, stbl.end, 'stco');
      const co64 = findChildBox(moov, stblStart, stbl.end, 'co64');
      if (!stsd || !stts || !stsc || !stsz || (!stco && !co64)) continue;

      // Copy stsd verbatim (patch data_reference_index to 1 if needed) and inspect codec/channels/sampleRate.
      const stsdBox = Buffer.from(moov.subarray(stsd.start, stsd.end));
      if (stsdBox.length < 16 + 36) continue;
      const codec = stsdBox.toString('ascii', 16 + 4, 16 + 8);
      if (stsdBox.readUInt16BE(16 + 14) !== 1) stsdBox.writeUInt16BE(1, 16 + 14);
      const channels = stsdBox.readUInt16BE(16 + 24) || 2;
      const sampleRate = (stsdBox.readUInt32BE(16 + 32) >>> 16) || timescale;

      // Parse stsz
      const stszOff = stsz.start + stsz.headerSize;
      const fixedSize = moov.readUInt32BE(stszOff + 4);
      const totalSamples = moov.readUInt32BE(stszOff + 8);
      if (totalSamples === 0) continue;
      // Both numbers come from the file: a sample needs at least the bytes it claims, so a few hundred bytes
      // cannot ask for gigabytes of memory.
      if (totalSamples * Math.max(1, fixedSize) > stat.size) {
        throw new Error(`"${filePath}" is damaged: its header names ${totalSamples} audio samples, more than the file can hold`);
      }
      const allSizes = new Uint32Array(totalSamples);
      if (fixedSize > 0) {
        allSizes.fill(fixedSize);
      } else {
        if (stszOff + 12 + totalSamples * 4 > stsz.end) continue;
        for (let i = 0; i < totalSamples; i++) {
          allSizes[i] = moov.readUInt32BE(stszOff + 12 + i * 4);
        }
      }

      // Parse stts and determine how many samples to keep for [0 .. maxDurationSec)
      const sttsOff = stts.start + stts.headerSize;
      const sttsCount = moov.readUInt32BE(sttsOff + 4);
      const targetMediaTicks = maxDurationSec !== undefined && Number.isFinite(maxDurationSec) && maxDurationSec > 0
        ? BigInt(primingDelay) + BigInt(Math.round(maxDurationSec * timescale))
        : null;

      let keepSamples = 0;
      let mediaDuration = 0n;
      const sttsEntries: Array<{ count: number; delta: number }> = [];
      for (let i = 0; i < sttsCount; i++) {
        const eo = sttsOff + 8 + i * 8;
        if (eo + 8 > stts.end) break;
        const cnt = moov.readUInt32BE(eo);
        const delta = moov.readUInt32BE(eo + 4);
        if (cnt === 0) continue;
        const avail = Math.min(cnt, totalSamples - keepSamples);
        if (avail <= 0) break;

        if (targetMediaTicks === null || delta === 0) {
          sttsEntries.push({ count: avail, delta });
          keepSamples += avail;
          mediaDuration += BigInt(avail) * BigInt(delta);
        } else {
          const remTicks = targetMediaTicks > mediaDuration ? targetMediaTicks - mediaDuration : 0n;
          if (remTicks === 0n) break;
          // Ceiling division so audio covers the full requested video duration (elst trims any fractional frame tail).
          const need = Number((remTicks + BigInt(delta) - 1n) / BigInt(delta));
          const take = Math.min(avail, Math.max(1, need));
          sttsEntries.push({ count: take, delta });
          keepSamples += take;
          mediaDuration += BigInt(take) * BigInt(delta);
          if (mediaDuration >= targetMediaTicks) break;
        }
      }
      if (keepSamples === 0) continue;

      // Parse chunk offsets (stco or co64)
      const chunkOffsets: number[] = [];
      if (stco) {
        const o = stco.start + stco.headerSize;
        const nChunks = moov.readUInt32BE(o + 4);
        for (let i = 0; i < nChunks && o + 8 + i * 4 + 4 <= stco.end; i++) {
          chunkOffsets.push(moov.readUInt32BE(o + 8 + i * 4));
        }
      } else if (co64) {
        const o = co64.start + co64.headerSize;
        const nChunks = moov.readUInt32BE(o + 4);
        for (let i = 0; i < nChunks && o + 8 + i * 8 + 8 <= co64.end; i++) {
          chunkOffsets.push(Number(moov.readBigUInt64BE(o + 8 + i * 8)));
        }
      }
      if (chunkOffsets.length === 0) continue;

      // Parse stsc (1-based first_chunk, samples_per_chunk)
      const stscOff = stsc.start + stsc.headerSize;
      const stscCount = moov.readUInt32BE(stscOff + 4);
      const stscRuns: Array<{ firstChunk: number; spc: number }> = [];
      for (let i = 0; i < stscCount && stscOff + 8 + i * 12 + 12 <= stsc.end; i++) {
        stscRuns.push({
          firstChunk: moov.readUInt32BE(stscOff + 8 + i * 12),
          spc: moov.readUInt32BE(stscOff + 8 + i * 12 + 4)
        });
      }
      if (stscRuns.length === 0) continue;

      // Build coalesced disk read spans for samples [0 .. keepSamples)
      const spans: Array<{ fileOff: number; len: number }> = [];
      let totalAudioBytes = 0;
      let sampleIdx = 0;
      let runIdx = 0;
      for (let c = 0; c < chunkOffsets.length && sampleIdx < keepSamples; c++) {
        const chunk1 = c + 1;
        while (runIdx + 1 < stscRuns.length && stscRuns[runIdx + 1].firstChunk <= chunk1) {
          runIdx++;
        }
        const spc = stscRuns[runIdx].spc;
        let chunkBytes = 0;
        const takeInChunk = Math.min(spc, keepSamples - sampleIdx);
        for (let k = 0; k < takeInChunk; k++) {
          chunkBytes += allSizes[sampleIdx++];
        }
        if (chunkBytes <= 0) continue;
        const fileOff = chunkOffsets[c];
        if (fileOff < 0 || fileOff + chunkBytes > stat.size) {
          throw new Error(`Audio chunk out of bounds in "${filePath}" (offset=${fileOff}, len=${chunkBytes}, size=${stat.size})`);
        }
        const prev = spans.length > 0 ? spans[spans.length - 1] : null;
        if (prev && prev.fileOff + prev.len === fileOff) {
          prev.len += chunkBytes;
        } else {
          spans.push({ fileOff, len: chunkBytes });
        }
        totalAudioBytes += chunkBytes;
      }
      if (sampleIdx < keepSamples || totalAudioBytes === 0) continue;

      const mdat = Buffer.allocUnsafe(totalAudioBytes);
      let dstOff = 0;
      for (const sp of spans) {
        let rem = sp.len;
        let fPos = sp.fileOff;
        while (rem > 0) {
          const r = fs.readSync(fd, mdat, dstOff, rem, fPos);
          if (r <= 0) throw new Error(`Unexpected EOF reading audio track from "${filePath}"`);
          dstOff += r;
          fPos += r;
          rem -= r;
        }
      }

      return {
        stsdBox,
        timescale,
        mediaDuration,
        primingDelay,
        sttsEntries,
        sampleSizes: allSizes.subarray(0, keepSamples),
        mdat,
        codec,
        sampleRate,
        channels,
        sourcePath: filePath
      };
    }
    return null;
  } finally {
    fs.closeSync(fd);
  }
}
