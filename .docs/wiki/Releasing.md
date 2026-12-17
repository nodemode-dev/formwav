# Releasing

FormWav builds no release in this repository. formcompiler (the nodemode-dev/formcompiler repository) builds, signs and drafts every release from its registry file apps/formwav.json, at a commit on `main` whose `checks` workflow passed. This repository holds the source, the build scripts formcompiler calls, and the version sites.

## The flow

1. **The release commit.** The last commit of the branch bumps every version site together: `chore(release): <version>, <what it does>`. `CHANGELOG.md` gets the release's section, which formcompiler copies into the draft release, and `BUILD_NOTES.md` records the checks run for it.
2. **The pull request.** `fpush` signs the commits, opens the pull request and merges it with a merge commit once the checks pass. Never squash.
3. **The build.** The owner runs `formai-build`. It offers formwav when the version on `main` is new and, after the owner types `BUILD`, creates or moves the `compile_vX.Y.Z` branch to main's head, which starts formcompiler's release. Never create or push a `compile_v*` branch by hand.
4. **What formcompiler builds.** Desktop builds for `macos-arm64`, `macos-x64`, `linux-x64`, `linux-arm64` and `windows-x64` with `./build_macos_app`, `BUNDLES=deb,rpm,appimage TARBALL=1 ./build_linux_app` and `build_windows_app.ps1` (dmg, deb, rpm, AppImage, tar.gz, NSIS installer), signed with the Apple identity and the Windows certificate formcompiler holds. The **experimental android extra** runs `setup/build_android "$FORMCOMPILER_VERSION"` on Ubuntu 24.04 with Python 3.13 and Java 17 and attaches `release-dist/*.apk` · see [[Android]].
5. **Publish.** The owner reviews the draft `vX.Y.Z` release on this repository and publishes it. FormPortal and the download pages pick it up from formcompiler's catalogue.

## Version sites

`backend/tests/test_engine.py` fails unless every site states the same version, written `major.middle.minor` with the middle 0 to 99 and the minor 0 to 9. From the last release commits (`git show --stat 19679c42` and `56e813d4`):

| Site | Field |
|---|---|
| `backend/app/core/version.py` | `VERSION`, the source the others match |
| `backend/formwav_mcp/server.py` | `VERSION` |
| `backend/requirements_android.txt` | `formwav-dsp==<version>` |
| `frontend/package.json`, `frontend/package-lock.json` | `version` (twice in the lockfile) |
| `native/formwav-dsp/Cargo.toml`, `native/formwav-dsp/Cargo.lock` | The core's version |
| `native/formwav-clap/Cargo.lock`, `spikes/audio/Cargo.lock` | The core's version as a dependency |
| `src-tauri/Cargo.toml`, `src-tauri/Cargo.lock`, `src-tauri/tauri.conf.json` | The shell's version; formcompiler reads the version from `tauri.conf.json` |
| `README.md` | The version badge and the Live status badge, with their alt text |
| `backend/HASHOUT_LOG.md`, `frontend/HASHOUT_LOG.md`, `native/HASHOUT_LOG.md` | `Current build version: v<version>` |
| `demo/HASHOUT_LOG.md`, `demos/produce/HASHOUT_LOG.md`, `demos/repair/HASHOUT_LOG.md` | Their version line |
| `CHANGELOG.md`, `BUILD_NOTES.md` | The release's section |

## Notices

`python scripts/notices.py --check` fails when `THIRD-PARTY-NOTICES.txt` does not name every package, crate, library and binary the app ships on each system. Run it before a release that changes dependencies; CI runs it too.

## Related

[[Development-Workflow]] · [[Desktop-Shell]] · [[Android]]
