# Fork validation and beta releases

`pr-validation.yml` runs six required checks for pull requests and pushes to
`main`. Its manual all-platform packaging option also builds and inspects
Linux, macOS and Windows archives; only Linux execution is covered.

`beta-release.yml` is manual-only and restricted to `main` in this fork.
The requested `vMAJOR.MINOR.PATCH-beta.N` tag must match both the npm version
and application version. It reruns all six validation jobs and all-platform
packaging before a separate job can publish anything.

The publishing job creates a CPU linux/amd64 container archive, portable
application archives, and a GitHub prerelease with SHA-256 checksums. The
`publish-registry` input additionally publishes an explicitly versioned image
at `ghcr.io/mikekemmerer/dizquetv`; leave it off when package write
authorization is unavailable. A requested registry push still fails the job
if it is denied; registry errors are never silently ignored. No `latest`,
`edge` or development tags are published. The bundled container archive is
also works without registry publication or authentication. Release notes
distinguish a registry digest from a local image ID.
Use the image digest or release checksums when deploying.

The inherited upstream automatic DockerHub and legacy executable publishing
workflows have been removed. No upstream registry credentials are required.
`GITHUB_TOKEN` has write access only in the publishing job.

For a parallel beta deployment, use a separate copied data directory and an
unused port, disable HDHR discovery and automatic Plex DVR/guide updates in
that copy before starting it, and do not replace the production container.
Never attach both versions to the same writable data directory. Backups and
channel inventories are private and must not be uploaded as release assets.

Native Windows/macOS execution, NVIDIA/GPU acceleration and full live Plex
compatibility are not established by these checks. A prerelease is not an
automatic production promotion.
