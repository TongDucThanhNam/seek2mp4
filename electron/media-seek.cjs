'use strict';

// Zero-dependency ISO-BMFF (MP4/MOV) video track demuxer + WebCodecs sequential GPU decoder
// and pluggable seek adapter (window.seek, Remotion, Hyperframes, HTML5 <video>, Web Animations).

const videoRedirectMod = require('./video-source-redirect.cjs');
const { isMatroska, parseWebmVideoTrack } = require('./webm-demux.cjs');
const { fromBuffer, fromFile, mp4Index } = require('./media-file.cjs');
const { isNetworkPath, readableLocalPath } = require('./local-files.cjs');

// macOS GPU capture only (worker.cjs passes macGpu): Chromium can drop the pixels of the overlay
// canvas in a segment's compositor reset, and they stay missing until the next draw. So draw on
// every seek there, even when the video frame has not changed.
let redrawHeldFrames = false;
// Elsewhere the same loss is rare (Windows: 1 in 13 renders of a page with one clip, four renders at a
// time), so one more draw at the first seek of every segment is enough. preload.cjs counts the segments.
let segment = 0;
const segmentStarted = () => { segment++; };

function getVideoSrcUrl(v) {
  if (!v) return '';
  return (v.getAttribute && v.getAttribute('src') && v.src) || v.currentSrc || v.src || (v.querySelector && v.querySelector('source') && v.querySelector('source').src) || '';
}

const COLOR_PRIMARIES = { 1: 'bt709', 5: 'bt470bg', 6: 'smpte170m', 9: 'bt2020', 12: 'smpte432' };
const COLOR_TRANSFER = { 1: 'bt709', 6: 'smpte170m', 8: 'linear', 13: 'iec61966-2-1', 14: 'bt709', 15: 'bt709', 16: 'pq', 18: 'hlg' };
const COLOR_MATRIX = { 0: 'rgb', 1: 'bt709', 5: 'bt470bg', 6: 'smpte170m', 9: 'bt2020-ncl' };

// The colour description in the SPS of an avcC box: { primaries, transfer, matrix, fullRange }, or null.
function avcColor(avcC) {
  if (!avcC || avcC.length < 9 || (avcC[5] & 31) === 0) return null;
  const size = (avcC[6] << 8) | avcC[7];
  const sps = [];
  for (let i = 8, zeros = 0; i < Math.min(avcC.length, 8 + size); i++) {
    if (zeros >= 2 && avcC[i] === 3) { zeros = 0; continue; } // emulation prevention
    zeros = avcC[i] === 0 ? zeros + 1 : 0;
    sps.push(avcC[i]);
  }
  let at = 8; // past the NAL header
  const bits = (n) => { let v = 0; for (; n > 0; n--, at++) v = v * 2 + (((sps[at >> 3] || 0) >> (7 - (at & 7))) & 1); return v; };
  const ue = () => { let z = 0; while (z < 32 && bits(1) === 0) z++; return 2 ** z - 1 + bits(z); };
  const se = () => { const v = ue(); return v & 1 ? (v + 1) / 2 : -v / 2; };
  const profile = bits(8);
  bits(16);
  ue();
  if ([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135].includes(profile)) {
    const chroma = ue();
    if (chroma === 3) bits(1);
    ue(); ue(); bits(1);
    if (bits(1)) {
      for (let i = 0; i < (chroma === 3 ? 12 : 8); i++) {
        if (!bits(1)) continue;
        for (let j = 0, last = 8, next = 8; j < (i < 6 ? 16 : 64); j++) {
          if (next !== 0) next = (last + se() + 256) % 256;
          last = next === 0 ? last : next;
        }
      }
    }
  }
  ue();
  const poc = ue();
  if (poc === 0) ue();
  else if (poc === 1) { bits(1); se(); se(); for (let n = ue(); n > 0 && at < sps.length * 8; n--) se(); }
  ue(); bits(1); ue(); ue();
  if (!bits(1)) bits(1);
  bits(1);
  if (bits(1)) { ue(); ue(); ue(); ue(); }
  if (!bits(1)) return null; // no VUI
  if (bits(1) && bits(8) === 255) bits(32);
  if (bits(1)) bits(1);
  if (!bits(1)) return null;
  bits(3);
  const fullRange = bits(1) === 1;
  if (at > sps.length * 8) return null;
  return bits(1) ? { primaries: bits(8), transfer: bits(8), matrix: bits(8), fullRange } : { primaries: 2, transfer: 2, matrix: 2, fullRange };
}

// VideoDecoder treats every stream as limited-range BT.709, even one tagged otherwise, where a
// <video> element reads the tags and takes an untagged picture below 720 lines for BT.601. This is
// the colorSpace to configure it with, or null when BT.709 is right.
function decoderColorSpace(track) {
  const tags = track.color || { primaries: 2, transfer: 2, matrix: 2, fullRange: false };
  const guess = track.codedHeight < 720 ? 'smpte170m' : 'bt709';
  const matrix = COLOR_MATRIX[tags.matrix] || guess;
  const sd = matrix === 'smpte170m' || matrix === 'bt470bg' ? matrix : 'bt709';
  const space = {
    matrix, primaries: COLOR_PRIMARIES[tags.primaries] || sd,
    transfer: COLOR_TRANSFER[tags.transfer] || (sd === 'bt709' ? 'bt709' : 'smpte170m'), fullRange: tags.fullRange
  };
  return space.matrix === 'bt709' && space.primaries === 'bt709' && space.transfer === 'bt709' && !space.fullRange ? null : space;
}

// The WebCodecs codec string of a decoder configuration record. entry: the MP4 sample entry, which
// says where an HEVC stream keeps its parameter sets.
function configCodec(box, cfg, entry = 'hvc1') {
  const hex = (b) => b.toString(16).padStart(2, '0');
  const two = (n) => String(n).padStart(2, '0');
  if (box === 'avcC' && cfg.length >= 4) return 'avc1.' + hex(cfg[1]) + hex(cfg[2]) + hex(cfg[3]);
  if (box === 'hvcC' && cfg.length >= 13) {
    const profileSpace = ['', 'A', 'B', 'C'][(cfg[1] >> 6) & 3];
    return `${entry}.${profileSpace}${cfg[1] & 0x1f}.6.${(cfg[1] & 0x20) ? 'H' : 'L'}${cfg[12]}.B0`;
  }
  if (box === 'vpcC' && cfg.length >= 8) return `vp09.${two(cfg[4])}.${two(cfg[5])}.${two((cfg[6] >> 4) & 0xf || 8)}`;
  if (box === 'av1C' && cfg.length >= 4) {
    const bitDepth = (cfg[2] & 0x40) ? ((cfg[2] & 0x20) ? 12 : 10) : 8;
    return `av01.${(cfg[1] >> 5) & 7}.${two(cfg[1] & 31)}${(cfg[2] >> 7) ? 'H' : 'M'}.${two(bitDepth)}`;
  }
  return '';
}
const CONFIG_BOXES = { avc1: 'avcC', avc3: 'avcC', hvc1: 'hvcC', hev1: 'hvcC', vp09: 'vpcC', vp08: 'vpcC', av01: 'av1C' };

// Degrees clockwise the picture is turned by the matrix of a track header: phones record upright
// video lying down and say so here.
function matrixRotation(a, b, c, d) {
  if (a === 0 && d === 0 && b !== 0) return b > 0 ? 90 : 270;
  return b === 0 && c === 0 && a < 0 && d < 0 ? 180 : 0;
}

