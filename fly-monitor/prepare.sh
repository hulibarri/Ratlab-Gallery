#!/bin/sh
# Copy the shared detector (round 1 parser, round 2 InventoryWatch) into src/lib so the image is self-contained.
set -e
cd "$(dirname "$0")"
mkdir -p src/lib
cp ../probe/parse.mjs src/lib/parse.mjs
sed "s#'../../probe/parse.mjs'#'./parse.mjs'#" ../round2/poc/inventory-watch.mjs > src/lib/inventory-watch.mjs
