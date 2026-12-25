'use strict';
// WebM / Matroska video track demuxer for electron/media-seek.cjs: the same track object as
// parseMp4VideoTrack(), so WebCodecs decodes the file frame by frame. A <video> element cannot be
// seeked to an exact frame of a WebM (its times are whole milliseconds) and decodes from the last
// keyframe again on every seek.
//
// Matroska keeps the alpha channel of VP8/VP9 as a second video stream in BlockAdditional 1:
// samples then carry alphaOffset / alphaSize.

const ID = {
  Segment: 0x18538067, Info: 0x1549a966, TimestampScale: 0x2ad7b1, Duration: 0x4489,
  Tracks: 0x1654ae6b, TrackEntry: 0xae, TrackNumber: 0xd7, TrackType: 0x83, CodecID: 0x86, CodecPrivate: 0x63a2,
  DefaultDuration: 0x23e383, ContentEncodings: 0x6d80,
  Video: 0xe0, PixelWidth: 0xb0, PixelHeight: 0xba, AlphaMode: 0x53c0,
  Colour: 0x55b0, Matrix: 0x55b1, Range: 0x55b9, Transfer: 0x55ba, Primaries: 0x55bb,
  Cluster: 0x1f43b675, Timestamp: 0xe7, SimpleBlock: 0xa3, BlockGroup: 0xa0, Block: 0xa1, BlockDuration: 0x9b,
  ReferenceBlock: 0xfb, BlockAdditions: 0x75a1, BlockMore: 0xa6, BlockAddID: 0xee, BlockAdditional: 0xa5
};
const TOP_LEVEL = new Set([ID.Info, ID.Tracks, ID.Cluster, 0x114d9b74, 0x1c53bb6b, 0x1941a469, 0x1043a770, 0x1254c367]);

const isMatroska = ({ length, byte }) => length > 4 && byte(0) === 0x1a && byte(1) === 0x45 && byte(2) === 0xdf && byte(3) === 0xa3;

const two = (n) => String(n).padStart(2, '0');

// Profile and bit depth stand in the first bits of a VP9 keyframe. The level is only a hint to the
// decoder: 5.1 fits every video a page plays.
function vp9Codec(u8) {
  const profile = ((u8[0] >> 5) & 1) | (((u8[0] >> 4) & 1) << 1);
  if (profile < 2) return `vp09.${two(profile)}.51.08`;
  // marker 2, profile 2, (reserved 1 for profile 3), show_existing 1, type 1, show 1, resilient 1, sync 24
  const bit = (profile === 3 ? 9 : 8) + 24;
  const twelve = (u8[bit >> 3] >> (7 - (bit & 7))) & 1;
  return `vp09.${two(profile)}.51.${twelve ? 12 : 10}`;
}

const isVpxKey = (vp8, first) => (vp8 ? (first & 1) === 0
  : (first >> 6) === 2 && ((first >> ((((first >> 4) & 3) === 3) ? 1 : 2)) & 1) === 0
    && ((first >> ((((first >> 4) & 3) === 3) ? 2 : 3)) & 1) === 0);

