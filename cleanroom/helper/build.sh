#!/bin/sh
# One documented rebuild command: helper/build.sh (run from anywhere).
# darwin-arm64 only in phase 1; the linux-x64 prebuilt is deferred (task 3.1).
set -eu
cd "$(dirname "$0")"
case "$(uname -s)" in
Darwin) out="prebuilt/attest-helper-darwin-arm64" ;;
*)
    echo "attest-helper: no prebuilt target for $(uname -s) (linux-x64 deferred)" >&2
    exit 1
    ;;
esac
mkdir -p prebuilt
cc -O2 -Wall -Wextra -Werror -o "$out" attest.c
shasum -a 256 "$out" >SHA256SUMS
echo "built $out"
cat SHA256SUMS
