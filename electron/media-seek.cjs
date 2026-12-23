'use strict';

// Zero-dependency ISO-BMFF (MP4/MOV) video track demuxer + WebCodecs sequential GPU decoder
// and pluggable seek adapter (window.seek, Remotion, Hyperframes, HTML5 <video>, Web Animations).

const videoRedirectMod = require('./video-source-redirect.cjs');

// macOS GPU capture only (worker.cjs passes macGpu): Chromium can drop the pixels of the overlay
// canvas in a segment's compositor reset, and they stay missing until the next draw. So draw on
// every seek there, even when the video frame has not changed.
let redrawHeldFrames = false;

function getVideoSrcUrl(v) {
  if (!v) return '';
  return v.currentSrc || v.src || (v.querySelector && v.querySelector('source') && v.querySelector('source').src) || '';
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

function parseMp4VideoTrack(buf) {
  const u8 = buf instanceof Uint8Array
    ? new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
    : new Uint8Array(buf);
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
        const hex = (b) => b.toString(16).padStart(2, '0');
        if (ct === 'avcC' && (entryType === 'avc1' || entryType === 'avc3') && ce - cs >= 4) {
          description = u8.slice(cs, ce);
          codec = 'avc1.' + hex(u8[cs + 1]) + hex(u8[cs + 2]) + hex(u8[cs + 3]);
        } else if (ct === 'hvcC' && (entryType === 'hvc1' || entryType === 'hev1') && ce - cs >= 13) {
          description = u8.slice(cs, ce);
          const profileSpace = ['', 'A', 'B', 'C'][(u8[cs + 1] >> 6) & 3];
          const tier = (u8[cs + 1] & 0x20) ? 'H' : 'L';
          const profileIdc = u8[cs + 1] & 0x1f;
          const levelIdc = u8[cs + 12];
          codec = `${entryType}.${profileSpace}${profileIdc}.6.${tier}${levelIdc}.B0`;
        } else if (ct === 'vpcC' && (entryType === 'vp09' || entryType === 'vp08') && ce - cs >= 8) {
          const prof = u8[cs + 4];
          const lvl = u8[cs + 5];
          const bitDepth = (u8[cs + 6] >> 4) & 0xf;
          codec = `vp09.${String(prof).padStart(2, '0')}.${String(lvl).padStart(2, '0')}.${String(bitDepth || 8).padStart(2, '0')}`;
        } else if (ct === 'av1C' && entryType === 'av01' && ce - cs >= 4) {
          const prof = (u8[cs + 1] >> 5) & 7;
          const lvl = u8[cs + 1] & 31;
          const tier = (u8[cs + 2] >> 7) ? 'H' : 'M';
          const bitDepth = (u8[cs + 2] & 0x40) ? ((u8[cs + 2] & 0x20) ? 12 : 10) : 8;
          codec = `av01.${prof}.${String(lvl).padStart(2, '0')}${tier}.${String(bitDepth).padStart(2, '0')}`;
        }
      });
    });
    if (!codec || !codedWidth || !codedHeight) return;

    const stsz = findBox(stbl[0], stbl[1], 'stsz');
    if (!stsz || stsz[1] - stsz[0] < 12) return;
    const uniformSize = dv.getUint32(stsz[0] + 4);
    const sampleCount = dv.getUint32(stsz[0] + 8);
    if (sampleCount === 0) return;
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
    let emptyDelayUs = 0;
    const edts = findBox(s, e, 'edts');
    if (edts) {
      const elst = findBox(edts[0], edts[1], 'elst');
      if (elst && elst[1] - elst[0] >= 8) {
        const eVer = u8[elst[0]];
        const eCnt = dv.getUint32(elst[0] + 4);
        let eo = elst[0] + 8;
        for (let i = 0; i < eCnt; i++) {
          const segDur = eVer === 1 ? Number(dv.getBigUint64(eo)) : dv.getUint32(eo);
          const mediaTime = eVer === 1 ? Number(dv.getBigInt64(eo + 8)) : dv.getInt32(eo + 4);
          eo += eVer === 1 ? 20 : 12;
          if (mediaTime === -1) {
            emptyDelayUs += Math.round((segDur / Math.max(1, mvhdTimescale)) * 1e6);
          } else {
            ptsShift = mediaTime;
            break;
          }
        }
      }
    }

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

    videoTrack = {
      codec,
      description,
      color: color || (codec.startsWith('avc1') ? avcColor(description) : null),
      codedWidth,
      codedHeight,
      timescale,
      durationSec: Math.max(mdhdDur / timescale, maxPtsUs / 1e6),
      samples,
      keyframeIndices,
      u8
    };
  });

  return videoTrack;
}

