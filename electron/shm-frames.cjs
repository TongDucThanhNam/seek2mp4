'use strict';

// Zero-copy-out capture for the CPU backend on Linux x64.
//
// With software offscreen rendering, Chromium's display compositor (viz, in the GPU process) draws
// straight into a shared memory region that Electron maps in this process. Electron's 'paint' event
// then copies the whole view twice, each time into freshly mapped memory (its own backing bitmap,
// then NativeImage.toBitmap()): ~4,000 page faults per 1080x1920 frame.
//
// While a segment is captured, worker.cjs calls stopPainting(): Electron stops copying and emitting
// 'paint', but viz keeps drawing into the region. The worker polls the 8 px frame marker there and
// reads the finished frame directly into the YUV kernel's memory, one copy into warm pages.
//
// The region is found by its exact size in /proc/self/maps and read through /proc/self/mem (own
// process, so no privileges are needed). Nothing here depends on Electron's object layout. A region
// is used only after its bytes matched a real 'paint' bitmap; otherwise capture stays on 'paint'.
//
// Why a visible marker means a finished frame: viz draws a frame's quads back to front on one
// thread, the marker is a composited layer above everything else in the page, so it is written last
// (halfway through a frame its pixels show whatever the page has there, typically the background
// colour, so the marker is two cells, the frame id and its inverse, and only the awaited id counts)
// (x86-64 keeps store order; other CPUs do not promise it, hence x64 only). Pages that put something
// above the marker (top layer, or an element added after it) switch back to 'paint': see
// keepMarkerOnTop in preload.cjs. The page works out frame N + 1 meanwhile, but no main frame of it
// finishes, and so nothing is drawn, before frame N has been read ('seek2mp4-await-read'). What draws
// without a main frame (video, animated images, a canvas in a worker, iframes) also uses 'paint'.

const fs = require('node:fs');

const PAGE = 4096;
const MARKER_CELL = 8; // px
const MARKER_INVERSE_AT = 16; // px; the pixel between the cells is __mk2
const MARKER_BYTES = (MARKER_INVERSE_AT + MARKER_CELL) * 4;

/**
 * Whether the marker row (BGRA) shows frame `id` of `epoch`: 8 px of the id colour (red = low byte)
 * and, 16 px to the right, 8 px of its inverse. A page's own pixels cannot pass for it by accident.
 */
function isFrameMarker(row, id, epoch) {
  const raw = ((epoch & 0xf) << 20) | (id & 0xfffff);
  const bgr = ((raw & 0xff) << 16) | (raw & 0xff00) | (raw >>> 16);
  for (let i = 0; i < MARKER_CELL; i++) {
    if ((row.readUInt32LE(i * 4) & 0xffffff) !== bgr) return false;
    if ((row.readUInt32LE((MARKER_INVERSE_AT + i) * 4) & 0xffffff) !== (~bgr & 0xffffff)) return false;
  }
  return true;
}

function shmCaptureSupported(env = process.env, platform = process.platform, arch = process.arch) {
  if (String(env.SEEK2MP4_SHM_CAPTURE || '') === '0') return false;
  return platform === 'linux' && arch === 'x64';
}

/** Writable shared mappings of exactly `bytes` (page-rounded), from the text of /proc/self/maps. */
function findSharedRegions(mapsText, bytes) {
  const want = Math.ceil(bytes / PAGE) * PAGE;
  const out = [];
  for (const line of String(mapsText).split('\n')) {
    const m = /^([0-9a-f]+)-([0-9a-f]+) rw-s ([0-9a-f]+) \S+ (\d+)/.exec(line);
    if (!m) continue;
    const start = parseInt(m[1], 16);
    if (parseInt(m[2], 16) - start === want && parseInt(m[3], 16) === 0) out.push({ addr: start, inode: m[4] });
  }
  return out;
}

function createShmFrameSource({ width, rows }) {
  const bytes = width * rows * 4;
  const markerOff = width * (rows - 1) * 4;
  const marker = Buffer.alloc(MARKER_BYTES);
  let fd = -1;
  let region = null;

  const regions = () => findSharedRegions(fs.readFileSync('/proc/self/maps', 'latin1'), bytes);
  const read = (dst, off, len, pos) => {
    let done = 0;
    while (done < len) {
      const n = fs.readSync(fd, dst, off + done, len - done, pos + done);
      if (n <= 0) throw new Error('seek2mp4: short read from the shared frame');
      done += n;
    }
  };

  return {
    marker,
    /** True while the verified region is still mapped at the same address. */
    isCurrent() {
      return region !== null && regions().some((r) => r.addr === region.addr && r.inode === region.inode);
    },
    /** Picks the region whose bytes equal `bitmap` (W x rows BGRA). Call inside a 'paint' event. */
    verify(bitmap) {
      region = null;
      if (!bitmap || bitmap.length < bytes) return false;
      if (fd < 0) fd = fs.openSync('/proc/self/mem', 'r');
      const probe = Buffer.allocUnsafe(bytes);
      const same = regions().filter((r) => {
        try {
          read(probe, 0, bytes, r.addr);
        } catch {
          return false;
        }
        return Buffer.compare(probe, bitmap.subarray(0, bytes)) === 0;
      });
      if (same.length !== 1) return false;
      region = same[0];
      return true;
    },
    readMarker() {
      read(marker, 0, MARKER_BYTES, region.addr + markerOff);
      return marker;
    },
    /** Copies `len` bytes of the frame, from byte `pos`, into dst[off..]. */
    readInto(dst, off, len, pos) { read(dst, off, len, region.addr + pos); },
    close() {
      region = null;
      if (fd >= 0) { try { fs.closeSync(fd); } catch {} fd = -1; }
    }
  };
}

module.exports = { shmCaptureSupported, isFrameMarker, findSharedRegions, createShmFrameSource };