// Returns null for a file it cannot read, { unsupported } for a codec the caller does not know.
// source: see media-file.cjs. configCodec(box, bytes): the codec string of an avcC / hvcC / av1C record.
function parseWebmVideoTrack(source, configCodec) {
  if (!isMatroska(source)) return null;
  const { byte } = source;
  const copy = (s, e) => Uint8Array.from(source.bytes(s, e - s));

  const vint = (o, keepMarker) => {
    const first = byte(o);
    if (!first) return null;
    const len = Math.clz32(first) - 23;
    let v = keepMarker ? first : first & (0xff >> len);
    let unknown = !keepMarker && v === (0xff >> len);
    for (let i = 1; i < len; i++) {
      v = v * 256 + byte(o + i);
      if (byte(o + i) !== 0xff) unknown = false;
    }
    return o + len <= source.length ? { v, len, unknown } : null;
  };
  // cb(id, start, end) returning false ends the walk.
  const walk = (start, end, cb) => {
    for (let o = start; o < end;) {
      const id = vint(o, true);
      const size = id && vint(o + id.len, false);
      if (!size) return;
      const s = o + id.len + size.len;
      let e = size.unknown ? end : Math.min(end, s + size.v);
      if (size.unknown && id.v === ID.Cluster) { // a live recording: it ends where the next one begins
        for (e = s; e < end;) {
          const childId = vint(e, true);
          const childSize = childId && vint(e + childId.len, false);
          if (!childSize || TOP_LEVEL.has(childId.v)) break;
          e = Math.min(end, e + childId.len + childSize.len + childSize.v);
        }
      }
      if (cb(id.v, s, e) === false) return;
      o = e;
    }
  };
  const uint = (s, e) => { let v = 0; for (let i = s; i < e; i++) v = v * 256 + byte(i); return v; };
  const float = (s, e) => { const dv = new DataView(copy(s, e).buffer); return e - s === 4 ? dv.getFloat32(0) : e - s === 8 ? dv.getFloat64(0) : 0; };

  let scale = 1e6; // ns per tick
  let duration = 0;
  let track = null;
  const blocks = [];

  const readTrack = (s, e) => {
    const t = { color: null, priv: null, frameNs: 0, codecId: '', encoded: false, alpha: false };
    walk(s, e, (id, a, b) => {
      if (id === ID.TrackNumber) t.number = uint(a, b);
      else if (id === ID.TrackType) t.type = uint(a, b);
      else if (id === ID.CodecID) t.codecId = String.fromCharCode(...copy(a, b)).replace(/\0+$/, '');
      else if (id === ID.CodecPrivate) t.priv = copy(a, b);
      else if (id === ID.DefaultDuration) t.frameNs = uint(a, b);
      else if (id === ID.ContentEncodings) t.encoded = true;
      else if (id === ID.Video) {
        walk(a, b, (vid, c, d) => {
          if (vid === ID.PixelWidth) t.width = uint(c, d);
          else if (vid === ID.PixelHeight) t.height = uint(c, d);
          else if (vid === ID.AlphaMode) t.alpha = uint(c, d) === 1;
          else if (vid === ID.Colour) {
            t.color = { primaries: 2, transfer: 2, matrix: 2, fullRange: false };
            walk(c, d, (cid, f, g) => {
              if (cid === ID.Matrix) t.color.matrix = uint(f, g);
              else if (cid === ID.Range) t.color.fullRange = uint(f, g) === 2;
              else if (cid === ID.Transfer) t.color.transfer = uint(f, g);
              else if (cid === ID.Primaries) t.color.primaries = uint(f, g);
            });
          }
        });
      }
    });
    if (t.type === 1 && !track) track = t;
  };

  // { offset, size, tick, key } of a block of the video track, null for another track.
  const readBlock = (s, e, clusterTick) => {
    const number = vint(s, false);
    if (!number || !track || number.v !== track.number) return null;
    const at = s + number.len;
    const flags = byte(at + 2);
    if (flags & 0x06) { track.encoded = true; return null; } // laced: nobody does that with video
    const tick = clusterTick + (((byte(at) << 8) | byte(at + 1)) << 16 >> 16);
    return { offset: at + 3, size: e - at - 3, tick, key: (flags & 0x80) !== 0, ticks: 0, first: byte(at + 3) };
  };

  const readCluster = (s, e) => {
    let clusterTick = 0;
    walk(s, e, (id, a, b) => {
      if (id === ID.Timestamp) clusterTick = uint(a, b);
      else if (id === ID.SimpleBlock) {
        const block = readBlock(a, b, clusterTick);
        if (block) blocks.push(block);
      } else if (id === ID.BlockGroup) {
        let block = null;
        let key = true;
        let ticks = 0;
        let alpha = null;
        walk(a, b, (gid, c, d) => {
          if (gid === ID.Block) block = readBlock(c, d, clusterTick);
          else if (gid === ID.ReferenceBlock) key = false;
          else if (gid === ID.BlockDuration) ticks = uint(c, d);
          else if (gid === ID.BlockAdditions) {
            walk(c, d, (mid, f, g) => {
              if (mid !== ID.BlockMore) return;
              let addId = 1;
              let data = null;
              walk(f, g, (xid, h, i) => {
                if (xid === ID.BlockAddID) addId = uint(h, i);
                else if (xid === ID.BlockAdditional) data = [h, i - h];
              });
              if (addId === 1 && data) alpha = data;
            });
          }
        });
        if (block) blocks.push({ ...block, key, ticks, alpha });
      }
    });
  };

  walk(0, source.length, (id, s, e) => {
    if (id !== ID.Segment) return undefined;
    walk(s, e, (sid, a, b) => {
      if (sid === ID.Info) {
        walk(a, b, (iid, c, d) => {
          if (iid === ID.TimestampScale) scale = uint(c, d) || 1e6;
          else if (iid === ID.Duration) duration = float(c, d);
        });
      } else if (sid === ID.Tracks) {
        walk(a, b, (tid, c, d) => { if (tid === ID.TrackEntry) readTrack(c, d); });
      } else if (sid === ID.Cluster) readCluster(a, b);
    });
    return false;
  });
  if (!track || track.encoded || blocks.length === 0 || !track.width || !track.height) return null;

  const vp8 = track.codecId === 'V_VP8';
  const vp9 = track.codecId === 'V_VP9';
  let codec = '';
  let description = null;
  if (vp8) codec = 'vp8';
  else if (vp9) codec = vp9Codec(copy(blocks[0].offset, blocks[0].offset + 16));
  else {
    const box = { 'V_MPEG4/ISO/AVC': 'avcC', 'V_MPEGH/ISO/HEVC': 'hvcC', V_AV1: 'av1C' }[track.codecId];
    if (!box || !track.priv) return { unsupported: track.codecId };
    codec = configCodec(box, track.priv);
    if (!codec) return { unsupported: track.codecId };
    if (box !== 'av1C') description = track.priv;
  }
  if (vp8 || vp9) for (const b of blocks) b.key = isVpxKey(vp8, b.first);
  while (blocks.length > 0 && !blocks[0].key) blocks.shift(); // cut out of a longer stream
  if (blocks.length === 0) return null;

  const us = (ticks) => Math.round((ticks * scale) / 1000);
  const shown = blocks.map((b) => b.tick).sort((a, b) => a - b);
  const next = new Map();
  for (let i = 0; i + 1 < shown.length; i++) if (shown[i + 1] > shown[i]) next.set(shown[i], shown[i + 1]);
  const typicalUs = track.frameNs > 0 ? Math.round(track.frameNs / 1000)
    : shown.length > 1 ? us((shown[shown.length - 1] - shown[0]) / (shown.length - 1)) : 40000;
  const keyframeIndices = [];
  let endUs = 0;
  const samples = blocks.map((b, i) => {
    const durUs = next.has(b.tick) ? us(next.get(b.tick) - b.tick) : (b.ticks > 0 ? us(b.ticks) : typicalUs);
    if (b.key) keyframeIndices.push(i);
    endUs = Math.max(endUs, us(b.tick) + durUs);
    return {
      offset: b.offset, size: b.size, ptsUs: us(b.tick), durUs, isKey: b.key,
      ...(b.alpha ? { alphaOffset: b.alpha[0], alphaSize: b.alpha[1] } : {})
    };
  });
  return {
    codec, description, color: track.color, codedWidth: track.width, codedHeight: track.height, rotation: 0,
    alpha: (vp8 || vp9) && samples.every((s) => s.alphaSize > 0),
    durationSec: duration > 0 ? (duration * scale) / 1e9 : endUs / 1e6,
    samples, keyframeIndices, bytes: source.bytes
  };
}

module.exports = { isMatroska, parseWebmVideoTrack };