// Compute source/destination rects implementing CSS object-fit (contain, cover, fill, none, scale-down).
function computeObjectFitRect(fit, srcW, srcH, dstW, dstH) {
  if (fit === 'fill' || !srcW || !srcH || !dstW || !dstH) {
    return { sx: 0, sy: 0, sw: srcW, sh: srcH, dx: 0, dy: 0, dw: dstW, dh: dstH };
  }
  const srcRatio = srcW / srcH;
  const dstRatio = dstW / dstH;
  if (fit === 'cover') {
    if (srcRatio > dstRatio) {
      const sw = srcH * dstRatio;
      return { sx: (srcW - sw) * 0.5, sy: 0, sw, sh: srcH, dx: 0, dy: 0, dw: dstW, dh: dstH };
    }
    const sh = srcW / dstRatio;
    return { sx: 0, sy: (srcH - sh) * 0.5, sw: srcW, sh, dx: 0, dy: 0, dw: dstW, dh: dstH };
  }
  if (fit === 'none') {
    return { sx: 0, sy: 0, sw: srcW, sh: srcH, dx: (dstW - srcW) * 0.5, dy: (dstH - srcH) * 0.5, dw: srcW, dh: srcH };
  }
  // contain / scale-down
  let dw = dstW;
  let dh = dstH;
  if (srcRatio > dstRatio) dh = dstW / srcRatio;
  else dw = dstH * srcRatio;
  if (fit === 'scale-down' && dw > srcW && dh > srcH) {
    dw = srcW;
    dh = srcH;
  }
  return { sx: 0, sy: 0, sw: srcW, sh: srcH, dx: (dstW - dw) * 0.5, dy: (dstH - dh) * 0.5, dw, dh };
}