// input: the bytes of the file, or what media-file.cjs gives for it.
function parseMp4VideoTrack(input) {
  const source = typeof input.bytes === 'function' ? input : fromBuffer(input);
  const { u8, fileAt } = mp4Index(source);
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const readType = (o) => String.fromCharCode(u8[o], u8[o + 1], u8[o + 2], u8[o + 3]);

  const iterBoxes = (start, end, cb) => {
    let o = start;
    while (o + 8 <= end) {
      let size = dv.getUint32(o);
      const type = readType(o + 4);
      let hdr = 8;
      if (size === 1) {
        if (o + 16 > end) break;
        size = Number(dv.getBigUint64(o + 8));
        hdr = 16;
      } else if (size === 0) {
        size = end - o;
      }
      if (size < hdr || o + size > end) break;
      cb(type, o + hdr, o + size);
      o += size;
    }
  };

  const findBox = (start, end, target) => {
    let found = null;
    iterBoxes(start, end, (t, s, e) => {
      if (!found && t === target) found = [s, e];
    });
    return found;
  };

  const moov = findBox(0, u8.length, 'moov');
  if (!moov) return null;

  let mvhdTimescale = 1000;
  const mvhd = findBox(moov[0], moov[1], 'mvhd');
  if (mvhd && mvhd[1] - mvhd[0] >= 16) {
    const v = u8[mvhd[0]];
    mvhdTimescale = v === 1 ? dv.getUint32(mvhd[0] + 20) : dv.getUint32(mvhd[0] + 12);
  }

  // The edit list: where in the media the track starts ({ mediaTime } in its own ticks, or null) and
  // how long nothing is shown before it.
  const editStart = (s, e) => {
    const edit = { mediaTime: null, delayUs: 0 };
    const edts = findBox(s, e, 'edts');
    const elst = edts && findBox(edts[0], edts[1], 'elst');
    if (!elst || elst[1] - elst[0] < 8) return edit;
    const v1 = u8[elst[0]] === 1;
    const count = dv.getUint32(elst[0] + 4);
    for (let i = 0, o = elst[0] + 8; i < count && o + (v1 ? 20 : 12) <= elst[1]; i++, o += v1 ? 20 : 12) {
      const length = v1 ? Number(dv.getBigUint64(o)) : dv.getUint32(o);
      const mediaTime = v1 ? Number(dv.getBigInt64(o + 8)) : dv.getInt32(o + 4);
      if (mediaTime !== -1) { edit.mediaTime = mediaTime; break; }
      edit.delayUs += Math.round((length / Math.max(1, mvhdTimescale)) * 1e6);
    }
    return edit;
  };

  // The samples of a fragmented file (moof/traf/trun): screen recorders, streams and DASH write
  // those. Their times count from 0, so a stream that starts later keeps its delay, as in ffmpeg.
  const readFragments = (trackId, timescale, edit) => {
    let preset = { dur: 0, size: 0, flags: 0 };
    const mvex = findBox(moov[0], moov[1], 'mvex');
    if (mvex) {
      iterBoxes(mvex[0], mvex[1], (t, s) => {
        if (t === 'trex' && dv.getUint32(s + 4) === trackId) preset = { dur: dv.getUint32(s + 12), size: dv.getUint32(s + 16), flags: dv.getUint32(s + 20) };
      });
    }
    const out = [];
    const us = (ticks) => Math.round((ticks / timescale) * 1e6);
    const shift = edit.mediaTime || 0;
    let dts = 0;
    iterBoxes(0, u8.length, (type, ms, me) => {
      if (type !== 'moof') return;
      const moofStart = fileAt(ms - 8);
      iterBoxes(ms, me, (t, ts, te) => {
        const tfhd = t === 'traf' && findBox(ts, te, 'tfhd');
        if (!tfhd || dv.getUint32(tfhd[0] + 4) !== trackId) return;
        const tf = dv.getUint32(tfhd[0]) & 0xffffff;
        let o = tfhd[0] + 8;
        const take = (bit, fallback) => { if (!(tf & bit)) return fallback; o += 4; return dv.getUint32(o - 4); };
        let base = moofStart;
        if (tf & 1) { base = Number(dv.getBigUint64(o)); o += 8; }
        take(2, 0);
        const dur0 = take(8, preset.dur);
        const size0 = take(0x10, preset.size);
        const flags0 = take(0x20, preset.flags);
        const tfdt = findBox(ts, te, 'tfdt');
        if (tfdt) dts = u8[tfdt[0]] === 1 ? Number(dv.getBigUint64(tfdt[0] + 4)) : dv.getUint32(tfdt[0] + 4);
        let data = base;
        iterBoxes(ts, te, (rt, rs, re) => {
          if (rt !== 'trun') return;
          const rf = dv.getUint32(rs) & 0xffffff;
          const signed = u8[rs] > 0;
          const count = dv.getUint32(rs + 4);
          let p = rs + 8;
          if (rf & 1) { data = base + dv.getInt32(p); p += 4; }
          let first = null;
          if (rf & 4) { first = dv.getUint32(p); p += 4; }
          for (let i = 0; i < count && p <= re; i++) {
            const next = (bit, fallback) => { if (!(rf & bit)) return fallback; p += 4; return dv.getUint32(p - 4); };
            const dur = next(0x100, dur0);
            const size = next(0x200, size0);
            const flags = next(0x400, i === 0 && first !== null ? first : flags0);
            const offset = rf & 0x800 ? (signed ? dv.getInt32(p) : dv.getUint32(p)) : 0;
            if (rf & 0x800) p += 4;
            // A recording that was cut off ends in the middle of a sample.
            if (size > 0 && data + size <= source.length) {
              out.push({ offset: data, size, ptsUs: us(dts + offset - shift) + edit.delayUs, durUs: us(dur), isKey: (flags & 0x10000) === 0 });
            }
            data += size;
            dts += dur;
          }
        });
      });
    });
    while (out.length > 0 && !out[0].isKey) out.shift();
    return out;
  };

  let videoTrack = null;
  iterBoxes(moov[0], moov[1], (type, s, e) => {
    if (type !== 'trak' || videoTrack) return;
    const mdia = findBox(s, e, 'mdia');
    if (!mdia) return;
    const hdlr = findBox(mdia[0], mdia[1], 'hdlr');
    if (!hdlr || hdlr[1] - hdlr[0] < 12 || readType(hdlr[0] + 8) !== 'vide') return;

    const mdhd = findBox(mdia[0], mdia[1], 'mdhd');
    if (!mdhd || mdhd[1] - mdhd[0] < 20) return;
    const mdhdVer = u8[mdhd[0]];
    const timescale = mdhdVer === 1 ? dv.getUint32(mdhd[0] + 20) : dv.getUint32(mdhd[0] + 12);
    const mdhdDur = mdhdVer === 1 ? Number(dv.getBigUint64(mdhd[0] + 24)) : dv.getUint32(mdhd[0] + 16);
    if (!timescale) return;

    const minf = findBox(mdia[0], mdia[1], 'minf');
    if (!minf) return;
    const stbl = findBox(minf[0], minf[1], 'stbl');
    if (!stbl) return;

    const stsd = findBox(stbl[0], stbl[1], 'stsd');
    if (!stsd || stsd[1] - stsd[0] < 16) return;
    let codec = '';
    let description = null;
    let codedWidth = 0;
    let codedHeight = 0;
    let color = null;
    iterBoxes(stsd[0] + 8, stsd[1], (entryType, es, ee) => {
      if (codec || ee - es < 78) return;
      codedWidth = dv.getUint16(es + 24);
      codedHeight = dv.getUint16(es + 26);
      iterBoxes(es + 78, ee, (ct, cs, ce) => {
        if (ct === 'colr' && ce - cs >= 10 && /^ncl[xc]$/.test(readType(cs))) {
          color = { primaries: dv.getUint16(cs + 4), transfer: dv.getUint16(cs + 6), matrix: dv.getUint16(cs + 8), fullRange: ce - cs >= 11 && (u8[cs + 10] & 128) !== 0 };
          return;
        }
        if (codec) return;
        if (CONFIG_BOXES[entryType] !== ct) return;
        codec = entryType === 'vp08' ? 'vp8' : configCodec(ct, u8.subarray(cs, ce), entryType);
        if (codec && (ct === 'avcC' || ct === 'hvcC')) description = u8.slice(cs, ce);
      });
    });
    if (!codec || !codedWidth || !codedHeight) return;

    let trackId = 0;
    let rotation = 0;
    const tkhd = findBox(s, e, 'tkhd');
    if (tkhd) {
      const v1 = u8[tkhd[0]] === 1;
      const matrix = tkhd[0] + (v1 ? 52 : 40);
      trackId = dv.getUint32(tkhd[0] + (v1 ? 20 : 12));
      if (matrix + 20 <= tkhd[1]) rotation = matrixRotation(dv.getInt32(matrix), dv.getInt32(matrix + 4), dv.getInt32(matrix + 12), dv.getInt32(matrix + 16));
    }
    const describe = (samples, keyframeIndices, durationSec) => ({
      codec, description, color: color || (codec.startsWith('avc1') ? avcColor(description) : null),
      codedWidth, codedHeight, rotation, timescale, durationSec, samples, keyframeIndices, bytes: source.bytes
    });

    const stsz = findBox(stbl[0], stbl[1], 'stsz');
    if (!stsz || stsz[1] - stsz[0] < 12) return;
    const uniformSize = dv.getUint32(stsz[0] + 4);
    const sampleCount = dv.getUint32(stsz[0] + 8);
    if (sampleCount === 0) {
      const samples = readFragments(trackId, timescale, editStart(s, e));
      const keys = [];
      let endUs = 0;
      samples.forEach((x, i) => { if (x.isKey) keys.push(i); endUs = Math.max(endUs, x.ptsUs + x.durUs); });
      if (keys.length > 0) videoTrack = describe(samples, keys, endUs / 1e6);
      return;
    }
    const sizes = new Uint32Array(sampleCount);
    if (uniformSize !== 0) {
      sizes.fill(uniformSize);
    } else {
      if (stsz[0] + 12 + sampleCount * 4 > stsz[1]) return;
      for (let i = 0; i < sampleCount; i++) sizes[i] = dv.getUint32(stsz[0] + 12 + i * 4);
    }

    const stco = findBox(stbl[0], stbl[1], 'stco');
    const co64 = findBox(stbl[0], stbl[1], 'co64');
    const chunkOffsets = [];
    if (stco && stco[1] - stco[0] >= 8) {
      const cnt = dv.getUint32(stco[0] + 4);
      for (let i = 0; i < cnt; i++) chunkOffsets.push(dv.getUint32(stco[0] + 8 + i * 4));
    } else if (co64 && co64[1] - co64[0] >= 8) {
      const cnt = dv.getUint32(co64[0] + 4);
      for (let i = 0; i < cnt; i++) chunkOffsets.push(Number(dv.getBigUint64(co64[0] + 8 + i * 8)));
    } else {
      return;
    }

    const stsc = findBox(stbl[0], stbl[1], 'stsc');
    if (!stsc || stsc[1] - stsc[0] < 8) return;
    const stscCnt = dv.getUint32(stsc[0] + 4);
    const stscEntries = [];
    for (let i = 0; i < stscCnt; i++) {
      stscEntries.push({
        firstChunk: dv.getUint32(stsc[0] + 8 + i * 12),
        spc: dv.getUint32(stsc[0] + 12 + i * 12)
      });
    }
    if (stscEntries.length === 0) return;

    const offsets = new Float64Array(sampleCount);
    let si = 0;
    let scIdx = 0;
    for (let ci = 0; ci < chunkOffsets.length && si < sampleCount; ci++) {
      const chunkNum = ci + 1;
      while (scIdx + 1 < stscEntries.length && stscEntries[scIdx + 1].firstChunk <= chunkNum) scIdx++;
      const spc = stscEntries[scIdx].spc;
      let off = chunkOffsets[ci];
      for (let j = 0; j < spc && si < sampleCount; j++) {
        offsets[si] = off;
        off += sizes[si];
        si++;
      }
    }

    const stts = findBox(stbl[0], stbl[1], 'stts');
    if (!stts || stts[1] - stts[0] < 8) return;
    const sttsCnt = dv.getUint32(stts[0] + 4);
    const dts = new Float64Array(sampleCount);
    const durs = new Uint32Array(sampleCount);
    let curDts = 0;
    let idx = 0;
    for (let i = 0; i < sttsCnt && idx < sampleCount; i++) {
      const cnt = dv.getUint32(stts[0] + 8 + i * 8);
      const delta = dv.getUint32(stts[0] + 12 + i * 8);
      for (let j = 0; j < cnt && idx < sampleCount; j++) {
        dts[idx] = curDts;
        durs[idx] = delta;
        curDts += delta;
        idx++;
      }
    }

    const pts = new Float64Array(dts);
    const ctts = findBox(stbl[0], stbl[1], 'ctts');
    if (ctts && ctts[1] - ctts[0] >= 8) {
      const cVer = u8[ctts[0]];
      const cCnt = dv.getUint32(ctts[0] + 4);
      let k = 0;
      for (let i = 0; i < cCnt && k < sampleCount; i++) {
        const cnt = dv.getUint32(ctts[0] + 8 + i * 8);
        const off = cVer === 1 ? dv.getInt32(ctts[0] + 12 + i * 8) : dv.getUint32(ctts[0] + 12 + i * 8);
        for (let j = 0; j < cnt && k < sampleCount; j++) {
          pts[k] = dts[k] + off;
          k++;
        }
      }
    }

    // Account for edit list (elst) initial media_time / empty delay if present.
    let ptsShift = Infinity;
    for (let i = 0; i < Math.min(32, sampleCount); i++) {
      if (pts[i] < ptsShift) ptsShift = pts[i];
    }
    if (!Number.isFinite(ptsShift)) ptsShift = 0;
    const edit = editStart(s, e);
    const emptyDelayUs = edit.delayUs;
    if (edit.mediaTime !== null) ptsShift = edit.mediaTime;

    const isKey = new Uint8Array(sampleCount);
    const stss = findBox(stbl[0], stbl[1], 'stss');
    if (stss && stss[1] - stss[0] >= 8) {
      const kCnt = dv.getUint32(stss[0] + 4);
      for (let i = 0; i < kCnt; i++) {
        const k = dv.getUint32(stss[0] + 8 + i * 4) - 1;
        if (k >= 0 && k < sampleCount) isKey[k] = 1;
      }
    } else {
      isKey.fill(1);
    }
    if (sampleCount > 0) isKey[0] = 1;

    const samples = new Array(sampleCount);
    const keyframeIndices = [];
    let maxPtsUs = 0;
    for (let i = 0; i < sampleCount; i++) {
      const ptsUs = Math.round(((pts[i] - ptsShift) / timescale) * 1e6) + emptyDelayUs;
      const durUs = Math.round((durs[i] / timescale) * 1e6);
      if (ptsUs + durUs > maxPtsUs) maxPtsUs = ptsUs + durUs;
      const key = isKey[i] === 1;
      if (key) keyframeIndices.push(i);
      samples[i] = { offset: offsets[i], size: sizes[i], ptsUs, durUs, isKey: key };
    }

    videoTrack = describe(samples, keyframeIndices, Math.max(mdhdDur / timescale, maxPtsUs / 1e6));
  });

  return videoTrack;
}

