#!/bin/bash
# SPDX-License-Identifier: MIT
# fetch.sh FILE SHA256 URL [URL]: make sure FILE is there and is the pinned one.
# The second address is tried when the first does not give the pinned file.
# A download gets its name only after its hash is right, so a broken one never
# blocks the next build. A file that is there and wrong is fetched again.
set -euo pipefail
file=$1 sum=$2; shift 2
good() { [ -f "$1" ] && echo "$sum  $1" | sha256sum -c --status; }
good "$file" && exit
[ ! -e "$file" ] || echo "$file is not the pinned file. Fetching it again." >&2
part=$file.part.$$; trap 'rm -f "$part"' EXIT
for url; do
  if curl -fsSL --retry 5 --retry-all-errors --retry-delay 10 --connect-timeout 30 --speed-limit 1000 --speed-time 60 -o "$part" "$url" && good "$part"; then
    mv "$part" "$file"; exit
  fi
  echo "$url does not give the pinned file (SHA-256 $sum)" >&2
done
exit 1