async function readMediaBytes(urlStr) {
  if (!urlStr) return null;
  if (/^file:\/\//i.test(urlStr)) {
    try {
      const fs = require('node:fs');
      const { fileURLToPath } = require('node:url');
      return fs.readFileSync(fileURLToPath(urlStr));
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

const IN_PLACE_ATTR = 'data-seek2mp4-video-in-place';
// What the picture of an in-place video copies from its <video> on every seek. Object-fit and
// object-position apply to the canvas as they do to the video: both have the picture's own size.
const IN_PLACE_STYLES = [
  'width', 'height', 'box-sizing', 'padding', 'border', 'border-radius', 'background', 'box-shadow', 'object-fit', 'object-position',
  'opacity', 'transform', 'transform-origin', 'translate', 'rotate', 'scale', 'filter', 'backdrop-filter', 'clip-path', 'mask', 'mix-blend-mode',
  'z-index', 'image-rendering'
];

function createInPlaceCanvas(videoEl, track) {
  if (!document.getElementById('seek2mp4-video-in-place')) {
    const style = document.createElement('style');
    style.id = 'seek2mp4-video-in-place';
    // A rule, not an inline style: GSAP's autoAlpha writes style.visibility.
    style.textContent = `video[${IN_PLACE_ATTR}]{visibility:hidden!important}`;
    document.head.appendChild(style);
  }
  videoEl.setAttribute(IN_PLACE_ATTR, '');
  const cv = document.createElement('canvas');
  cv.width = track.codedWidth;
  cv.height = track.codedHeight;
  cv.style.cssText = 'position:absolute;pointer-events:none;margin:0;display:none';
  videoEl.after(cv);
  const place = () => {
    const cs = getComputedStyle(videoEl);
    if (!videoEl.isConnected || cs.display === 'none' || videoEl.style.visibility === 'hidden') {
      cv.style.display = 'none';
      return;
    }
    cv.style.display = 'block';
    for (const name of IN_PLACE_STYLES) cv.style.setProperty(name, cs.getPropertyValue(name));
    if (cs.position === 'absolute' || cs.position === 'fixed') {
      cv.style.position = cs.position;
      cv.style.margin = cs.margin;
      cv.style.left = cs.left;
      cv.style.top = cs.top;
    } else {
      cv.style.left = `${videoEl.offsetLeft}px`;
      cv.style.top = `${videoEl.offsetTop}px`;
    }
  };
  return { cv, place };
}

async function createWebCodecsVideoDriver(videoEl, track, { inPlace = false } = {}) {
  if (typeof VideoDecoder === 'undefined') return null;
  const hwMode = process.env.SEEK2MP4_VIDEO_DECODER === 'software' ? 'prefer-software' : 'prefer-hardware';
  const colorSpace = decoderColorSpace(track);
  const baseCfg = {
    codec: track.codec,
    ...(track.description ? { description: track.description } : {}),
    codedWidth: track.codedWidth,
    codedHeight: track.codedHeight,
    ...(colorSpace ? { colorSpace } : {}),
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

  // Keep <video> in layout so flex/grid/CSS selectors and JS listeners keep working,
  // while painting decoded GPU VideoFrames into an exact-geometry overlay <canvas>
  // (skipped for display:none / detached videos when source redirect is active).
  videoEl.pause();
  videoEl.removeAttribute('autoplay');
  const placed = inPlace ? createInPlaceCanvas(videoEl, track) : null;
  if (!placed) videoEl.style.visibility = 'hidden';
  try { videoEl.play = () => Promise.resolve(); } catch {}

  let cv = placed ? placed.cv : null;
  let ctx = placed ? cv.getContext('2d', { alpha: true }) : null;
  const ensureOverlayCanvas = () => {
    if (cv) return cv;
    cv = document.createElement('canvas');
    cv.setAttribute('data-seek2mp4-video-overlay', '1');
    cv.style.cssText = 'position:fixed;pointer-events:none;margin:0;padding:0;border:0;display:block;';
    document.documentElement.appendChild(cv);
    ctx = cv.getContext('2d', { alpha: true });
    return cv;
  };
  if (!redirectEnabled) {
    ensureOverlayCanvas();
  }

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

  let boxDirty = true;
  let cachedBox = null;
  const HIDDEN_BOX = { hidden: true };
  let resizeObs = null;
  let mutObs = null;
  const markBoxDirty = () => { boxDirty = true; };
  try {
    const NativeRO = (typeof window !== 'undefined' && window.__seek2mp4VT && window.__seek2mp4VT.natives && window.__seek2mp4VT.natives.ResizeObserver)
      || (typeof ResizeObserver !== 'undefined' ? ResizeObserver : null);
    if (NativeRO) {
      resizeObs = new NativeRO(markBoxDirty);
      resizeObs.observe(videoEl);
    }
    if (typeof MutationObserver !== 'undefined') {
      mutObs = new MutationObserver(markBoxDirty);
      mutObs.observe(videoEl, { attributes: true, attributeFilter: ['style', 'class'] });
    }
    window.addEventListener('resize', markBoxDirty);
  } catch {}

  const syncOverlayBox = () => {
    const animated = typeof videoEl.getAnimations === 'function' && videoEl.getAnimations().length > 0;
    if (!boxDirty && !animated && cachedBox) {
      if (cachedBox.hidden) return null;
      return cachedBox;
    }
    boxDirty = false;
    if (redirectEnabled && !videoEl.isConnected) {
      if (cv) cv.style.display = 'none';
      cachedBox = HIDDEN_BOX;
      return null;
    }
    const r = videoEl.getBoundingClientRect();
    const cs = getComputedStyle(videoEl);
    if (redirectEnabled) {
      if (cs.display === 'none' || r.width <= 0 || r.height <= 0) {
        if (cv) cv.style.display = 'none';
        cachedBox = HIDDEN_BOX;
        return null;
      }
      ensureOverlayCanvas();
      cv.style.display = 'block';
    }
    const w = Math.max(1, Math.round(r.width));
    const h = Math.max(1, Math.round(r.height));
    if (cv.width !== w || cv.height !== h) {
      cv.width = w;
      cv.height = h;
    }
    cv.style.left = r.left + 'px';
    cv.style.top = r.top + 'px';
    cv.style.width = r.width + 'px';
    cv.style.height = r.height + 'px';
    cv.style.borderRadius = cs.borderRadius;
    cv.style.opacity = cs.opacity;
    cv.style.filter = cs.filter;
    cv.style.clipPath = cs.clipPath;
    cv.style.backgroundColor = cs.backgroundColor;
    cv.style.zIndex = cs.zIndex === 'auto' ? '1' : cs.zIndex;
    cachedBox = { w, h, fit: cs.objectFit || 'contain' };
    return cachedBox;
  };

  // Bounded buffer (<= 4 unclosed VideoFrames) so D3D11/NVDEC never exhausts its hardware surface pool.
  const MAX_IN_FLIGHT_DECODES = 8;
  const firstPtsUs = track.samples.reduce((min, s) => Math.min(min, s.ptsUs), Infinity);
  let dec = null;
  let decErr = null;
  let decoded = [];
  let waiters = [];
  let feedIdx = 0;
  let flushed = false;
  let currentFrameEndUs = -1;
  let lastDrawnPtsUs = -Infinity;
  let lastBoxW = 0;
  let lastBoxH = 0;

  const notify = () => {
    if (waiters.length === 0) return;
    const list = waiters;
    waiters = [];
    for (const fn of list) fn();
  };

  const releaseFrames = () => {
    if (currentFrame) { try { currentFrame.close(); } catch {} currentFrame = null; }
    for (const vf of decoded) { try { vf.close(); } catch {} }
    decoded = [];
  };

  const resetDecoderAtSample = (sampleIdx) => {
    releaseFrames();
    currentFrameEndUs = -1;
    lastDrawnPtsUs = -Infinity;
    decErr = null;
    flushed = false;
    feedIdx = sampleIdx;
    if (dec) {
      try { dec.close(); } catch {}
    }
    dec = new VideoDecoder({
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
    });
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
        data: track.u8.subarray(s.offset, s.offset + s.size)
      }));
    }
  };

  const drawInPlace = (vf) => {
    placed.place();
    if (!vf || vf.timestamp === lastDrawnPtsUs) return;
    const w = vf.displayWidth || track.codedWidth;
    const h = vf.displayHeight || track.codedHeight;
    if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; }
    ctx.clearRect(0, 0, w, h);
    ctx.drawImage(vf, 0, 0, w, h);
    lastDrawnPtsUs = vf.timestamp;
  };

  const drawFrame = (vf) => {
    if (placed) { drawInPlace(vf); return; }
    const box = syncOverlayBox();
    if (!box || !vf || !ctx) return;
    const { w, h, fit } = box;
    if (!redrawHeldFrames && vf.timestamp === lastDrawnPtsUs && w === lastBoxW && h === lastBoxH) return;
    const rect = computeObjectFitRect(fit, vf.displayWidth || track.codedWidth, vf.displayHeight || track.codedHeight, w, h);
    const fullCover = rect.dx <= 0 && rect.dy <= 0 && (rect.dx + rect.dw) >= w && (rect.dy + rect.dh) >= h;
    if (!fullCover) ctx.clearRect(0, 0, w, h);
    ctx.drawImage(vf, rect.sx, rect.sy, rect.sw, rect.sh, rect.dx, rect.dy, rect.dw, rect.dh);
    lastDrawnPtsUs = vf.timestamp;
    lastBoxW = w;
    lastBoxH = h;
  };

  const finishSeekSync = (dispatchEvents = true) => {
    drawFrame(currentFrame);
    if (dispatchEvents) {
      videoEl.dispatchEvent(new Event('timeupdate'));
      videoEl.dispatchEvent(new Event('seeked'));
    }
  };

  const tryConsumeSync = (targetUs) => {
    while (decoded.length > 0 && decoded[0].timestamp <= targetUs + 1500) {
      if (currentFrame) currentFrame.close();
      currentFrame = decoded.shift();
      currentFrameEndUs = decoded.length > 0
        ? decoded[0].timestamp
        : (currentFrame.timestamp + (currentFrame.duration || 16667));
      feedMore();
    }
    if (currentFrame && decoded.length > 0) {
      currentFrameEndUs = decoded[0].timestamp;
      return true;
    }
    if (flushed && currentFrame) {
      currentFrameEndUs = Math.round(track.durationSec * 1e6) + 1e6;
      return true;
    }
    return false;
  };

  const seekToAsync = async (targetUs) => {
    while (true) {
      if (decErr) throw decErr;
      feedMore();
      if (tryConsumeSync(targetUs)) break;
      if (feedIdx >= track.samples.length) {
        if (!flushed) {
          flushed = true;
          await dec.flush();
          continue;
        }
        break;
      }
      await new Promise((resolve) => waiters.push(resolve));
    }
    finishSeekSync();
  };

  // Synchronous when the target VideoFrame is already decoded in the lookahead buffer
  // (the steady-state case during sequential capture); only returns a Promise on cold
  // start, keyframe jumps, or when the hardware decoder hasn't caught up yet.
  const syncRect = async () => {
    const nr = videoEl.getBoundingClientRect();
    const ncs = getComputedStyle(videoEl);
    const nrad = parseFloat(ncs.borderTopLeftRadius) || 0;
    if (window.__seek2mp4NativeVideo) {
      await window.__seek2mp4NativeVideo.rect({
        dstX: nr.left, dstY: nr.top, dstW: nr.width, dstH: nr.height,
        radius: nrad, fit: ncs.objectFit || 'contain', alphaOverlay: 0
      });
    }
  };
  if (!placed) window.__seek2mp4SyncNativeVideoRect = syncRect;

  const seekToInternal = (tSec, fromUserSet = false) => {
    if (!fromUserSet) {
      lastAutoSeekT = Math.max(0, Number(tSec) || 0);
      if (userDrivesTime) return;
    }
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

  try {
    Object.defineProperty(videoEl, 'currentTime', {
      configurable: true,
      get: () => virtualTime,
      set: (v) => {
        const num = Math.max(0, Number(v) || 0);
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
          if (p && typeof p.then === 'function') {
            p.catch(() => {});
          } else {
            queueMicrotask(() => {
              videoEl.dispatchEvent(new Event('timeupdate'));
              videoEl.dispatchEvent(new Event('seeked'));
            });
          }
        } else {
          // The page drives this video and asked for the same time again: nothing else draws it.
          if (redrawHeldFrames && userDrivesTime) drawFrame(currentFrame);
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
    try { if (resizeObs) resizeObs.disconnect(); } catch {}
    try { if (mutObs) mutObs.disconnect(); } catch {}
    try { window.removeEventListener('resize', markBoxDirty); } catch {}
    try { if (cv) cv.remove(); } catch {}
    if (redirectEnabled) {
      try { delete videoEl.currentTime; } catch {}
      try { delete videoEl.paused; } catch {}
      try { delete videoEl.readyState; } catch {}
      try { delete videoEl.videoWidth; } catch {}
      try { delete videoEl.videoHeight; } catch {}
    }
  };

  // Prime first frame so layout & decoder are validated up front.
  await seekTo(0);
  // Off screen, an in-place video keeps no decoder: a film may have dozens of clips.
  const setShown = (shown) => {
    if (shown) return;
    if (placed) cv.style.display = 'none';
    releaseFrames();
    if (dec) { try { dec.close(); } catch {} dec = null; }
  };
  return { kind: 'webcodecs', seekTo, destroy, setShown, durationSec: track.durationSec };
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

function isNativeD3D11VideoEligible(videoEl, totalVideos) {
  if (totalVideos !== 1) return false;
  if (window !== window.top || !window.__seek2mp4NativeVideo) return false;
  if (typeof process !== 'undefined' && process.env && process.env.SEEK2MP4_NATIVE_VIDEO === '0') return false;
  if (videoRedirectMod.isVideoSourceRedirectEnabled()) {
    const vr = videoRedirectMod.getWindowState(window);
    if (vr && vr.hasCanvasOrPixelRead()) return false;
  }
  const r = videoEl.getBoundingClientRect();
  if (r.width < 16 || r.height < 16) return false;
  const cs = getComputedStyle(videoEl);
  if (cs.filter && cs.filter !== 'none') return false;
  if (cs.clipPath && cs.clipPath !== 'none') return false;
  if (cs.transform && cs.transform !== 'none') return false;
  if (cs.mixBlendMode && cs.mixBlendMode !== 'normal') return false;
  if (Number(cs.opacity) < 0.999) return false;
  if (typeof videoEl.getAnimations === 'function' && videoEl.getAnimations().length > 0) return false;
  const pts = [
    [r.left + r.width * 0.5, r.top + r.height * 0.5],
    [r.left + Math.min(12, r.width * 0.1), r.top + Math.min(12, r.height * 0.1)],
    [r.right - Math.min(12, r.width * 0.1), r.top + Math.min(12, r.height * 0.1)],
    [r.left + Math.min(12, r.width * 0.1), r.bottom - Math.min(12, r.height * 0.1)],
    [r.right - Math.min(12, r.width * 0.1), r.bottom - Math.min(12, r.height * 0.1)]
  ];
  for (const [px, py] of pts) {
    const topEl = document.elementFromPoint(px, py);
    if (topEl && topEl !== videoEl && !videoEl.contains(topEl)) return false;
  }
  return true;
}

async function createNativeD3D11VideoDriver(videoEl, srcUrl, totalVideos) {
  if (!isNativeD3D11VideoEligible(videoEl, totalVideos)) return null;
  const winPath = fileUrlToWinPath(srcUrl);
  if (!winPath || !/\.(mp4|m4v|mov)$/i.test(winPath)) return null;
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
    const clamped = Math.max(0, Math.min(dur - 1e-4, Number(tSec) || 0));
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
    const mountDeadline = Date.now() + 30000;
    while (typeof window.remotion_setFrame !== 'function' || window.remotion_setFrame === evaluationSetFrame) {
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
async function createHyperframesVideoDriver(videoEl, localFiles = {}) {
  let srcUrl = getVideoSrcUrl(videoEl);
  if (!srcUrl) return { kind: 'none', seekTo: () => {}, destroy: () => {}, failed: 'it has no src' };
  const local = localFiles[srcUrl];
  if (local) {
    srcUrl = require('node:url').pathToFileURL(local).href;
    if (window.location.protocol === 'file:') videoEl.src = srcUrl;
  }
  const bytes = await readMediaBytes(srcUrl);
  const track = bytes ? parseMp4VideoTrack(bytes) : null;
  const driver = (track && await createWebCodecsVideoDriver(videoEl, track, { inPlace: true })) || await createNativeVideoDriver(videoEl);
  if (driver.kind === 'native-video' && (videoEl.error || videoEl.readyState === 0)) driver.failed = `${srcUrl} could not be loaded`;
  return driver;
}

async function createVideoDrivers(videos, opts = {}) {
  const forceWebCodecs = Boolean(opts && opts.forceWebCodecs);
  const videoDrivers = [];
  for (const v of videos) {
    const srcUrl = getVideoSrcUrl(v);
    let drv = null;
    if (srcUrl && !forceWebCodecs) {
      drv = await createNativeD3D11VideoDriver(v, srcUrl, videos.length);
    }
    if (!drv && srcUrl) {
      const bytes = await readMediaBytes(srcUrl);
      if (bytes) {
        const track = parseMp4VideoTrack(bytes);
        if (track) {
          drv = await createWebCodecsVideoDriver(v, track);
        }
      }
    }
    if (!drv) {
      drv = await createNativeVideoDriver(v);
    }
    videoDrivers.push(drv);
  }
  return videoDrivers;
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

async function createDynamicVideoManager(initialVideos, videoRedirect, opts = {}) {
  const driven = new WeakSet();
  const drivers = [];
  let lastTrackedVersion = videoRedirect ? videoRedirect.trackedVersion : 0;

  if (initialVideos.length > 0) {
    for (const v of initialVideos) driven.add(v);
    const created = await createVideoDrivers(initialVideos, opts);
    for (const d of created) drivers.push(d);
  }

  const syncNewVideos = () => {
    if (!videoRedirect || videoRedirect.trackedVersion === lastTrackedVersion) return null;
    lastTrackedVersion = videoRedirect.trackedVersion;
    const candidates = collectManagedVideos(videoRedirect, true);
    const added = [];
    for (const v of candidates) {
      if (!driven.has(v)) {
        driven.add(v);
        added.push(v);
      }
    }
    if (added.length === 0) return null;
    return createVideoDrivers(added, { forceWebCodecs: true }).then((created) => {
      for (const d of created) drivers.push(d);
    });
  };

  const seekDrivers = (t) => {
    if (drivers.length === 0) return undefined;
    if (drivers.length === 1) {
      const p = drivers[0].seekTo(t);
      return (p && typeof p.then === 'function') ? p : undefined;
    }
    let pending = null;
    for (const d of drivers) {
      const p = d.seekTo(t);
      if (p && typeof p.then === 'function') {
        if (!pending) pending = [p];
        else pending.push(p);
      }
    }
    return pending ? Promise.all(pending) : undefined;
  };

  const seekAll = (t) => {
    const sp = syncNewVideos();
    if (sp) return sp.then(() => seekDrivers(t));
    return seekDrivers(t);
  };

  return {
    hasWork: () => drivers.length > 0 || (videoRedirect !== null && videoRedirect.trackedVersion !== lastTrackedVersion),
    count: () => drivers.length,
    kinds: () => drivers.map((d) => d.kind),
    seekAll,
    destroy: () => {
      for (const d of drivers) {
        try { d.destroy(); } catch {}
      }
      drivers.length = 0;
    }
  };
}

async function installSeekAdapter(opts = {}) {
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

  // 1. Explicit window.seek(t) always wins in 'auto' or 'custom' mode. In a HyperFrames project with
  // scene files it runs after the composition's own seek (step 3), which has to load the scenes.
  const hyperframes = mode === 'auto' || mode === 'hyperframes' ? require('./hyperframes.cjs') : null;
  if (typeof window.seek === 'function' && !(hyperframes && hyperframes.hasScenes(window))) {
    if (hyperframes) hyperframes.releasePage(window);
    if (vt) vt.disarm();
    if (redirectEnabled) {
      const seekVideosInit = collectManagedVideos(videoRedirect, true);
      if (seekVideosInit.length > 0) {
        const mgr = await createDynamicVideoManager(seekVideosInit, videoRedirect, { forceWebCodecs: true });
        const origSeek = window.seek;
        window.seek = (t) => {
          const vp = mgr.seekAll(t);
          if (vp && typeof vp.then === 'function') {
            return vp.then(() => origSeek(t)).then(() => undefined);
          }
          return swallowReturn(origSeek(t));
        };
        return {
          installed: true,
          driver: explicitDriver(`window.seek+media(${mgr.kinds().join(',')})`),
          destroy: () => mgr.destroy()
        };
      } else if (videoRedirect) {
        let mgr = null;
        let mgrPromise = null;
        let lastVer = videoRedirect.trackedVersion;
        const origSeek = window.seek;
        window.seek = (t) => {
          if (!mgr && !mgrPromise && videoRedirect.trackedVersion === lastVer) return origSeek(t);
          if (!mgr) {
            if (!mgrPromise) {
              lastVer = videoRedirect.trackedVersion;
              const found = collectManagedVideos(videoRedirect, true);
              if (found.length === 0) return origSeek(t);
              mgrPromise = createDynamicVideoManager(found, videoRedirect, { forceWebCodecs: true }).then((m) => {
                mgr = m;
                mgrPromise = null;
                return m;
              }, (err) => {
                mgrPromise = null;
                throw err;
              });
            }
            return mgrPromise.then((m) => {
              const vp = m.seekAll(t);
              if (vp && typeof vp.then === 'function') return vp.then(() => origSeek(t)).then(() => undefined);
              return swallowReturn(origSeek(t));
            });
          }
          const vp = mgr.seekAll(t);
          if (vp && typeof vp.then === 'function') return vp.then(() => origSeek(t)).then(() => undefined);
          return swallowReturn(origSeek(t));
        };
        return { installed: true, driver: explicitDriver('window.seek'), destroy: () => { if (mgr) mgr.destroy(); } };
      }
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
    // The HyperFrames runtime defines __hf before the composition is ready; its own engine waits
    // for duration > 0. Not ready yet: report not installed so the worker retries.
    if (window.__hf && typeof window.__hf.seek === 'function' && typeof window.__hf.duration === 'number' && !(window.__hf.duration > 0)) {
      return { installed: false, driver: null, destroy: () => {} };
    }
    // Like HyperFrames' engine: seek, then wait for the runtime's pending seek work (media, LUTs).
    const hfSeek = (window.__hf && typeof window.__hf.seek === 'function' && ((t) => {
      window.__hf.seek(t);
      const wait = window.__hfWaitForSeekCompletion;
      return typeof wait === 'function' ? swallowReturn(wait()) : undefined;
    }))
      || (window.__hyperframes && typeof window.__hyperframes.seek === 'function' && ((t) => swallowReturn(window.__hyperframes.seek(t))))
      || (typeof window.seekTo === 'function' && ((t) => swallowReturn(window.seekTo(t))))
      || null;
    if (hfSeek) {
      hyperframes.releasePage(window);
      if (vt) vt.disarm();
      window.seek = hfSeek;
      return { installed: true, driver: 'hyperframes', destroy: () => {} };
    }
    // No runtime on the page: hyperframes.cjs drives the composition itself.
    const composition = await hyperframes.installComposition(window, {
      forced: mode === 'hyperframes',
      beforeScripts: () => { if (vt) vt.disarm(); },
      createVideoDriver: createHyperframesVideoDriver,
      fps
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
      if (!redirectEnabled) {
        const videoDrivers = videos.length > 0 ? await createVideoDrivers(videos) : [];
        const seekVideos = (t) => {
          if (videoDrivers.length === 1) {
            const p = videoDrivers[0].seekTo(t);
            return (p && typeof p.then === 'function') ? p : undefined;
          }
          let pending = null;
          for (const d of videoDrivers) {
            const p = d.seekTo(t);
            if (p && typeof p.then === 'function') {
              if (!pending) pending = [p];
              else pending.push(p);
            }
          }
          return pending ? Promise.all(pending) : undefined;
        };
        window.seek = (t) => {
          const vtPromise = vt.seekTo(t, fps, subframes);
          if (videoDrivers.length === 0) return vtPromise;
          if (vtPromise && typeof vtPromise.then === 'function') {
            return vtPromise.then(() => seekVideos(t));
          }
          return seekVideos(t);
        };
        return {
          installed: true,
          driver: videoDrivers.length > 0 ? `virtual-time+media(${videoDrivers.map((d) => d.kind).join(',')})` : 'virtual-time',
          destroy: () => {
            for (const d of videoDrivers) {
              try { d.destroy(); } catch {}
            }
          }
        };
      }
      const mgr = await createDynamicVideoManager(videos, videoRedirect);
      window.seek = (t) => {
        if (!mgr.hasWork()) return vt.seekTo(t, fps, subframes);
        const vp = mgr.seekAll(t);
        if (vp && typeof vp.then === 'function') {
          return vp.then(() => vt.seekTo(t, fps, subframes));
        }
        return vt.seekTo(t, fps, subframes);
      };
      return {
        installed: true,
        driver: mgr.count() > 0 ? `virtual-time+media(${mgr.kinds().join(',')})` : 'virtual-time',
        destroy: () => mgr.destroy()
      };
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

  const videoDrivers = await createVideoDrivers(videos);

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

  window.seek = (t) => {
    if (videoDrivers.length === 0) {
      syncAnimations(t);
      return;
    }
    if (videoDrivers.length === 1) {
      const p = videoDrivers[0].seekTo(t);
      if (p && typeof p.then === 'function') {
        return p.then(() => { syncAnimations(t); });
      }
      syncAnimations(t);
      return;
    }
    let pending = null;
    for (const d of videoDrivers) {
      const p = d.seekTo(t);
      if (p && typeof p.then === 'function') {
        if (!pending) pending = [p];
        else pending.push(p);
      }
    }
    if (pending) {
      return Promise.all(pending).then(() => { syncAnimations(t); });
    }
    syncAnimations(t);
  };

  const kinds = videoDrivers.map((d) => d.kind);
  const driverName = kinds.length > 0
    ? `media(${kinds.join(',')})`
    : (anims.length > 0 && hasSmil ? 'waapi+smil' : (hasSmil ? 'smil' : 'waapi'));
  return {
    installed: true,
    driver: driverName,
    destroy: () => {
      for (const d of videoDrivers) {
        try { d.destroy(); } catch {}
      }
    }
  };
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { parseMp4VideoTrack, decoderColorSpace, computeObjectFitRect, installSeekAdapter };
}
