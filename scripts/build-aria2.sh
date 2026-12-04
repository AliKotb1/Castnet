#!/bin/bash
# Builds aria2c, Castnet's torrent engine (magnet links and .torrent files), into ./vendor.
# Universal (arm64 + x86_64). It uses Apple's own TLS and crypto and aria2's built-in BitTorrent
# crypto, so it depends only on libraries that come with macOS. No Homebrew packages are used.
#   scripts/build-aria2.sh            (needs only Xcode Command Line Tools; run once per release)
# Also called by scripts/fetch-vendor.sh. The source tarball is kept in vendor/src for releases
# (aria2 is GPL-2.0-or-later: its exact source ships next to the binary, with Castnet's patches
# from scripts/patches/aria2-*.patch, which are applied to it before building).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
ARIA2_VERSION="${ARIA2_VERSION:-1.37.0}"
ARIA2_SHA256="${ARIA2_SHA256:-60a420ad7085eb616cb6e2bdf0a7206d68ff3d37fb5a956dc44242eb2f79b66b}"
WORK="${WORK:-$(mktemp -d -t castnet-aria2)}"
OUT="$ROOT/vendor"
JOBS=$(sysctl -n hw.ncpu)
mkdir -p "$OUT/bin" "$OUT/licenses" "$OUT/src" "$WORK"
export MACOSX_DEPLOYMENT_TARGET=13.0
# Only the system's tools and libraries: nothing from Homebrew may end up linked in.
export PATH=/usr/bin:/bin:/usr/sbin:/sbin PKG_CONFIG=false

echo "==> aria2 $ARIA2_VERSION"
cd "$WORK"
TARBALL="aria2-$ARIA2_VERSION.tar.xz"
[ -f "$TARBALL" ] || curl -fL --retry 5 --retry-all-errors -o "$TARBALL" \
  "https://github.com/aria2/aria2/releases/download/release-$ARIA2_VERSION/$TARBALL"
echo "$ARIA2_SHA256  $TARBALL" | shasum -a 256 -c -

for ARCH in arm64 x86_64; do
  echo "--> $ARCH"
  rm -rf "build-$ARCH"; mkdir "build-$ARCH"
  tar xf "$TARBALL" -C "build-$ARCH" --strip-components 1
  for p in "$ROOT"/scripts/patches/aria2-*.patch; do patch -s -p1 -d "build-$ARCH" < "$p"; done
  HOST=$([ "$ARCH" = arm64 ] && echo aarch64-apple-darwin || echo x86_64-apple-darwin)
  (
    cd "build-$ARCH"
    CC="clang -arch $ARCH" CXX="clang++ -arch $ARCH" CFLAGS="-O2" CXXFLAGS="-O2" \
    ./configure --host="$HOST" --prefix="$WORK/prefix-$ARCH" \
      --enable-bittorrent --with-appletls --disable-nls --disable-metalink --disable-websocket \
      --without-gnutls --without-openssl --without-libnettle --without-libgmp --without-libgcrypt \
      --without-sqlite3 --without-libxml2 --without-libexpat --without-libcares --without-libssh2 \
      --without-libz --without-libuv > "$WORK/configure-$ARCH.log" 2>&1 \
      || { tail -30 "$WORK/configure-$ARCH.log"; exit 1; }
    grep -q '^#define ENABLE_BITTORRENT 1' config.h || { echo "aria2 was configured without BitTorrent" >&2; exit 1; }
    make -j"$JOBS" > "$WORK/make-$ARCH.log" 2>&1 || { tail -40 "$WORK/make-$ARCH.log"; exit 1; }
    cp src/aria2c "$WORK/aria2c-$ARCH"
  )
done

lipo -create "$WORK/aria2c-arm64" "$WORK/aria2c-x86_64" -output "$OUT/bin/aria2c"
strip "$OUT/bin/aria2c"
chmod 755 "$OUT/bin/aria2c"

# Must not depend on anything outside macOS (Homebrew paths would break on other Macs).
# (otool prints a "<file> (architecture …):" header per architecture; only the indented lines are libraries.)
if otool -L "$OUT/bin/aria2c" | grep -E '^\s' | grep -vE '^\s+(/usr/lib/|/System/Library/)'; then
  echo "aria2c links a library that isn't part of macOS (see above)" >&2; exit 1
fi
"$OUT/bin/aria2c" --version | head -1
"$OUT/bin/aria2c" --version | grep -q 'BitTorrent' || { echo "aria2c has no BitTorrent support" >&2; exit 1; }

cp "$TARBALL" "$OUT/src/"
cp "$ROOT"/scripts/patches/aria2-*.patch "$OUT/src/"
tar xf "$TARBALL" -O "aria2-$ARIA2_VERSION/COPYING" > "$OUT/licenses/aria2-GPL-2.0.txt"
echo "$ARIA2_VERSION" > "$OUT/bin/aria2c.version"
echo "==> aria2c ready: $OUT/bin/aria2c"
