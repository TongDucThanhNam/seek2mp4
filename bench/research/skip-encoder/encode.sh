#!/bin/bash
# encode.sh <page> <width> <height> [qp...]: encoding alone. Saves 0.8 s of raw frames from a real render,
# then codes the same frames with seek2mp4's x264 settings and with skipenc. PSNR is against the raw frames.
set -e
here=$(cd "$(dirname "$0")" && pwd); root=$(cd "$here/../../.." && pwd); real=${REAL_FFMPEG:-/usr/bin/ffmpeg}
page=$(realpath "$1") w=$2 h=$3; shift 3; [ $# -gt 0 ] || set -- 16
gcc -O3 -march=haswell -o "$here/skipenc" "$here/skipenc.c" -lm
t=$(mktemp -d); trap 'rm -rf "$t"' EXIT; mkdir "$t/raw"
SKIPENC_RAW=$t/raw PATH=$here:$PATH node "$root/dist/cli.js" render "$page" -o "$t/r.mp4" --width $w --height $h --fps 60 --duration 0.8 --workers 1 >/dev/null 2>&1
raw=$(ls -S "$t"/raw/*.yuv | head -1); n=$(($(stat -c %s "$raw") / (w * h * 3 / 2)))
x264() { "$real" -v error -y -f rawvideo -pix_fmt yuv420p -s:v ${w}x$h -r 60 -color_range tv -i pipe:0 -c:v libx264 -preset superfast -crf 16 -threads 3 -x264-params sync-lookahead=0:mbtree=1:rc-lookahead=10 -f h264 "$t/o.h264"; }
skip() { "$here/skipenc" $w $h 60 $qp >"$t/o.h264" 2>"$t/log"; }
row() {
  TIMEFORMAT='%U %S'; c=$({ time $2 <"$raw"; } 2>&1 | tail -1 | awk -v n=$n '{printf "%.2f", ($1+$2)*1000/n}')
  "$real" -v error -i "$t/o.h264" -f rawvideo -s ${w}x$h -pix_fmt yuv420p -color_range tv -r 60 -i "$raw" -lavfi "[0:v]settb=1/60,setpts=N[a];[1:v]settb=1/60,setpts=N[b];[a][b]psnr=stats_file=$t/psnr" -f null - 2>/dev/null
  echo "$1: $c ms CPU/frame, $(($(stat -c %s "$t/o.h264") / 1024)) KB, $(awk '{split($6,a,":");s+=a[2];if(!m||a[2]<m)m=a[2]}END{printf "PSNR avg %.1f min %.1f dB, %d frames",s/NR,m,NR}' "$t/psnr")"
}
row x264 x264
for qp in "$@"; do row "skipenc qp $qp" skip; grep -o 'per P.*' "$t/log"; done