// { codec, samples, bytes(offset, size), ... } of a video file, { unsupported: codec } or null.
function parseVideoTrack(input) {
  const source = typeof input.bytes === 'function' ? input : fromBuffer(input);
  return isMatroska(source) ? parseWebmVideoTrack(source, configCodec) : parseMp4VideoTrack(source);
}

async function readMediaBytes(urlStr) {
  if (!urlStr) return null;
  if (/^file:/i.test(urlStr)) {
    // Through Node only for a local page, never a network share (local-files.cjs); a web page gets
    // nothing, as Chromium would give it.
    const file = readableLocalPath(typeof window === 'undefined' ? null : window, urlStr);
    if (!file) return null;
    try {
      return require('node:fs').readFileSync(file);
    } catch {
      return null;
    }
  }
  try {
    const res = await fetch(urlStr);
    if (!res.ok) return null;
    return new Uint8Array(await res.arrayBuffer());
  } catch {
    return null;
  }
}

// The video track of a file, one for all the clips that are cut from it: { found, track }. It goes with
// the last of them.
const tracks = new Map(); // URL -> WeakRef of the track
async function openVideoTrack(url) {
  const known = tracks.get(url) && tracks.get(url).deref();
  if (known) return { found: true, track: known };
  let source = null;
  if (/^file:/i.test(url)) {
    const file = readableLocalPath(typeof window === 'undefined' ? null : window, url);
    if (file) { try { source = fromFile(file); } catch { /* not there */ } }
  } else {
    const bytes = await readMediaBytes(url);
    source = bytes && fromBuffer(bytes);
  }
  const track = source && parseVideoTrack(source);
  if (track) tracks.set(url, new WeakRef(track));
  return { found: Boolean(source), track };
}

const IN_PLACE_ATTR = 'data-seek2mp4-video-in-place';
const UNDER_ATTR = 'data-seek2mp4-video-under';
const CLIPS_ATTR = 'data-seek2mp4-video-clips';
// Not the one hideVideosFromStart gives the page.
const getComputedStyle = typeof window === 'undefined' ? undefined : window.getComputedStyle.bind(window);

// The <style> that hides a <video> seek2mp4 draws itself, once for the page or shadow tree it is in.
function addClipRules(root) {
  if (root.getElementById('seek2mp4-video-in-place')) return;
  const style = document.createElement('style');
  style.id = 'seek2mp4-video-in-place';
  // A rule, not an inline style: GSAP's autoAlpha writes style.visibility.
  style.textContent = `[${IN_PLACE_ATTR}][${IN_PLACE_ATTR}]{visibility:hidden!important}`
    // The canvas is positioned, so it would cover what shares a grid cell with the clip.
    + `:where([${UNDER_ATTR}]~*){z-index:0}`
    // A box without a position does not cut off what is positioned in it.
    + `:where([${CLIPS_ATTR}]){position:relative}`;
  (root.head || root.documentElement || root).appendChild(style);
}

// Chromium does not draw a page that shows a <video> before the <video> has its first picture: under
// --run-all-compositor-stages-before-draw it waits for that without a limit. A <video> that is hidden
// meanwhile sends no picture, so the page was never drawn again ("the page produced no frame for
// 30 s"). createInPlaceCanvas did that to a <video> that was still loading. So every <video> is hidden
// from the moment it is on the page, and shown again if Chromium has to draw it after all.
const waiting = new Set(); // hidden, and without a driver so far
const drawnHere = new WeakMap(); // seek2mp4 draws these: <video> -> exact, see createInPlaceCanvas
let watchVideos = null;

function setHidden(v, on) {
  v.toggleAttribute(IN_PLACE_ATTR, on);
  // "transition: all" on the page would show the <video> for a while longer.
  for (const a of v.getAnimations()) if (a.transitionProperty === 'visibility') a.cancel();
}

function hideUntilDriven(v) {
  if (drawnHere.has(v) || waiting.has(v) || !v.isConnected) return;
  waiting.add(v);
  addClipRules(v.getRootNode());
  v.setAttribute(IN_PLACE_ATTR, '');
}

function showAgain(v) {
  if (waiting.delete(v)) v.removeAttribute(IN_PLACE_ATTR);
}

// What the page says about the visibility of a <video> hidden here: '' when that is what its parent
// has. Read again when a class changes, and every time for an animated clip.
const saidOf = new WeakMap();
function pageVisibility(v, cs) {
  let key = v.style.visibility;
  for (let el = v; el; el = el.parentElement) key += `|${el.className}`;
  const last = saidOf.get(v);
  if (last && last.key === key && v.getAnimations().length === 0) return last.said;
  setHidden(v, false);
  const own = cs.visibility;
  const said = v.parentElement && own === getComputedStyle(v.parentElement).visibility ? '' : own;
  setHidden(v, true);
  saidOf.set(v, { key, said });
  return said;
}

// The computed style of a <video> hidden here, as the page has it. GSAP's autoAlpha starts from the
// visibility it reads: a clip that was to fade from full to half came up from nothing instead.
function pageStyle(v, cs) {
  const visibility = () => (v.hasAttribute(IN_PLACE_ATTR) && v.isConnected
    && (pageVisibility(v, cs) || (v.parentElement && getComputedStyle(v.parentElement).visibility))) || cs.visibility;
  return new Proxy(cs, {
    get(_, name) {
      if (name === 'visibility') return visibility();
      if (name === 'getPropertyValue') return (p) => (String(p).toLowerCase() === 'visibility' ? visibility() : cs.getPropertyValue(p));
      const value = cs[name];
      return typeof value === 'function' ? value.bind(cs) : value;
    }
  });
}

// Called before any page script. A MutationObserver's callback runs before the page is drawn.
function hideVideosFromStart() {
  const videos = document.getElementsByTagName('video');
  watchVideos = new MutationObserver(() => { for (const v of videos) hideUntilDriven(v); });
  watchVideos.observe(document, { childList: true, subtree: true });
  window.getComputedStyle = function (el, pseudo) {
    const cs = getComputedStyle(el, pseudo);
    return !pseudo && (waiting.has(el) || drawnHere.get(el)) ? pageStyle(el, cs) : cs;
  };
}

// What the picture of an in-place video copies from its <video> on every seek. Object-fit and
// object-position apply to the canvas as they do to the video: both have the picture's own size.
const IN_PLACE_STYLES = [
  'width', 'height', 'box-sizing', 'padding', 'border', 'border-radius', 'background', 'box-shadow', 'object-fit', 'object-position',
  'opacity', 'transform', 'transform-origin', 'translate', 'rotate', 'scale', 'filter', 'backdrop-filter', 'clip-path', 'mask', 'mix-blend-mode',
  'z-index', 'image-rendering'
];

// Whether something in box, apart from the canvas, is positioned by an element around box.
const holdsPositionedFor = (box, cv) => Array.from(box.querySelectorAll('*')).some((el) => {
  if (el === cv || getComputedStyle(el).position !== 'absolute') return false;
  let around = el.parentElement;
  while (around !== box && getComputedStyle(around).position === 'static') around = around.parentElement;
  return around === box;
});

// A canvas right after videoEl (a <video>, or the <img> of a moving picture) that shows its pictures.
// It is part of the page like the <video> is: what the page lays over the clip stays over it, and what
// happens to the elements around it happens to the clip. exact: as the browser would draw the
// <video>; without it, as HyperFrames does (whole pixels, visibility only from the style attribute).
function createInPlaceCanvas(videoEl, track, { exact = false } = {}) {
  const cs = getComputedStyle(videoEl);
  const cv = document.createElement('canvas');
  cv.width = track.codedWidth;
  cv.height = track.codedHeight;
  cv.setAttribute('data-seek2mp4-video-overlay', '1');
  cv.style.cssText = 'position:absolute;pointer-events:none;margin:0;display:none;transition:none;animation:none;min-width:0;min-height:0;max-width:none;max-height:none';
  const written = {};
  const set = (name, value) => {
    if (written[name] === value) return;
    written[name] = value;
    cv.style.setProperty(name, value);
  };

  const attach = () => {
    const root = videoEl.getRootNode();
    addClipRules(root);
    videoEl.after(cv);
    const parent = videoEl.parentElement;
    if (exact) videoEl.toggleAttribute(UNDER_ATTR, Boolean(parent) && cs.position === 'static' && cs.zIndex === 'auto' && /flex|grid/.test(getComputedStyle(parent).display));
    if (!exact || cs.position === 'absolute' || cs.position === 'fixed') return;
    for (let el = parent; el && el !== document.body; el = el.parentElement) {
      const box = getComputedStyle(el);
      if (box.position !== 'static') break;
      // Left-over offsets would begin to count.
      const still = [box.top, box.right, box.bottom, box.left].every((v) => v === 'auto' || v === '0px');
      if (box.overflow !== 'visible' && still && !holdsPositionedFor(el, cv)) el.setAttribute(CLIPS_ATTR, '');
    }
  };

  // offsetLeft and offsetTop are whole numbers, and a box in a flex or percentage layout need not be.
  let shift = { x: 0, y: 0, of: '' };
  const placeInFlow = () => {
    const { offsetLeft: x, offsetTop: y, offsetWidth, offsetHeight } = videoEl;
    const put = () => { set('left', `${x + shift.x}px`); set('top', `${y + shift.y}px`); };
    const of = `${x},${y},${offsetWidth},${offsetHeight}`;
    if (exact && of !== shift.of) {
      const off = () => {
        const v = videoEl.getBoundingClientRect();
        const c = cv.getBoundingClientRect();
        return [v.left - c.left, v.top - c.top];
      };
      shift = { x: 0, y: 0, of };
      put();
      const [dx, dy] = off();
      if (Math.abs(dx) > 0.01 || Math.abs(dy) > 0.01) {
        shift = { x: dx, y: dy, of };
        put();
        // Something around the clip is turned or scaled, so these were not pixels of the layout.
        if (off().some((d) => Math.abs(d) > 0.01)) shift = { x: 0, y: 0, of };
      }
    }
    put();
  };

  // Returns whether there is anything to see.
  const place = () => {
    if (!videoEl.isConnected) { cv.remove(); return false; }
    if (videoEl.nextSibling !== cv) attach();
    const visibility = exact ? pageVisibility(videoEl, cs) : videoEl.style.visibility;
    if (cs.display === 'none' || visibility === 'hidden') { set('display', 'none'); return false; }
    set('display', 'block');
    if (exact) set('visibility', visibility);
    for (const name of IN_PLACE_STYLES) set(name, cs.getPropertyValue(name));
    if (cs.position === 'absolute' || cs.position === 'fixed') {
      set('position', cs.position);
      set('margin', cs.margin);
      set('left', cs.left);
      set('top', cs.top);
    } else {
      set('position', 'absolute');
      set('margin', '0px');
      placeInFlow();
    }
    return true;
  };
  const remove = () => {
    cv.remove();
    drawnHere.delete(videoEl);
    videoEl.removeAttribute(IN_PLACE_ATTR);
    videoEl.removeAttribute(UNDER_ATTR);
  };
  waiting.delete(videoEl);
  drawnHere.set(videoEl, exact);
  if (exact) setHidden(videoEl, true); else videoEl.setAttribute(IN_PLACE_ATTR, '');
  if (videoEl.isConnected) attach();
  return { cv, place, conceal: () => set('display', 'none'), remove };
}

