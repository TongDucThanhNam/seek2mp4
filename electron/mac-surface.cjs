// macOS GPU capture on Apple Silicon: hands an IOSurface to cpu-acc.cjs without copying it first.
// Only the 8 marker pixels are read up front; the NEON kernels of mac-iosurface.node then convert
// the frame straight from the surface. SEEK2MP4_MAC_NATIVE=0 goes back to the copy.

const MARKER_BYTES = 8 * 4;

function surfaceFramesSupported(native, env = process.env) {
  return Boolean(native) && typeof native.pack === 'function' && typeof native.accumulate === 'function'
    && env.SEEK2MP4_MAC_NATIVE !== '0';
}

// A frame of W x H pixels whose marker row follows it, or null when the surface can't be read.
function createSurfaceFrame(native, handle, x, y, W, H) {
  const marker = Buffer.allocUnsafe(MARKER_BYTES);
  if (!native.copy(handle, marker, x, y + H, 8, 1)) return null;
  return {
    surface: true,
    marker,
    pack: (out, planes) => native.pack(handle, out, planes.buf, x, y, W, H, planes.stride),
    accumulate: (planes, first) => native.accumulate(handle, planes.buf, first ? 1 : 0, x, y, W, H, planes.stride),
    copyInto: (dst) => native.copy(handle, dst, x, y, W, H)
  };
}

module.exports = { surfaceFramesSupported, createSurfaceFrame };
