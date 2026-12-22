#!/bin/bash
# SPDX-License-Identifier: MIT
# Stops when an installed tool that shapes the released files is not the version
# in versions.txt. The compiler's own objects end up in each program, and a release
# publishes the source of exactly that compiler version. Node is not on the list:
# its version does not change the bytes.
#
# ALLOW_OTHER_TOOLS=1 turns the stop into a warning. Use it for tests only.
set -euo pipefail
list=$(cd "$(dirname "$0")" && pwd)/versions.txt; wrong=0
while read -r name version; do
  found=$(dpkg-query -W -f '${Version}' "$name" 2>/dev/null) || found="not installed"
  [ "$found" = "$version" ] || { echo "$name: $found, but versions.txt pins $version" >&2; wrong=1; }
done < <(sed -n '/^# Must match/,/^# Only recorded/{/^[^#]/p}' "$list")
[ $wrong = 0 ] && exit
if [ "${ALLOW_OTHER_TOOLS:-}" = 1 ]; then echo "Going on with other tools. Do not release these files." >&2; exit; fi
echo "Install the pinned versions, or update the pins and the published source together." >&2
exit 1