// WebM keeps the transparency of a VP8/VP9 video (a cut-out person, a logo) in a second stream, which
// VideoDecoder does not read. This decodes both and looks like one VideoDecoder: a frame comes out
// once its two halves are there, and join() makes one picture of them. Only the frames that are
// shown need that.
function createAlphaDecoder(track, { output, error }) {
  const halves = new Map(); // timestamp -> the half that came first
  const alphaOf = new WeakMap(); // colour frame -> alpha frame
  const got = (isAlpha) => (vf) => {
    const other = halves.get(vf.timestamp);
    if (!other) { halves.set(vf.timestamp, vf); return; }
    halves.delete(vf.timestamp);
    alphaOf.set(isAlpha ? other : vf, isAlpha ? vf : other);
    output(isAlpha ? other : vf);
  };
  const color = new VideoDecoder({ output: got(false), error });
  const alpha = new VideoDecoder({ output: got(true), error });
  return {
    get state() { return color.state === 'configured' ? alpha.state : color.state; },
    get decodeQueueSize() { return Math.max(color.decodeQueueSize, alpha.decodeQueueSize) + halves.size; },
    configure(cfg) {
      color.configure(cfg);
      // The alpha values are the luma as stored: read as full range they come out unchanged.
      alpha.configure({ ...cfg, colorSpace: { matrix: 'bt709', primaries: 'bt709', transfer: 'bt709', fullRange: true } });
    },
    decode(chunk, sample) {
      color.decode(chunk);
      alpha.decode(new EncodedVideoChunk({
        type: sample.isKey ? 'key' : 'delta', timestamp: sample.ptsUs, duration: sample.durUs,
        data: track.bytes(sample.alphaOffset, sample.alphaSize)
      }));
    },
    flush: () => Promise.all([color.flush(), alpha.flush()]),
    close() {
      for (const vf of halves.values()) vf.close();
      halves.clear();
      for (const d of [color, alpha]) if (d.state !== 'closed') d.close();
    },
    closeFrame(vf) {
      const a = alphaOf.get(vf);
      if (a) a.close();
      vf.close();
    },
    join(vf) {
      const a = alphaOf.get(vf);
      if (!a) return vf;
      const joined = joinAlpha(vf, a);
      a.close();
      vf.close();
      return joined;
    }
  };
}

let alphaCanvas = null;
function joinAlpha(color, alpha) {
  if (!alphaCanvas) {
    const holder = document.createElement('div');
    holder.style.cssText = 'position:absolute;width:0;height:0;overflow:hidden;visibility:hidden';
    // Red becomes the alpha of an otherwise black picture.
    holder.innerHTML = '<svg width="0" height="0"><filter id="seek2mp4-red-to-alpha" x="0" y="0" width="1" height="1" color-interpolation-filters="sRGB">'
      + '<feColorMatrix type="matrix" values="0 0 0 0 0  0 0 0 0 0  0 0 0 0 0  1 0 0 0 0"/></filter></svg>';
    alphaCanvas = document.createElement('canvas');
    holder.appendChild(alphaCanvas);
    document.documentElement.appendChild(holder);
  }
  const w = color.displayWidth;
  const h = color.displayHeight;
  if (alphaCanvas.width !== w || alphaCanvas.height !== h) { alphaCanvas.width = w; alphaCanvas.height = h; }
  const ctx = alphaCanvas.getContext('2d', { alpha: true });
  ctx.globalCompositeOperation = 'copy';
  ctx.drawImage(color, 0, 0, w, h);
  ctx.globalCompositeOperation = 'destination-in';
  ctx.filter = 'url(#seek2mp4-red-to-alpha)';
  ctx.drawImage(alpha, 0, 0, w, h);
  ctx.filter = 'none';
  return new VideoFrame(alphaCanvas, { timestamp: color.timestamp, duration: color.duration || 0, alpha: 'keep' });
}

