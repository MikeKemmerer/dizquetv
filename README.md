# dizqueTV 1.5.5
![Discord](https://img.shields.io/discord/711313431457693727?logo=discord&logoColor=fff&style=flat-square) ![GitHub top language](https://img.shields.io/github/languages/top/vexorian/dizquetv?logo=github&style=flat-square) ![Docker Pulls](https://img.shields.io/docker/pulls/vexorian/dizquetv?logo=docker&logoColor=fff&style=flat-square)

Create live TV channel streams from media on your Plex servers.

**dizqueTV** ( *dis·keˈtiːˈvi* )  is a fork of the project previously-known as [pseudotv-plex](https://gitlab.com/DEFENDORe/pseudotv-plex) or [pseudotv](https://github.com/DEFENDORe/pseudotv). New repository because of lack of activity from the main repository and the name change is because projects with the old name already existed and were created long before this approach and it was causing confusion. You can migrate from pseudoTV 0.0.51 to dizqueTV by renaming the .pseudotv folder to .dizquetv and pointing dizqueTV at it (or doing a similar trick with the volumes used by the docker containers).

<img src="https://raw.githubusercontent.com/vexorian/dizquetv/main/resources/dizquetv.png" width="200">

Configure your channels, programs, commercials and settings using the dizqueTV web UI.

Access your channels by adding the spoofed dizqueTV HDHomerun tuner to Plex, Jellyfin or emby or utilize the M3U Url with any 3rd party IPTV player app.

EPG (Guide Information) data is stored to `.dizquetv/xmltv.xml`

## Features
- A wide variety of options for the clients where you can play the TV channels, since it both spoofs a HDHR tuner and a IPTV channel list.
- Ease of setup for xteve and Plex playback by mocking a HDHR server.
- Configure your channels once, and play them just the same in any of the other devices.
- Customize your channels and what they play. Make them display their logo while they play. Play filler content (&quot;commercials&quot;, music videos, prerolls, channel branding videos) at specific times to pad time.
- Docker images and portable standalone archives.
- Supports nvidia for hardware encoding, including in docker.
- Select media (desired programs and commercials) across multiple Plex servers
- Includes a WEB TV Guide where you can even play channels in your desktop by using your local media player.
- Subtitle support.
- Auto deinterlace any Plex media not marked `"scanType": "progressive"`
- Can be configured to completely force Direct play, if you are ready for the caveats.
- It's up to you if the channels have a life of their own and act as if they continued playing when you weren't watching them or if you want "on-demand" channels that stop their schedules while not being watched.

## Limitations

- If you want to play the TV channels in Plex using the spoofed HDHR, Plex pass is required.
- dizqueTV does not currently watch your Plex server for media updates/changes. You must manually remove and re-add your programs for any changes to take effect. Same goes for Plex server changes (changing IP, port, etc).. You&apos;ll have to update the server settings manually in that case.
- Most players (including Plex) will break after switching episodes if video / audio format is too different. dizqueTV can  be configured to use ffmpeg transcoding to prevent this, but that costs resources.
- If you configure Plex DVR, it will always be recording and transcoding the channel&apos;s contents.
- In its current state, dizquetv is intended for private use only and you should be discouraged from running dizqueTV in any capacity where other users can have access to dizqueTV's ports. You can use Plex's iptv player feature to share dizqueTV streams or you'll have to come up with some work arounds to make sure that streams can be played without ever actually exposing the dizquetv port to the outside world. Please use it with care, consider exposing dizqueTV's ports as something only advanced users who know what they are doing should try.

## Releases

- https://github.com/vexorian/dizquetv/releases

## Wiki

- For setup instructions, check [the wiki](https://github.com/vexorian/dizquetv/wiki)


## App Preview
<img src="https://raw.githubusercontent.com/vexorian/dizquetv/main/docs/channels.png" width="500">
<br/>
<img src="https://raw.githubusercontent.com/vexorian/dizquetv/main/docs/channel-config.png" width="500">
<br/>
<img src="https://raw.githubusercontent.com/vexorian/dizquetv/main/docs/plex-guide.png" width="500">
<br/>
<img src="https://raw.githubusercontent.com/vexorian/dizquetv/main/docs/plex-stream.png" width="500">

## Development
This fork requires Node.js 22.18.0 or newer in the 22.x line, or 24.11.0 or
newer; the container images use Node 24.
Build and run from source:
```
npm ci
npm run build
npm start
```

### Standalone archives

The archive contains application source, built web assets, production
dependencies, licenses, and the official Node.js 22.23.5 runtime. It is not a
single executable, and does not include FFmpeg. Extract the entire archive and
run `./dizquetv` on Linux/macOS, or `dizquetv.cmd` on Windows. The runtime
requires the system libraries supported by the corresponding official Node
distribution (Linux x64 requires glibc, not Alpine/musl).

FFmpeg must be installed separately on the host. A fresh database defaults to
`/usr/bin/ffmpeg`; on Windows, macOS, or a Linux installation with a different
path, set the executable path in FFmpeg Settings (use `--unlock` when needed).
Hardware encoding additionally requires appropriate drivers and FFmpeg support.

The launcher uses an existing `.dizquetv` directory in the current working
directory, as older versions did. Otherwise, it defaults to `$HOME/.dizquetv`
on Unix or `%USERPROFILE%\.dizquetv` on Windows, rather than the extracted
application directory. To use an existing database elsewhere, set `DATABASE` or
pass `-d`/`--database`; command line arguments take precedence. Relative paths
are relative to the directory from which you run the launcher. For example:

```
./dizquetv --port 8000 --database "/path/to/existing/.dizquetv" --unlock
```

Back up existing data before migrating or upgrading. Running `node index.js`
directly from source retains its existing default of `./.dizquetv`.

To build archives from a checkout on Linux, install the development dependencies
with `npm ci`, then run `npm run package` for all targets, or
`sh make_dist.sh linux` for Linux only. Other target selectors are `linux-x64`,
`macos-x64`, `win-x64`, and `win-x86`. The builder requires `curl`, `tar`,
`xz`, `unzip`, `zip`, and `sha256sum`. Node runtime downloads are pinned to
hard-coded SHA-256 checksums from the official Node distribution; each resulting
archive also has a `.sha256` file. Production dependencies are installed
separately from the lockfile without lifecycle scripts. Cross-target packaging
fails if the lockfile introduces platform-specific or installation-script
production dependencies, or the installed tree contains native modules.

The file allowlist `packaging-files.txt` prevents local databases, credentials
and other untracked files from entering the archive. When adding tracked source,
assets or locales, review and update this list; packaging from a Git checkout
and the packaging test reject mismatches. `Dockerfile-builder` provides the
required build tools but does not have Git metadata, so run the test from a
checkout as well.

The Docker build context is deny-by-default and uses the same allowlist for app
sources. Final images copy only production dependencies, runtime source,
resources, locales, and built public assets.

The builder creates Linux x64, macOS x64, Windows x64, and Windows x86 archives.
Automated packaged startup is tested on Linux x64; the macOS and Windows
archives are structurally checked but have not been runtime-tested here.
Run `node tests/packaging.js` for the Linux packaging/startup test, or
`PACKAGING_TEST_ALL=1 node tests/packaging.js` to additionally build and check
the other archives. The legacy release workflow still references old Nexe
executable filenames and must be updated separately before it can publish these
archives and their checksums.

Live Development: (using `nodemon` and the configured client bundler)
```
npm run dev-client
npm run dev-server
```

## Contribute

* Pull requests welcome but please read the [Code of Conduct](CODE_OF_CONDUCT.md) and the [Pull Request Template](pull_request_template.md) first.
* Tip Jar: https://buymeacoffee.com/vexorian

## License

 * Original pseudotv-Plex code was released under [MIT license (c) 2020 Dan Ferguson](https://github.com/DEFENDORe/pseudotv/blob/665e71e24ee5e93d9c9c90545addb53fdc235ff6/LICENSE)
 * dizqueTV's improvements are released under zlib license (c) 2020 Victor Hugo Soliz Kuncar
 * FontAwesome: [https://fontawesome.com/license/free](https://archive.fo/PRqis)
 * Bootstrap: https://github.com/twbs/bootstrap/blob/v4.4.1/LICENSE

## Thanks

 * DEFENDORe , George and everyone that worked on PseudoTV
 * Ahmed Said Al-Busaidi , for reporting exploits in advance before publishing in exploit-db.
 * Nathan for working on automation addons.
 * Timebomb, Rafael for the contributions during dizqueTV's active days.
 
 