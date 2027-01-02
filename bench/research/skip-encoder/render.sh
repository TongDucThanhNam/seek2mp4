#!/bin/bash
# render.sh <rounds> <page> <seconds> <width> <height>: HTML to MP4, x264 against skipenc, interleaved. Wall time includes start-up.
set -e
here=$(cd "$(dirname "$0")" && pwd); root=$(cd "$here/../../.." && pwd); real=${REAL_FFMPEG:-/usr/bin/ffmpeg}
rounds=$1 page=$(realpath "$2") sec=$3 w=$4 h=$5; declare -A ms
gcc -O3 -march=haswell -o "$here/skipenc" "$here/skipenc.c" -lm
t=$(mktemp -d); trap 'rm -rf "$t"' EXIT
go() { local a=$(date +%s%N); PATH=$2$PATH node "$root/dist/cli.js" render "$page" -o "$t/$1.mp4" --width $w --height $h --fps 60 --duration $sec >"$t/log" 2>&1 || { cat "$t/log"; exit 1; }; ms[$1]+="$((($(date +%s%N) - a) / 1000000)) "; }
for ((r = 1; r <= rounds; r++)); do if ((r % 2)); then go x264 ""; go skip "$here:"; else go skip "$here:"; go x264 ""; fi; done
med() { tr ' ' '\n' | grep . | sort -n | awk '{a[NR]=$1}END{print NR%2?a[(NR+1)/2]:int((a[NR/2]+a[NR/2+1])/2)}'; }
x=$(echo "${ms[x264]}" | med) s=$(echo "${ms[skip]}" | med)
"$real" -v error -i "$t/skip.mp4" -i "$t/x264.mp4" -lavfi "[0:v]settb=1/60,setpts=N[a];[1:v]settb=1/60,setpts=N[b];[a][b]psnr=stats_file=$t/psnr" -f null -
echo "$(basename "$page") ${sec}s: x264 ${ms[x264]}| skipenc ${ms[skip]}| median $x -> $s ms ($(awk "BEGIN{printf \"%.2f\",$x/$s}")x) | $(($(stat -c %s "$t/x264.mp4") / 1024)) -> $(($(stat -c %s "$t/skip.mp4") / 1024)) KB | against x264: $(awk '{split($6,a,":");s+=a[2];if(!m||a[2]<m)m=a[2]}END{printf "avg %.1f min %.1f dB, %d frames",s/NR,m,NR}' "$t/psnr")"