// exact: see createInPlaceCanvas; the picture is then drawn by settle(), after the page has moved.
// ownTime: only seekTo() moves the video; what the page writes to currentTime is answered, not followed.
async function createWebCodecsVideoDriver(videoEl, track, { exact = false, ownTime = false } = {}) {
  if (typeof VideoDecoder === 'undefined') return null;
  const hwMode = process.env.SEEK2MP4_VIDEO_DECODER === 'software' ? 'prefer-software' : 'prefer-hardware';
  const colorSpace = decoderColorSpace(track);
  const baseCfg = {
    codec: track.codec,
    ...(track.description ? { description: track.description } : {}),
    codedWidth: track.codedWidth,
    codedHeight: track.codedHeight,
    ...(colorSpace ? { colorSpace } : {}),
    ...(track.rotation ? { rotation: track.rotation } : {}),
    hardwareAcceleration: hwMode
  };
  let sup = await VideoDecoder.isConfigSupported(baseCfg).catch(() => ({ supported: false }));
  let cfg = baseCfg;
  if (!sup || !sup.supported) {
    cfg = { ...baseCfg, hardwareAcceleration: 'prefer-software' };
    sup = await VideoDecoder.isConfigSupported(cfg).catch(() => ({ supported: false }));
    if (!sup || !sup.supported) return null;
  }

  const redirectEnabled = videoRedirectMod.isVideoSourceRedirectEnabled();
  const videoRedirect = redirectEnabled && typeof window !== 'undefined'
    ? videoRedirectMod.getWindowState(window)
    : null;

  // The <video> stays in the layout, hidden, and a canvas beside it shows the decoded frames.
  videoEl.pause();
  videoEl.removeAttribute('autoplay');
  const placed = createInPlaceCanvas(videoEl, track, { exact });
  const { cv } = placed;
  const ctx = cv.getContext('2d', { alpha: true });
  try { videoEl.play = () => Promise.resolve(); } catch {}

  let virtualTime = 0;
  let lastAutoSeekT = -1;
  let userDrivesTime = false;
  let currentFrame = null;

  const clampVideoTime = (tSec) => {
    const raw = Math.max(0, Number(tSec) || 0);
    if (track.durationSec <= 0) return 0;
    const maxT = Math.max(0, track.durationSec - 1e-4);
    if (redirectEnabled && videoEl.loop && raw >= track.durationSec) {
      return Math.min(maxT, raw % track.durationSec);
    }
    return Math.min(maxT, raw);
  };

  // Bounded buffer (<= 4 unclosed VideoFrames) so D3D11/NVDEC never exhausts its hardware surface pool.
  const MAX_IN_FLIGHT_DECODES = 8;
  const firstPtsUs = track.samples.reduce((min, s) => Math.min(min, s.ptsUs), Infinity);
  let dec = null;
  let decErr = null;
  let decoded = [];
  let waiters = [];
  let feedIdx = 0;
  let flushing = false;
  let flushed = false;
  let currentFrameEndUs = -1;
  let lastDrawnPtsUs = -Infinity;
  let lastDrawnSegment = -1;

  const notify = () => {
    if (waiters.length === 0) return;
    const list = waiters;
    waiters = [];
    for (const fn of list) fn();
  };

  const closeFrame = (vf) => { try { if (dec && dec.closeFrame) dec.closeFrame(vf); else vf.close(); } catch {} };
  const releaseFrames = () => {
    if (currentFrame) { closeFrame(currentFrame); currentFrame = null; }
    for (const vf of decoded) closeFrame(vf);
    decoded = [];
  };

  const resetDecoderAtSample = (sampleIdx) => {
    releaseFrames();
    currentFrameEndUs = -1;
    lastDrawnPtsUs = -Infinity;
    decErr = null;
    flushing = false;
    flushed = false;
    feedIdx = sampleIdx;
    if (dec) {
      try { dec.close(); } catch {}
    }
    const callbacks = {
      output: (vf) => {
        // Insert in ascending timestamp order (VideoDecoder already outputs in PTS order,
        // this guards against any driver quirk).
        if (decoded.length === 0 || decoded[decoded.length - 1].timestamp <= vf.timestamp) {
          decoded.push(vf);
        } else {
          let i = decoded.length - 1;
          while (i > 0 && decoded[i - 1].timestamp > vf.timestamp) i--;
          decoded.splice(i, 0, vf);
        }
        notify();
      },
      error: (err) => {
        decErr = err instanceof Error ? err : new Error(String(err));
        notify();
      }
    };
    dec = track.alpha ? createAlphaDecoder(track, callbacks) : new VideoDecoder(callbacks);
    dec.configure(cfg);
  };

  const findKeyframeBefore = (targetUs) => {
    const keys = track.keyframeIndices;
    let lo = 0;
    let hi = keys.length - 1;
    let best = keys[0] || 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const sIdx = keys[mid];
      if (track.samples[sIdx].ptsUs <= targetUs + 1500) {
        best = sIdx;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return best;
  };

  const feedMore = () => {
    if (!dec || dec.state !== 'configured' || decErr) return;
    while (feedIdx < track.samples.length && (dec.decodeQueueSize + decoded.length) < MAX_IN_FLIGHT_DECODES) {
      const s = track.samples[feedIdx++];
      dec.decode(new EncodedVideoChunk({
        type: s.isKey ? 'key' : 'delta',
        timestamp: s.ptsUs,
        duration: s.durUs,
        data: track.bytes(s.offset, s.size)
      }), s);
    }
  };

  const drawFrame = (vf) => {
    if (!placed.place() || !vf) return;
    if (!redrawHeldFrames && vf.timestamp === lastDrawnPtsUs && segment === lastDrawnSegment) return;
    const w = vf.displayWidth || track.codedWidth;
    const h = vf.displayHeight || track.codedHeight;
    if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; }
    if (track.alpha) ctx.clearRect(0, 0, w, h); // any other frame covers the one before
    ctx.drawImage(vf, 0, 0, w, h);
    lastDrawnPtsUs = vf.timestamp;
    lastDrawnSegment = segment;
  };

  const finishSeekSync = (dispatchEvents = true) => {
    if (!exact) drawFrame(currentFrame);
    if (dispatchEvents) {
      videoEl.dispatchEvent(new Event('timeupdate'));
      videoEl.dispatchEvent(new Event('seeked'));
    }
  };

  const tryConsumeSync = (targetUs) => {
    while (decoded.length > 0 && decoded[0].timestamp <= targetUs + 1500) {
      if (currentFrame) closeFrame(currentFrame);
      currentFrame = decoded.shift();
      currentFrameEndUs = decoded.length > 0
        ? decoded[0].timestamp
        : (currentFrame.timestamp + (currentFrame.duration || 16667));
      feedMore();
    }
    if (currentFrame && decoded.length > 0) {
      currentFrameEndUs = decoded[0].timestamp;
      if (track.alpha) currentFrame = dec.join(currentFrame);
      return true;
    }
    if (flushed && currentFrame) {
      if (track.alpha) currentFrame = dec.join(currentFrame);
      currentFrameEndUs = Math.round(track.durationSec * 1e6) + 1e6;
      return true;
    }
    return false;
  };

  // Never awaited: a hardware decoder has a fixed number of surfaces, and flush() ends only once
  // seekToAsync has closed enough of the frames it still puts out.
  const flushTail = () => {
    if (flushing) return;
    flushing = true;
    const own = dec;
    own.flush().then(() => { if (dec === own) { flushed = true; notify(); } }, (err) => { if (dec === own) { decErr = err; notify(); } });
  };

  let newest = 0;
  const seekToAsync = async (targetUs) => {
    const own = ++newest;
    while (true) {
      if (decErr) throw decErr;
      feedMore();
      if (tryConsumeSync(targetUs)) break;
      if (feedIdx >= track.samples.length) {
        if (flushed) break;
        flushTail();
      }
      await new Promise((resolve) => waiters.push(resolve));
      if (!dec || own !== newest) return; // off screen since (setShown() closed it), or sent elsewhere
    }
    finishSeekSync();
  };

  // Synchronous when the target VideoFrame is already decoded in the lookahead buffer
  // (the steady-state case during sequential capture); only returns a Promise on cold
  // start, keyframe jumps, or when the hardware decoder hasn't caught up yet.
  const seekToInternal = (tSec, fromUserSet = false) => {
    if (!fromUserSet) {
      lastAutoSeekT = Math.max(0, Number(tSec) || 0);
      if (userDrivesTime) return;
    }
    newest++;
    const clamped = clampVideoTime(tSec);
    virtualTime = clamped;
    // Screen recordings and B-frame streams may start a little after 0: until then, their first
    // frame shows. Waiting for an earlier one would never end.
    const targetUs = Math.max(firstPtsUs, Math.round(clamped * 1e6));

    if (currentFrame && targetUs >= currentFrame.timestamp - 1500 && targetUs < currentFrameEndUs - 1500) {
      finishSeekSync(!fromUserSet);
      return;
    }

    const keyIdx = findKeyframeBefore(targetUs);
    const needReset = !dec
      || dec.state !== 'configured'
      || Boolean(decErr)
      || (currentFrame && targetUs < currentFrame.timestamp - 1500)
      || (keyIdx > feedIdx + 4);

    if (needReset) {
      resetDecoderAtSample(keyIdx);
    }

    if (!decErr) {
      feedMore();
      if (tryConsumeSync(targetUs)) {
        finishSeekSync(!fromUserSet);
        return;
      }
    }
    return seekToAsync(targetUs);
  };

  const seekTo = (tSec) => seekToInternal(tSec, false);
  let pageSeek = null; // of the page, which may not wait for it

  try {
    Object.defineProperty(videoEl, 'currentTime', {
      configurable: true,
      get: () => virtualTime,
      set: (v) => {
        const num = Math.max(0, Number(v) || 0);
        if (ownTime) {
          queueMicrotask(() => {
            videoEl.dispatchEvent(new Event('timeupdate'));
            videoEl.dispatchEvent(new Event('seeked'));
          });
          return;
        }
        if (!redirectEnabled) {
          virtualTime = num;
          return;
        }
        if (lastAutoSeekT >= 0 && Math.abs(num - lastAutoSeekT) > 1e-3) {
          userDrivesTime = true;
        }
        const clamped = clampVideoTime(num);
        if (Math.abs(clamped - virtualTime) > 1e-5 || !currentFrame) {
          const p = seekToInternal(num, true);
          pageSeek = p && typeof p.then === 'function' ? p : null;
          if (pageSeek) {
            pageSeek.catch(() => {}); // settle() reports it
          } else {
            queueMicrotask(() => {
              videoEl.dispatchEvent(new Event('timeupdate'));
              videoEl.dispatchEvent(new Event('seeked'));
            });
          }
        } else {
          queueMicrotask(() => {
            videoEl.dispatchEvent(new Event('timeupdate'));
            videoEl.dispatchEvent(new Event('seeked'));
          });
        }
      }
    });
    Object.defineProperty(videoEl, 'paused', { configurable: true, get: () => true });
    Object.defineProperty(videoEl, 'readyState', { configurable: true, get: () => 4 });
    if (redirectEnabled) {
      Object.defineProperty(videoEl, 'videoWidth', {
        configurable: true,
        get: () => (currentFrame && currentFrame.displayWidth) || track.codedWidth
      });
      Object.defineProperty(videoEl, 'videoHeight', {
        configurable: true,
        get: () => (currentFrame && currentFrame.displayHeight) || track.codedHeight
      });
    }
    if (!Number.isFinite(videoEl.duration)) {
      Object.defineProperty(videoEl, 'duration', { configurable: true, get: () => track.durationSec });
    }
  } catch {}

  if (videoRedirect) {
    videoRedirect.registerVideoSource(videoEl, () => currentFrame);
  }

  const destroy = () => {
    if (videoRedirect) {
      videoRedirect.unregisterVideoSource(videoEl);
    }
    releaseFrames();
    if (dec) { try { dec.close(); } catch {} dec = null; }
    notify();
    placed.remove();
    for (const name of ['play', 'currentTime', 'paused', 'readyState', 'videoWidth', 'videoHeight', 'duration']) {
      try { delete videoEl[name]; } catch {}
    }
  };

  // Off screen, an in-place video keeps no decoder: a film may have dozens of clips.
  const setShown = (shown) => {
    if (shown) return;
    placed.conceal();
    releaseFrames();
    if (dec) { try { dec.close(); } catch {} dec = null; }
    cv.width = cv.height = 0; // its memory: 8 MB and more for each clip
    lastDrawnPtsUs = -Infinity;
    notify();
  };
  // Prime first frame so layout & decoder are validated up front. HyperFrames' clips say when they are on
  // screen: one of those that share a file is enough, and it does not keep its decoder until then.
  if (exact || !track.works) {
    await seekTo(0);
    track.works = true;
    if (!exact) setShown(false);
  }
  const place = () => drawFrame(currentFrame);
  // Shows the frame that is due once the page has done its part, or the promise of it.
  const settle = () => {
    if (!pageSeek) return place();
    const p = pageSeek;
    pageSeek = null;
    return p.then(place);
  };
  const pageTime = () => (userDrivesTime ? virtualTime : undefined);
  return { kind: 'webcodecs', seekTo, settle, destroy, setShown, place, pageTime, durationSec: track.durationSec };
}

