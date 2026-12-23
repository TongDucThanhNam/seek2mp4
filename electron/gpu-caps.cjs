'use strict';
// Prints the native addon's GPU capabilities as seen by the .exe that runs this script. src/env.ts
// (gpuCapsInElectron) runs it in seek2mp4's own Electron as plain Node.js, so there is no window.
const caps = require(process.argv[2]).getGpuCapabilities();
process.stdout.write('__SEEK2MP4_EVENT__ ' + JSON.stringify(caps) + '\n', () => process.exit(0));
