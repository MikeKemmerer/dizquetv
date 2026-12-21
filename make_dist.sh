#!/bin/sh
set -eu

cd "$(dirname "$0")"
ROOT=$(pwd)
MODE=${1:-all}
if [ "$#" -gt 1 ]; then
    echo "Usage: sh make_dist.sh [all|linux|linux-x64|macos-x64|win-x64|win-x86]" >&2
    exit 2
fi
case "$MODE" in
    all) TARGETS="linux-x64 macos-x64 win-x64 win-x86" ;;
    linux|linux-x64) TARGETS="linux-x64" ;;
    macos-x64|win-x64|win-x86) TARGETS="$MODE" ;;
    *) echo "Unknown packaging target: $MODE" >&2; exit 2 ;;
esac

VERSION=22.23.5
mkdir -p dist
WORK="$ROOT/dist/.packaging-$$"
mkdir "$WORK"
trap 'rm -rf "$WORK"' EXIT HUP INT TERM
APP="$WORK/app"
mkdir "$APP"

# Require an explicit review of additions rather than accidentally shipping
# newly tracked credentials or silently omitting newly added assets.
if command -v git >/dev/null 2>&1 && [ "$(git rev-parse --show-toplevel 2>/dev/null || :)" = "$ROOT" ]; then
    git ls-files -- LICENSE index.js package.json package-lock.json src locales resources \
        tools/hdhr-bridge.cjs tools/hdhr-media-server.cjs tools/weatherstar-capture.cjs web \
        | grep -v '\.test\.js$' | LC_ALL=C sort > "$WORK/tracked"
    LC_ALL=C sort packaging-files.txt > "$WORK/manifest"
    if ! cmp -s "$WORK/tracked" "$WORK/manifest"; then
        echo "packaging-files.txt differs from tracked application files; review and update it:" >&2
        diff -u "$WORK/manifest" "$WORK/tracked" >&2 || :
        exit 1
    fi
fi

# Only explicitly listed application files are copied; local databases, build
# output, credentials and other untracked files cannot enter the archive.
while IFS= read -r file || [ -n "$file" ]; do
    case "$file" in
        ""|/*|../*|*/../*|*/..|./*) echo "Invalid packaging file: $file" >&2; exit 1 ;;
    esac
    if [ ! -f "$file" ] || [ -L "$file" ]; then
        echo "Missing or symbolic-link packaging file: $file" >&2
        exit 1
    fi
    parent=$(dirname "$file")
    while [ "$parent" != "." ]; do
        if [ -L "$parent" ]; then
            echo "Symbolic-link packaging directory: $parent" >&2
            exit 1
        fi
        parent=$(dirname "$parent")
    done
    mkdir -p "$APP/$(dirname "$file")"
    cp "$file" "$APP/$file"
done < packaging-files.txt

# Cross-target archives are valid only while production dependencies are
# platform-independent and have no installation scripts or native addons.
node - "$APP/package-lock.json" <<'NODE'
const lock = require(process.argv[2]);
if (!lock.packages) throw new Error('A package-lock with packages is required');
for (const [name, pkg] of Object.entries(lock.packages)) {
    if (name && !pkg.dev && (pkg.os || pkg.cpu || pkg.libc || pkg.hasInstallScript)) {
        throw new Error(`Production dependency is not portable: ${name}`);
    }
}
NODE
(cd "$APP" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund)
find "$APP/node_modules" -type d -name .bin -prune -exec rm -rf {} +
find "$APP/node_modules" \( -name '*.node' -o -type l \) -print > "$WORK/nonportable"
if [ -s "$WORK/nonportable" ]; then
    echo "Production dependencies contain native addons or symbolic links; cross-target packaging is unsafe." >&2
    cat "$WORK/nonportable" >&2
    exit 1
fi
(cd "$APP" && npm run build)

cat > "$APP/dizquetv" <<'LAUNCHER'
#!/bin/sh
set -eu
DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
if [ -z "${DATABASE:-}" ]; then
    if [ -d ./.dizquetv ]; then
        DATABASE="./.dizquetv"
    else
        : "${HOME:?HOME must be set or DATABASE must specify a writable data directory}"
        DATABASE="$HOME/.dizquetv"
    fi
    export DATABASE
fi
export DIZQUETV_BUILD_RUNTIME=project-managed
exec "$DIR/node" "$DIR/index.js" "$@"
LAUNCHER
chmod +x "$APP/dizquetv"
cat > "$APP/dizquetv.cmd" <<'LAUNCHER'
@echo off
if not defined DATABASE (
  if exist ".dizquetv\." (
    set "DATABASE=.\.dizquetv"
  ) else (
    if not defined USERPROFILE (
      echo USERPROFILE must be set or DATABASE must specify a writable data directory 1>&2
      exit /b 1
    )
    set "DATABASE=%USERPROFILE%\.dizquetv"
  )
)
set "DIZQUETV_BUILD_RUNTIME=project-managed"
"%~dp0node.exe" "%~dp0index.js" %*
LAUNCHER

for target in $TARGETS; do
    case "$target" in
        linux-x64)
            runtime="node-v$VERSION-linux-x64.tar.xz"
            hash=cdeb8670a0c81f51b4dc4ac61919f9b1ad917b304bf8221eb939570663d240f8 ;;
        macos-x64)
            runtime="node-v$VERSION-darwin-x64.tar.xz"
            hash=d68bf234a07781141dfca61ae4461c24560f70bd53223d76a41529eb02e8554e ;;
        win-x64)
            runtime="node-v$VERSION-win-x64.zip"
            hash=4a191082e9706866830379d577d2cc8a50c776fcd9436a8d061b063ed0d9a0e3 ;;
        win-x86)
            runtime="node-v$VERSION-win-x86.zip"
            hash=9c01245683c87e3f81eedfbad82c1665611749627cd1b0b5a42921db9361b4a6 ;;
    esac
    curl --fail --location --silent --show-error --proto '=https' --tlsv1.2 \
        "https://nodejs.org/dist/v$VERSION/$runtime" -o "$WORK/$runtime"
    echo "$hash  $WORK/$runtime" | sha256sum -c -
    mkdir "$WORK/runtime"
    case "$runtime" in
        *.zip) unzip -q "$WORK/$runtime" -d "$WORK/runtime" ;;
        *) tar -xJf "$WORK/$runtime" -C "$WORK/runtime" ;;
    esac
    runtime_dir="$WORK/runtime/${runtime%.tar.xz}"
    case "$runtime" in *.zip) runtime_dir="$WORK/runtime/${runtime%.zip}" ;; esac
    cp "$runtime_dir/LICENSE" "$APP/NODE-LICENSE"
    case "$target" in
        win-*) cp "$runtime_dir/node.exe" "$APP/node.exe"; rm -f "$APP/node" ;;
        *) cp "$runtime_dir/bin/node" "$APP/node"; chmod +x "$APP/node"; rm -f "$APP/node.exe" ;;
    esac
    name="dizquetv-$target"
    if [ "${target#win-}" != "$target" ]; then
        output="$ROOT/dist/$name.zip"
        (cd "$APP" && zip -qr "$WORK/$name.zip" .)
        mv "$WORK/$name.zip" "$output"
    else
        output="$ROOT/dist/$name.tar.gz"
        tar -czf "$WORK/$name.tar.gz" -C "$APP" .
        mv "$WORK/$name.tar.gz" "$output"
    fi
    (cd "$ROOT/dist" && sha256sum "$(basename "$output")" > "$(basename "$output").sha256")
    echo "Created $output"
    rm -rf "$WORK/runtime" "$WORK/$runtime"
done
