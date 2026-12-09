# Third-Party Licenses

The source code of this project is licensed under the MIT License (see `LICENSE`).

The Docker image additionally contains third-party software that is distributed
under its own license terms.

## FFmpeg (GPL)

The Docker image includes the `ffmpeg` / `ffprobe` binaries and libraries from the
Alpine Linux `ffmpeg` package (Alpine 3.23, see the `NODE_IMAGE` build argument in
the `Dockerfile`). That package is built with `--enable-gpl --enable-version3`
and links GPL components such as **libx264** and **libx265**, so the FFmpeg binaries
in the image are licensed under the **GNU General Public License version 3 or later**.

- FFmpeg legal information: https://ffmpeg.org/legal.html
- FFmpeg license details: https://github.com/FFmpeg/FFmpeg/blob/master/LICENSE.md
- Build recipe (APKBUILD) used for the binaries:
  https://gitlab.alpinelinux.org/alpine/aports/-/tree/3.23-stable/community/ffmpeg
- Corresponding source: the upstream source tarball referenced by the APKBUILD
  (https://ffmpeg.org/releases/) together with the patches in the aports directory above.
  The exact package versions in an image can be listed with
  `docker run --rm --entrypoint apk <image> info -v ffmpeg x264-libs x265-libs`.

The emulator runs FFmpeg as a separate process and does not link against it.
The full GPL text is installed in the image by Alpine under `/usr/share/licenses`
where provided by the packages, and is available at https://www.gnu.org/licenses/gpl-3.0.txt.

## Node.js and npm packages

- Node.js: MIT and other permissive licenses, see https://github.com/nodejs/node/blob/main/LICENSE
- Runtime npm dependencies (`fastify`, `@aws-sdk/*` and their transitive dependencies)
  are distributed under their respective licenses (MIT, Apache-2.0, BSD, ISC), which are
  included in each package directory under `/app/node_modules`.

This is not legal advice. If you redistribute the image, review your obligations under the GPL.