function fileUrlToWinPath(urlStr) {
  try {
    const u = new URL(urlStr, window.location.href);
    if (u.protocol !== 'file:') return null;
    let p = decodeURIComponent(u.pathname);
    if (/^\/[A-Za-z]:/.test(p)) p = p.slice(1);
    return p.replace(/\//g, '\\');
  } catch {
    return null;
  }
}

// The engine lays the picture of the native driver over the finished page, in the box the <video> had
// at the start. That is right only for a page that shows one plain <video> and nothing else, ever.
function showsOnlyVideo(videoEl) {
  if (document.scripts.length > 0 || document.getAnimations().length > 0) return false;
  const r = videoEl.getBoundingClientRect();
  if (r.width < 16 || r.height < 16) return false;
  const plain = (cs) => cs.opacity === '1' && cs.mixBlendMode === 'normal'
    && ['transform', 'translate', 'rotate', 'scale', 'filter', 'backdropFilter', 'clipPath', 'maskImage', 'boxShadow'].every((name) => cs[name] === 'none');
  const own = getComputedStyle(videoEl);
  if (own.visibility !== 'visible' || !plain(own) || !/^(?:contain|cover|fill)$/.test(own.objectFit) || own.objectPosition !== '50% 50%') return false;
  if (!/^[\d.]+px$/.test(own.borderRadius) || own.outlineStyle !== 'none') return false;
  if (videoEl.offsetWidth !== videoEl.clientWidth || videoEl.offsetHeight !== videoEl.clientHeight || !/^0px$/.test(own.padding)) return false;
  // The background of the <video> would be missing beside a picture that does not fill its box.
  const fills = own.objectFit !== 'contain' || Math.abs(r.width / r.height * videoEl.videoHeight / videoEl.videoWidth - 1) < 0.001;
  if (!fills && (own.backgroundImage !== 'none' || own.backgroundColor !== 'rgba(0, 0, 0, 0)')) return false;
  for (let el = videoEl.parentElement; el; el = el.parentElement) {
    const cs = getComputedStyle(el);
    if (!plain(cs)) return false;
    for (const pseudo of ['::before', '::after']) if (getComputedStyle(el, pseudo).content !== 'none') return false;
    for (const node of el.childNodes) {
      if (node.nodeType === Node.TEXT_NODE ? node.data.trim() !== '' : node.nodeType === Node.ELEMENT_NODE && !node.contains(videoEl) && getComputedStyle(node).display !== 'none') return false;
    }
    if (el === document.body || el === document.documentElement || cs.overflow === 'visible') continue;
    const box = el.getBoundingClientRect();
    if (cs.borderRadius !== '0px' || r.left < box.left || r.top < box.top || r.right > box.right || r.bottom > box.bottom) return false;
  }
  return true;
}

function isNativeD3D11VideoEligible(videoEl) {
  if (window !== window.top || !window.__seek2mp4NativeVideo) return false;
  if (typeof process !== 'undefined' && process.env && process.env.SEEK2MP4_NATIVE_VIDEO === '0') return false;
  return showsOnlyVideo(videoEl);
}

// Media Foundation, which decodes for the native driver, ignores the rotation of a clip (a phone held
// upright) and stops after the first fragments of a fragmented MP4.
function isPlainMp4(file) {
  const fs = require('node:fs');
  const fd = fs.openSync(file, 'r');
  try {
    const { size: length } = fs.fstatSync(fd);
    const head = Buffer.alloc(16);
    for (let at = 0; at + 8 <= length;) {
      fs.readSync(fd, head, 0, 16, at);
      let size = head.readUInt32BE(0);
      if (size === 1) size = Number(head.readBigUInt64BE(8));
      if (size === 0) size = length - at;
      if (size < 8) return true;
      if (head.toString('latin1', 4, 8) !== 'moov') { at += size; continue; }
      const moov = Buffer.alloc(Math.min(size, length - at));
      fs.readSync(fd, moov, 0, moov.length, at);
      if (moov.includes('mvex')) return false;
      for (let o = moov.indexOf('tkhd'); o >= 0; o = moov.indexOf('tkhd', o + 4)) {
        const matrix = o + 4 + (moov[o + 4] === 1 ? 52 : 40);
        if (matrix + 36 <= moov.length && matrixRotation(...[0, 4, 12, 16].map((i) => moov.readInt32BE(matrix + i))) !== 0) return false;
      }
      return true;
    }
    return true;
  } finally {
    fs.closeSync(fd);
  }
}

async function createNativeD3D11VideoDriver(videoEl, srcUrl) {
  const hidden = waiting.has(videoEl);
  showAgain(videoEl); // to see it as the page has it
  const eligible = isNativeD3D11VideoEligible(videoEl);
  if (hidden) hideUntilDriven(videoEl);
  if (!eligible) return null;
  const winPath = readableLocalPath(window, new URL(srcUrl, window.location.href).href) && fileUrlToWinPath(srcUrl);
  if (!winPath || isNetworkPath(winPath) || !/\.(mp4|m4v|mov)$/i.test(winPath)) return null;
  try { if (!isPlainMp4(winPath)) return null; } catch { return null; }
  const r = videoEl.getBoundingClientRect();
  const cs = getComputedStyle(videoEl);
  const radius = parseFloat(cs.borderTopLeftRadius) || 0;
  const res = await window.__seek2mp4NativeVideo.open({
    path: winPath,
    dstX: r.left, dstY: r.top, dstW: r.width, dstH: r.height,
    radius, fit: cs.objectFit || 'contain',
    alphaOverlay: 0,
    rate: Number(videoEl.playbackRate) || 1,
    loop: Boolean(videoEl.loop)
  }).catch(() => null);
  if (!res || !res.ok || !res.hardware) return null;

  videoEl.pause();
  videoEl.removeAttribute('autoplay');
  videoEl.style.visibility = 'hidden';
  try { videoEl.play = () => Promise.resolve(); } catch {}

  let virtualTime = 0;
  const dur = Number(res.duration) || 0;
  try {
    Object.defineProperty(videoEl, 'currentTime', {
      configurable: true,
      get: () => virtualTime,
      set: (v) => { virtualTime = Number(v) || 0; }
    });
    Object.defineProperty(videoEl, 'paused', { configurable: true, get: () => true });
    Object.defineProperty(videoEl, 'readyState', { configurable: true, get: () => 4 });
    if (!Number.isFinite(videoEl.duration) && dur > 0) {
      Object.defineProperty(videoEl, 'duration', { configurable: true, get: () => dur });
    }
  } catch {}

  // The video opens with the rect measured before the worker injects html{height:H} (the window is
  // H + 1 tall for the marker row). The worker calls this after that CSS lands; without it a
  // height:100% video keeps an H + 1 box and object-fit shifts it down by half a pixel.
  const syncRect = async () => {
    const nr = videoEl.getBoundingClientRect();
    const ncs = getComputedStyle(videoEl);
    await window.__seek2mp4NativeVideo.rect({
      dstX: nr.left, dstY: nr.top, dstW: nr.width, dstH: nr.height,
      radius: parseFloat(ncs.borderTopLeftRadius) || 0, fit: ncs.objectFit || 'contain', alphaOverlay: 0
    });
  };
  window.__seek2mp4SyncNativeVideoRect = syncRect;

  const seekTo = (tSec) => {
    virtualTime = Math.max(0, Number(tSec) || 0);
    videoEl.dispatchEvent(new Event('timeupdate'));
    videoEl.dispatchEvent(new Event('seeked'));
  };
  const destroy = () => {
    try { if (window.__seek2mp4SyncNativeVideoRect === syncRect) window.__seek2mp4SyncNativeVideoRect = null; } catch {}
    try { window.__seek2mp4NativeVideo && window.__seek2mp4NativeVideo.close(); } catch {}
  };
  seekTo(0);
  return { kind: 'native-d3d11-nvdec', seekTo, destroy };
}

async function createNativeVideoDriver(videoEl) {
  showAgain(videoEl);
  videoEl.preload = 'auto';
  videoEl.pause();
  videoEl.removeAttribute('autoplay');
  await new Promise((resolve) => {
    if (videoEl.readyState >= 2 || videoEl.error) return resolve();
    videoEl.addEventListener('loadeddata', resolve, { once: true });
    videoEl.addEventListener('error', resolve, { once: true });
    setTimeout(resolve, 5000);
  });

  const seekTo = async (tSec) => {
    // No file, or one Chromium cannot open: 'seeked' would never come.
    if (videoEl.error || videoEl.readyState === 0) return;
    const dur = Number.isFinite(videoEl.duration) && videoEl.duration > 0 ? videoEl.duration : Infinity;
    // A file rounds the times of its frames: at exactly n / fps the picture can still be the one before.
    const clamped = Math.max(0, Math.min(dur - 1e-4, (Number(tSec) || 0) + 5e-4));
    if (Math.abs(videoEl.currentTime - clamped) > 1e-5) {
      await new Promise((resolve) => {
        const done = () => resolve();
        videoEl.addEventListener('seeked', done, { once: true });
        videoEl.currentTime = clamped;
      });
    } else {
      videoEl.dispatchEvent(new Event('timeupdate'));
      videoEl.dispatchEvent(new Event('seeked'));
    }
  };

  return { kind: 'native-video', seekTo, destroy: () => {} };
}

// Drives a Remotion bundle the way @remotion/renderer does: evaluate the compositions, pick one,
// switch the bundle to composition mode with its resolved props, then per frame call
// remotion_setFrame(frame, composition, attempt) and wait until every delayRender() is released.
// Needs the globals page-hosts.cjs sets before the bundle runs.
function installRemotionAdapter(opts, remotionOpts) {
  if (window.__seek2mp4RemotionInstall) return window.__seek2mp4RemotionInstall;
  window.__seek2mp4RemotionInstall = (async () => {
    if (!window.__seek2mp4RemotionPrimed) {
      throw new Error('This Remotion bundle started without the render environment seek2mp4 sets up before the page runs, '
        + 'so it booted the Studio UI. This happens with http(s) entries in --seek auto: render it with --seek remotion.');
    }
    const ready = window.__seek2mp4RemotionReady;
    window.remotion_setBundleMode({ type: 'evaluation' });
    await ready('evaluating the compositions');
    // React commits the evaluation tree (CompositionManager, then each <Composition>) on its own
    // schedule, which may be after renderReady; poll until the compositions are registered.
    let names = [];
    const evalDeadline = Date.now() + 30000;
    for (;;) {
      try {
        names = window.remotion_getCompositionNames();
      } catch (err) {
        if (!/CompositionManager|registerRoot/.test(String(err && err.message))) throw err;
        if (Date.now() > evalDeadline) throw err;
      }
      if (names.length > 0) break;
      if (Date.now() > evalDeadline) throw new Error('This Remotion bundle registered no compositions within 30 s.');
      await new Promise((r) => setTimeout(r, 2));
    }
    await ready('evaluating the compositions');
    let id = remotionOpts && remotionOpts.composition;
    if (!id) {
      if (names.length !== 1) {
        throw new Error(`This Remotion bundle has ${names.length} compositions (${names.join(', ')}). Choose one with --composition <id>.`);
      }
      id = names[0];
    } else if (!names.includes(id)) {
      throw new Error(`Remotion composition "${id}" not found. Available: ${names.join(', ')}.`);
    }
    const meta = await window.remotion_calculateComposition(id);
    await ready(`running calculateMetadata() for "${id}"`);
    const W = Number(opts.width) || 0;
    const H = Number(opts.height) || 0;
    if (W && H && (meta.width !== W || meta.height !== H)) {
      throw new Error(`Remotion composition "${id}" is ${meta.width}x${meta.height}; render it with --width ${meta.width} --height ${meta.height}`
        + ` (it is ${meta.fps} fps, ${meta.durationInFrames} frames = ${+(meta.durationInFrames / meta.fps).toFixed(3)} s).`);
    }
    const evaluationSetFrame = window.remotion_setFrame;
    window.remotion_setBundleMode({
      type: 'composition',
      compositionName: id,
      serializedResolvedPropsWithSchema: meta.serializedResolvedPropsWithCustomSchema,
      compositionDurationInFrames: meta.durationInFrames,
      compositionFps: meta.fps,
      compositionHeight: meta.height,
      compositionWidth: meta.width,
      compositionDefaultCodec: meta.defaultCodec,
      compositionDefaultOutName: meta.defaultOutName,
      compositionDefaultVideoImageFormat: meta.defaultVideoImageFormat,
      compositionDefaultPixelFormat: meta.defaultPixelFormat,
      compositionDefaultProResProfile: meta.defaultProResProfile,
      compositionDefaultSampleRate: meta.defaultSampleRate
    });
    // Composition mode mounts asynchronously (React): wait until its timeline has replaced the
    // evaluation-mode frame setter, then until its delayRender() handles are released.
    // Older bundles (seen with Remotion 4.0.540) use the same root component in both modes, so React
    // keeps the timeline and its setter; there, the composition inside #remotion-canvas is the sign.
    const mounted = () => {
      const canvas = document.getElementById('remotion-canvas');
      return !!canvas && canvas.hasChildNodes();
    };
    const mountDeadline = Date.now() + 30000;
    while (typeof window.remotion_setFrame !== 'function' || (window.remotion_setFrame === evaluationSetFrame && !mounted())) {
      if (Date.now() > mountDeadline) throw new Error(`Remotion composition "${id}" did not mount within 30 s.`);
      await new Promise((r) => setTimeout(r, 2));
    }
    await ready(`mounting composition "${id}"`);
    if (typeof window.remotion_setMediaEnabled === 'function') window.remotion_setMediaEnabled(true, false);
    const last = meta.durationInFrames - 1;
    window.seek = (t) => {
      const f = Math.min(last, Math.max(0, Math.floor((Number(t) || 0) * meta.fps + 1e-6)));
      document.body.style.background = 'black'; // as @remotion/renderer does before each capture
      window.remotion_setFrame(f, id, 1);
      return window.__seek2mp4RemotionSettled(`rendering frame ${f} of "${id}"`);
    };
    return { installed: true, driver: `remotion(${id})`, destroy: () => {} };
  })();
  return window.__seek2mp4RemotionInstall;
}

// The <video> of a HyperFrames composition: text and other clips may lie over it and GSAP moves it,
// so the decoded picture is drawn in the video's own place, not in an overlay above the page.
// localFiles: the copies src/hyperframes-project.ts made of media on the web, which most servers do
// not let a page read.
async function createHyperframesVideoDriver(videoEl, localFiles = {}, { ownTime = false } = {}) {
  let srcUrl = getVideoSrcUrl(videoEl);
  if (!srcUrl) return { kind: 'none', seekTo: () => {}, destroy: () => {}, failed: 'it has no src' };
  const local = localFiles[srcUrl];
  if (local) {
    srcUrl = require('node:url').pathToFileURL(local).href;
    if (window.location.protocol === 'file:') videoEl.src = srcUrl;
  }
  const { found, track } = await openVideoTrack(srcUrl);
  const driver = (track && track.samples && await createWebCodecsVideoDriver(videoEl, track, { ownTime })) || await createNativeVideoDriver(videoEl);
  if (driver.kind === 'native-video' && (videoEl.error || videoEl.readyState === 0)) {
    driver.failed = found ? `Chromium cannot play ${srcUrl} on this machine (convert it to H.264)` : `${srcUrl} could not be loaded`;
  }
  return driver;
}

const IMAGE_TYPES = { gif: 'image/gif', webp: 'image/webp', apng: 'image/png', png: 'image/png', avif: 'image/avif' };

// The first bytes of an animated GIF, WebP, PNG or AVIF.
function isAnimatedImage(bytes) {
  const text = Array.from(bytes.subarray(0, 4096), (b) => String.fromCharCode(b)).join('');
  if (text.startsWith('GIF8')) return true; // or one frame: createAnimatedImageDriver counts them
  if (text.startsWith('RIFF') && text.startsWith('WEBP', 8)) return text.slice(0, 64).includes('ANIM');
  if (text.startsWith('\x89PNG')) return text.split('IDAT')[0].includes('acTL');
  return text.startsWith('ftypavis', 4);
}

// A picture that moves by itself, put on the clock of the film: { seekTo, plays, ... }, or null for
// a still. The browser would run it in real time, whatever frame is being drawn.
async function createAnimatedImageDriver(img) {
  const url = img.currentSrc || img.src;
  const kind = (/^data:image\/([a-z]+)/i.exec(url) || /\.([a-z]+)(?:[?#]|$)/i.exec(url) || [])[1];
  const type = kind && IMAGE_TYPES[kind.toLowerCase()];
  // A PNG on the web is hardly ever animated and would be loaded twice.
  if (!type || typeof ImageDecoder === 'undefined' || (/\.png(?:[?#]|$)/i.test(url) && !/^file:/i.test(url))) return null;
  const bytes = await readMediaBytes(url);
  if (!bytes || !isAnimatedImage(bytes)) return null;
  const open = () => new ImageDecoder({ data: bytes, type, preferAnimation: true });
  let decoder = open();
  await decoder.tracks.ready;
  await decoder.completed;
  const { frameCount, repetitionCount } = decoder.tracks.selectedTrack;
  if (frameCount < 2) { decoder.close(); return null; }
  const ends = []; // seconds
  let us = 0; // whole microseconds: a sum of seconds would miss the moment the film starts again
  for (let frameIndex = 0; frameIndex < frameCount; frameIndex++) {
    const { image } = await decoder.decode({ frameIndex });
    us += image.duration || 100000;
    ends.push(us / 1e6);
    image.close();
  }
  const placed = createInPlaceCanvas(img, { codedWidth: img.naturalWidth, codedHeight: img.naturalHeight });
  const ctx = placed.cv.getContext('2d', { alpha: true });
  let drawn = '';
  const seekTo = (t) => {
    placed.place();
    let frameIndex = ends.findIndex((end) => t < end - 1e-6);
    if (frameIndex < 0) frameIndex = frameCount - 1;
    const wanted = `${segment}:${frameIndex}`;
    if (wanted === drawn) return undefined;
    if (!decoder) decoder = open();
    return decoder.decode({ frameIndex }).then(({ image }) => {
      const { width, height } = placed.cv;
      ctx.clearRect(0, 0, width, height);
      ctx.drawImage(image, 0, 0, width, height);
      image.close();
      drawn = wanted;
    });
  };
  await seekTo(0);
  return {
    kind: 'image', seekTo, place: placed.place, durationSec: us / 1e6, destroy: () => {},
    plays: repetitionCount === Infinity ? Infinity : Math.max(1, repetitionCount),
    setShown: (shown) => {
      if (shown) return;
      placed.conceal();
      if (decoder) { decoder.close(); decoder = null; }
    }
  };
}

// native: the page may be one that shows only this video.
async function createVideoDriver(v, native) {
  const srcUrl = getVideoSrcUrl(v);
  if (srcUrl) {
    const direct = native && await createNativeD3D11VideoDriver(v, srcUrl);
    if (direct) return direct;
    const { track } = await openVideoTrack(srcUrl);
    const decoded = track && track.samples && await createWebCodecsVideoDriver(v, track, { exact: true });
    if (decoded) return decoded;
  }
  return createNativeVideoDriver(v);
}

function collectManagedVideos(videoRedirect, requireSrcForAll = false) {
  const domVideos = Array.from(document.querySelectorAll('video'));
  const list = requireSrcForAll ? domVideos.filter((v) => Boolean(getVideoSrcUrl(v))) : domVideos;
  if (videoRedirect) {
    const seen = new Set(list);
    for (const v of videoRedirect.getTrackedVideos()) {
      if (!seen.has(v) && getVideoSrcUrl(v)) {
        seen.add(v);
        list.push(v);
      }
    }
  }
  return list;
}

const then = (p, fn) => (p && typeof p.then === 'function' ? p.then(fn) : fn());

// Drives every <video> of a page that is not HyperFrames', also those its code makes or gives another
// file later. drive(step) returns the seek(t) of the page: the frames for t are decoded first, for
// code that draws a <video> on a canvas; step(t) moves the page, and may send a video to a time of its
// own; then each clip shows its frame, where and how the page has put it by then.
async function createVideoManager(initialVideos, videoRedirect, { native = false } = {}) {
  const drivers = new Map();
  const sources = new Map();
  const sourceOf = (v) => v.getAttribute('src') || Array.from(v.querySelectorAll('source'), (s) => s.src).join(' ');
  let seenVersion = videoRedirect ? videoRedirect.trackedVersion : 0;

  const add = async (v) => {
    sources.set(v, sourceOf(v));
    drivers.set(v, await createVideoDriver(v, native && initialVideos.length === 1));
  };
  for (const v of initialVideos) await add(v);

  // Another file: until the next look, the <video> is the browser's again, and so are its events.
  const release = (v) => {
    const driver = drivers.get(v);
    if (!driver || sources.get(v) === sourceOf(v)) return;
    const asked = driver.pageTime && driver.pageTime();
    if (videoRedirect && Number.isFinite(asked)) videoRedirect.askedTimes.set(v, asked);
    driver.destroy();
    drivers.delete(v);
    hideUntilDriven(v);
    seenVersion = -1;
  };
  if (videoRedirect) videoRedirect.onSourceChange = release;

  const addNew = (t) => {
    if (!videoRedirect) return undefined;
    for (const v of drivers.keys()) release(v); // after setAttribute('src', ...)
    if (videoRedirect.trackedVersion === seenVersion) return undefined;
    seenVersion = videoRedirect.trackedVersion;
    const found = collectManagedVideos(videoRedirect, true).filter((v) => !drivers.has(v));
    for (const v of waiting) if (!found.includes(v)) showAgain(v); // it has no file any more
    for (const v of found) hideUntilDriven(v);
    if (found.length === 0) return undefined;
    return (async () => {
      for (const v of found) {
        const asked = videoRedirect.askedTimes.get(v);
        await add(v);
        if (asked !== undefined) v.currentTime = asked;
        else await drivers.get(v).seekTo(t);
      }
    })();
  };
  const each = (method, t) => {
    const pending = [];
    for (const d of drivers.values()) {
      const p = d[method] && d[method](t);
      if (p && typeof p.then === 'function') pending.push(p);
    }
    return pending.length > 0 ? Promise.all(pending).then(() => undefined) : undefined;
  };
  const hasWork = () => drivers.size > 0 || (videoRedirect !== null && videoRedirect.trackedVersion !== seenVersion);
  const settle = (t) => then(addNew(t), () => each('settle'));

  return {
    kinds: () => Array.from(drivers.values(), (d) => d.kind),
    drive: (step) => (t) => {
      if (!hasWork()) {
        const r = step(t);
        if (r && typeof r.then === 'function') return r.then((value) => (hasWork() ? settle(t) : value));
        return hasWork() ? settle(t) : r;
      }
      if (videoRedirect) videoRedirect.askedTimes = new WeakMap();
      return then(then(then(addNew(t), () => each('seekTo', t)), () => step(t)), () => settle(t));
    },
    destroy: () => {
      if (videoRedirect) videoRedirect.onSourceChange = null;
      for (const d of drivers.values()) {
        try { d.destroy(); } catch {}
      }
      drivers.clear();
    }
  };
}

async function installSeekAdapter(opts = {}) {
  const adapter = await findSeekAdapter(opts);
  if (adapter.installed) {
    if (watchVideos) watchVideos.disconnect();
    watchVideos = null;
    for (const v of waiting) showAgain(v); // Remotion, a camera stream, no src: the page shows these itself
  }
  return adapter;
}

async function findSeekAdapter(opts) {
  redrawHeldFrames = Boolean(opts.macGpu);
  const parsed = require('./page-hosts.cjs').parseSeekMode(opts.mode);
  const mode = parsed.mode;
  const fps = Number(opts.fps) || 60;
  const subframes = Math.max(1, Number(opts.subframes) || 1);
  const allowStatic = Boolean(opts.allowStatic || parsed.allowStatic);
  const vt = typeof window !== 'undefined' ? window.__seek2mp4VT : null;
  const redirectEnabled = videoRedirectMod.isVideoSourceRedirectEnabled();
  const videoRedirect = redirectEnabled && typeof window !== 'undefined'
    ? videoRedirectMod.getWindowState(window)
    : null;

  // 0. window.__fx bridge ({ bridge: 1, ready, duration, fps, seek, play, pause, ... }): a player
  // page whose own clock only moves while playing, so virtual time would render a still video.
  // Its seek becomes window.seek, and step 1 adds the usual <video> handling. Not ready yet: report
  // not installed so the worker retries (the worker also waits for ready before this runs).
  // Only an explicit page window.seek(t) with no managed <video> elements opts into hold-frame
  // reuse by returning false. Managed video wrappers and third-party adapters normalize returns to
  // undefined so returning false never freezes a background video or triggers accidental skips.
  const swallowReturn = (r) => (r && typeof r.then === 'function' ? r.then(() => undefined) : undefined);

  let fxBridge = false;
  if ((mode === 'auto' || mode === 'fx-bridge') && typeof window.seek !== 'function') {
    const fx = window.__fx;
    if (fx && fx.bridge === 1) {
      if (fx.ready === true && typeof fx.seek === 'function') {
        window.seek = (t) => swallowReturn(window.__fx.seek(t));
        fxBridge = true;
      } else if (fx.ready !== true) {
        return { installed: false, driver: null, destroy: () => {} };
      }
    }
    if (!fxBridge && mode === 'fx-bridge') {
      return { installed: false, driver: null, destroy: () => {} };
    }
  }
  const explicitDriver = (name) => (fxBridge ? name.replace(/^window\.seek/, 'fx-bridge') : name);

  // 1. Explicit window.seek(t) always wins in 'auto' or 'custom' mode. In a HyperFrames project it
  // runs after the composition's own seek (step 3), which loads the scenes and times the clips.
  const hyperframes = mode === 'auto' || mode === 'hyperframes' ? require('./hyperframes.cjs') : null;
  if (typeof window.seek === 'function' && !(hyperframes && hyperframes.needsHost(window))) {
    if (hyperframes) hyperframes.releasePage(window);
    if (vt) vt.disarm();
    if (videoRedirect) {
      const mgr = await createVideoManager(collectManagedVideos(videoRedirect, true), videoRedirect);
      const kinds = mgr.kinds();
      window.seek = mgr.drive(window.seek);
      return { installed: true, driver: explicitDriver(kinds.length > 0 ? `window.seek+media(${kinds.join(',')})` : 'window.seek'), destroy: mgr.destroy };
    }
    return { installed: true, driver: explicitDriver('window.seek'), destroy: () => {} };
  }
  if (mode === 'custom') {
    return { installed: false, driver: null, destroy: () => {} };
  }

  // 2. Remotion: a real bundle (render protocol), or a page exposing remotion_setFrame(frame).
  if ((mode === 'auto' || mode === 'remotion')
    && typeof window.remotion_setBundleMode === 'function' && typeof window.remotion_getCompositionNames === 'function') {
    if (vt) vt.disarm();
    return installRemotionAdapter(opts, parsed.remotion);
  }
  if (mode === 'auto' || mode === 'remotion') {
    const setFrame = typeof window.remotion_setFrame === 'function'
      ? window.remotion_setFrame
      : (typeof window.__remotion_setFrame === 'function' ? window.__remotion_setFrame : null);
    if (setFrame) {
      if (vt) vt.disarm();
      window.seek = (t) => swallowReturn(setFrame(Math.round((Number(t) || 0) * fps)));
      return { installed: true, driver: 'remotion', destroy: () => {} };
    }
    if (mode === 'remotion') {
      return { installed: false, driver: null, destroy: () => {} };
    }
  }

  // 3. Hyperframes / generic seekTo adapter.
  if (mode === 'auto' || mode === 'hyperframes') {
    if (typeof window.__hfStartupError === 'string') {
      throw new Error(`HyperFrames runtime failed to start: ${window.__hfStartupError}`);
    }
    // A page with a seek of its own: window.__hf.seek (what HyperFrames' engine calls), the player of
    // its runtime, or a generic seekTo. The runtime defines them before the composition is ready, and
    // HyperFrames' engine waits for duration > 0. Not ready yet: the worker tries again.
    const runtime = hyperframes.runtimeOf(window);
    if (runtime && !runtime.ready) return { installed: false, driver: null, destroy: () => {} };
    const pageSeek = (runtime && runtime.seek)
      || (window.__hyperframes && typeof window.__hyperframes.seek === 'function' && ((t) => window.__hyperframes.seek(t)))
      || (typeof window.seekTo === 'function' && ((t) => window.seekTo(t)))
      || null;
    if (pageSeek) {
      hyperframes.releasePage(window);
      if (vt) vt.disarm();
      const page = await hyperframes.installPageSeek(window, {
        seek: (t) => swallowReturn(pageSeek(t)), fps, allowStatic,
        createVideoDriver: (v, media) => createHyperframesVideoDriver(v, media, { ownTime: Boolean(runtime) }),
        createImageDriver: createAnimatedImageDriver
      });
      window.seek = (t) => swallowReturn(page.seek(t));
      return { installed: true, driver: 'hyperframes', warnings: page.warnings, destroy: () => {} };
    }
    // No runtime on the page: hyperframes.cjs drives the composition itself.
    const composition = await hyperframes.installComposition(window, {
      forced: mode === 'hyperframes',
      beforeScripts: () => { if (vt) vt.disarm(); },
      createVideoDriver: createHyperframesVideoDriver,
      createImageDriver: createAnimatedImageDriver,
      allowStatic, fps
    });
    if (composition) {
      const pageSeek = typeof window.seek === 'function' ? window.seek : null;
      window.seek = !pageSeek ? composition.seek : (t) => {
        const pending = composition.seek(t);
        return pending ? pending.then(() => pageSeek(t)).then(() => undefined) : swallowReturn(pageSeek(t));
      };
      return {
        installed: true, warnings: composition.warnings,
        driver: pageSeek ? 'window.seek+hyperframes' : (composition.empty ? 'hyperframes (empty)' : 'hyperframes'), destroy: () => {}
      };
    }
    if (mode === 'hyperframes') {
      return { installed: false, driver: null, destroy: () => {} };
    }
    hyperframes.releasePage(window);
  }

  const SVG_NS = 'http://www.w3.org/2000/svg';
  const smilCols = typeof document.getElementsByTagNameNS === 'function'
    ? [
        document.getElementsByTagNameNS(SVG_NS, 'animate'),
        document.getElementsByTagNameNS(SVG_NS, 'animateTransform'),
        document.getElementsByTagNameNS(SVG_NS, 'animateMotion'),
        document.getElementsByTagNameNS(SVG_NS, 'set'),
        document.getElementsByTagNameNS(SVG_NS, 'animateColor')
      ]
    : [];
  const hasSmilElements = () => smilCols.length === 5
    && (smilCols[0].length | smilCols[1].length | smilCols[2].length | smilCols[3].length | smilCols[4].length) > 0;

  const isDocTimelineAnim = (a) => Boolean(a && a.timeline === document.timeline);
  const videos = redirectEnabled
    ? collectManagedVideos(videoRedirect, false)
    : Array.from(document.querySelectorAll('video'));
  const anims = typeof document.getAnimations === 'function'
    ? document.getAnimations().filter(isDocTimelineAnim)
    : [];
  const hasSmil = hasSmilElements();

  // 4. Virtual-Time Stateful Driver (explicit --seek virtual-time, or auto when rAF/timers seen).
  if (vt && (mode === 'virtual-time' || mode === 'auto')) {
    const m = vt.getMetrics();
    if (mode === 'auto' && m.errors.length > 0 && m.rafCalls === 0 && m.timerCalls === 0 && videos.length === 0 && anims.length === 0 && !hasSmil) {
      throw new Error('Page JS error before animation started: ' + m.errors.join('; '));
    }
    if (mode === 'virtual-time' || m.rafCalls > 0 || m.timerCalls > 0) {
      vt.markBootstrapDone();
      const mgr = await createVideoManager(videos, videoRedirect);
      const kinds = mgr.kinds();
      window.seek = mgr.drive((t) => vt.seekTo(t, fps, subframes));
      return { installed: true, driver: kinds.length > 0 ? `virtual-time+media(${kinds.join(',')})` : 'virtual-time', destroy: mgr.destroy };
    }
  }

  // 5. HTML5 <video> + Web Animations (WAAPI) + SVG SMIL auto-driver (no rAF and no timers).
  if (mode === 'auto' && videos.length === 0 && anims.length === 0 && !hasSmil) {
    if (allowStatic) {
      if (vt) vt.disarm();
      window.seek = () => {};
      return { installed: true, driver: 'static', destroy: () => {} };
    }
    return { installed: false, driver: null, destroy: () => {} };
  }

  // Snapshot WAAPI state before vt.disarm() so explicit startTime, currentTime,
  // reverse(), and updatePlaybackRate() captured during page load are preserved.
  const animMeta = new WeakMap();
  const snapshotAnimMeta = (a) => {
    const vtState = (vt && typeof vt.getWaapiState === 'function') ? vt.getWaapiState(a) : null;
    const rate = (vtState && typeof vtState.effectivePlaybackRate === 'number' && Number.isFinite(vtState.effectivePlaybackRate))
      ? vtState.effectivePlaybackRate
      : (typeof a.playbackRate === 'number' && Number.isFinite(a.playbackRate) ? a.playbackRate : 1);
    const explicitStart = (vtState && typeof vtState.explicitStartTime === 'number' && Number.isFinite(vtState.explicitStartTime))
      ? vtState.explicitStartTime
      : null;
    let baseTime = 0;
    if (vtState && typeof vtState.explicitCurrentTime === 'number' && Number.isFinite(vtState.explicitCurrentTime)) {
      baseTime = vtState.explicitCurrentTime;
    } else if (explicitStart === null && rate < 0 && typeof a.currentTime === 'number' && Number.isFinite(a.currentTime) && a.currentTime > 0) {
      baseTime = a.currentTime;
    }
    const rec = { rate, explicitStart, baseTime };
    animMeta.set(a, rec);
    return rec;
  };
  for (const a of anims) {
    try {
      snapshotAnimMeta(a);
      if (a.playState !== 'paused') a.pause();
    } catch {}
  }

  if (vt) vt.disarm();

  const mgr = await createVideoManager(videos, videoRedirect, { native: true });

  const pausedSmilRoots = new WeakSet();
  const syncSmil = (tSec) => {
    if (!hasSmilElements()) return;
    const sec = Math.max(0, Number(tSec) || 0);
    const roots = new Set();
    for (let i = 0; i < smilCols.length; i++) {
      const col = smilCols[i];
      for (let j = 0; j < col.length; j++) {
        let cur = col[j] && col[j].ownerSVGElement;
        while (cur) {
          roots.add(cur);
          cur = cur.ownerSVGElement;
        }
      }
    }
    for (const svg of roots) {
      try {
        if (typeof svg.pauseAnimations === 'function'
          && (!pausedSmilRoots.has(svg) || (typeof svg.animationsPaused === 'function' && !svg.animationsPaused()))) {
          svg.pauseAnimations();
          pausedSmilRoots.add(svg);
        }
        if (typeof svg.setCurrentTime === 'function') {
          svg.setCurrentTime(sec);
        }
      } catch {}
    }
  };
  if (hasSmil) syncSmil(0);

  const syncAnimations = (tSec) => {
    if (typeof document.getAnimations === 'function') {
      const ms = (Number(tSec) || 0) * 1000;
      for (const a of document.getAnimations()) {
        if (!isDocTimelineAnim(a)) continue;
        try {
          let meta = animMeta.get(a);
          if (!meta) meta = snapshotAnimMeta(a);
          if (a.playState !== 'paused') a.pause();
          const ct = meta.explicitStart !== null
            ? (ms - meta.explicitStart) * meta.rate
            : meta.baseTime + ms * meta.rate;
          a.currentTime = ct;
        } catch {}
      }
    }
    syncSmil(tSec);
  };

  window.seek = mgr.drive(syncAnimations);

  const kinds = mgr.kinds();
  const driverName = kinds.length > 0
    ? `media(${kinds.join(',')})`
    : (anims.length > 0 && hasSmil ? 'waapi+smil' : (hasSmil ? 'smil' : 'waapi'));
  return {
    installed: true,
    driver: driverName,
    destroy: mgr.destroy
  };
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { parseMp4VideoTrack, parseVideoTrack, decoderColorSpace, installSeekAdapter, hideVideosFromStart, segmentStarted };
}
