#!/bin/bash
# SPDX-License-Identifier: MIT
# fetch.sh FILE SHA256 URL: make sure FILE is there and is the pinned one.
# A download gets its name only after its hash is right, so a broken one never
# blocks the next build. A file that is there and wrong is fetched again.
set -euo pipefail
file=$1 sum=$2 url=$3
good() { [ -f "$1" ] && echo "$sum  $1" | sha256sum -c --status; }
good "$file" && exit
[ ! -e "$file" ] || echo "$file is not the pinned file. Fetching it again." >&2
part=$file.part.$$; trap 'rm -f "$part"' EXIT
curl -fsSL --retry 5 --retry-all-errors --retry-delay 10 -o "$part" "$url"
good "$part" || { echo "$url does not give the pinned file (SHA-256 $sum)" >&2; exit 1; }
mv "$part" "$file"
