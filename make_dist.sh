#!/bin/sh
# The legacy targets below embed Node 12, which cannot run the current runtime
# dependencies. Do not publish executables that would fail on startup.
echo "Standalone Nexe builds are unavailable: the legacy targets embed Node 12, but this release requires Node >=22.12.0." >&2
exit 1

MODE=${1:-all}
WIN64=dizquetv-win-x64.exe
WIN32=dizquetv-win-x86.exe
MACOSX=dizquetv-macos-x64
LINUX64=${LINUXBUILD:-dizquetv-linux-x64}

rm -rf ./dist/*
npm run build || exit 1
npm run compile  || exit 1
cp -R ./web ./dist/web
cp -R ./resources ./dist/
cp -R ./locales/ ./dist/locales/
cp ./package.json ./dist/
cd dist
if [ "$MODE" = "all" ]; then
    ../node_modules/.bin/nexe --temp /var/nexe -r "./**/*" -t windows-x64-12.18.2 --output $WIN64
    mv $WIN64 ../
    ../node_modules/.bin/nexe --temp /var/nexe -r "./**/*" -t mac-x64-12.18.2 --output $MACOSX
    mv $MACOSX ../
    ../node_modules/.bin/nexe --temp /var/nexe -r "./**/*" -t windows-x86-12.18.2 --output $WIN32
    mv $WIN32 ../
fi

../node_modules/.bin/nexe --temp /var/nexe -r "./**/*" -t linux-x64-12.16.2 --output $LINUX64 || exit 1
echo dist/$LINUX64
if [ "$MODE" = "all" ]; then
    mv ../$WIN64 ./
    mv ../$WIN32 ./
    mv ../$MACOSX ./
    echo dist/$WIN64
    echo dist/$MACOSX
    echo dist/$WIN32
fi
