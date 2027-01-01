# Dependency review for issue 426 and PR 427

Snapshot taken 2026-12-31 against f9bf9e0. Rechecked npm releases and workflow pins on 2027-01-01. The issue has one CI status comment and no sub-issues. The draft had no reviews, inline comments or conversation requests at intake.

## Requirements and evidence

| Requirement | Approach and verification |
|---|---|
| Preserve #338, #339, #357, #358 and #359 and repair their failures | Compare default branch logs with the manifest, frozen Deno graph and workflow policy. Keep the newer versions and exercise existing regression assertions. |
| Supersede #340 and #360 | Apply lino-arguments 0.4.1 and lint-staged 17.7.1 together, resolving conflicts through fresh lock generation. |
| Inventory all JavaScript dependencies | Compare npm latest metadata with both lock revisions in [root](root.md), [artifact SDK](action.md), [app](app.md) and [Deno](deno.md). The local temp-rimraf 1.0.0 adapter has no dependencies or registry release. |
| Update CI, shell tools, runtimes and images | Check the GitHub release API, npm, PyPI, Node distribution index, Adoptium and Microsoft Container Registry. Verify action pins, CLI checksums and browser image pairing. |
| Align version floors and remove obsolete code | Use Node 26 for the root project, npm 12 for release setup and semver.compare for numeric prereleases. Remove obsolete cross-spawn and esbuild policy entries. Preserve the PTY denial and explicit desktop script approvals. |
| Keep weekly coverage | Extend Dependabot to the adapter manifest and scratch Dockerfile. Keep weekly Actions and npm checks. Renovate would duplicate the active updater. |
| Verify builds, lint, tests, security and deprecations | Run npm ci and npm audit in each root, npm run check, Node/Bun/Deno suites, archive and desktop probes with deprecations fatal, app builds and workflow linters. Hosted CI supplies native platform, credential and registry checks. |
| Report blockers and preserve workarounds | Link upstream reports in the PR. Keep CRC and link checks in the extraction adapter and literal-path cleanup for temp. Verify with the archive and desktop probes. |

The January recheck found new releases of zip.js, glob, minimatch, @isaacs/nonrecursive-glob-match and tar. The archive and desktop trees share glob 15.0.21. All four locks resolve minimatch 11.0.33 for compatible consumers. The cross-lock regression in `tests/ci-audit-regressions.test.js` failed with the previous Deno lock and verifies the npm integrity against Deno. The tables also record newer releases of ignore, lru-cache and plist outside their parents’ ranges and electron-to-chromium, which left the tree with Babel.

## Failure evidence

- [Workflows 52956916865](https://github.com/link-foundation/js-ai-driven-development-pipeline-template/actions/runs/52956916865) line 596 rejected the 0.9.2 action with CLI 1.30.1. The policy only knew 0.8.1. Reproduce with `node scripts/check-ci-workflows.mjs`. Both passes and the reproduction command now follow the [action lock](https://github.com/zizmorcore/zizmor-action/blob/v0.10.0/support/locks/zizmor-1.34.0.tsv).
- [Node 163987686893](https://github.com/link-foundation/js-ai-driven-development-pipeline-template/actions/runs/52956941808/job/163987686893) lines 2304–2358 and [Bun 163987686995](https://github.com/link-foundation/js-ai-driven-development-pipeline-template/actions/runs/52956941808/job/163987686995) lines 2354–2358 failed on nested semver 7.7.4, Deno ranges and both zizmor checks. [Deno 163987686922](https://github.com/link-foundation/js-ai-driven-development-pipeline-template/actions/runs/52956941808/job/163987686922) rejected the stale graph before execution. Run `deno test -A --parallel --no-run --frozen`. The older #339 Node job 160804217372 also reports the Deno assertion at line 2268.
- [Release preflight 163960145032](https://github.com/link-foundation/js-ai-driven-development-pipeline-template/actions/runs/52956941808/job/163960145032) lines 152–159 requires the initial scoped npm credential. A maintainer must configure the first publish and then trusted publishing. Preserve the explicit failure on main. A PR cannot establish green post-merge CI.

## Resolution decisions

Use npm-check-updates to inspect direct majors, then resolve clean npm trees and run a frozen Deno preparation. The npm tables identify parent ranges for each remaining older transitive. Multiple versions reflect incompatible upstream requirements, including CommonJS consumers of cross-spawn 7 and minimatch 3/5. Forcing unrelated majors outside those contracts would change consumer APIs. Use targeted overrides for demonstrable advisory or deprecation paths. Deno's one-time resolution used a zero minimum age to include newly published eslint-config-prettier. The committed lock permits normal frozen installs.

- [command-stream 4](https://github.com/link-foundation/command-stream/blob/main/js/CHANGELOG.md) handles cross-spawn 8. Keep the ordinary process API. meta-language 0.46.0 pins peggy 5.1.0, which brings semver 7.7.4 through from-mem. Select peggy 5.1.1 to remove that path. [lint-staged 17](https://github.com/lint-staged/lint-staged/releases/tag/v17.0.0) requires Git 2.32 and Node 22.22.1 or later. The hook uses JSON configuration.
- [glob-parent 7](https://github.com/gulpjs/glob-parent/blob/main/CHANGELOG.md) dropped Windows separator conversion. Normalize before both glob operations. Its minimatch 10.2.6 pin produces audit findings. Test version 11 against Windows patterns and archive exclusions. The [unzip-stream 0.4](https://github.com/mhr3/unzip-stream/releases/tag/v0.4.0) reader removes the old buffers dependency.
- [React 19](https://react.dev/blog/2024/04/25/react-19-upgrade-guide) uses the existing createRoot entry point. [Vite 8](https://vite.dev/guide/migration) and plugin-react 6 use Rolldown and Oxc. No custom Babel transforms or Rollup hooks need conversion. [Capacitor 8](https://capacitorjs.com/docs/updating/8-0) and [9](https://github.com/ionic-team/capacitor/releases/tag/9.0.0) generate native projects at build time. The Android template uses Gradle 9.8.2, which [supports Java 27](https://docs.gradle.org/9.8.2/userguide/compatibility.html). The iOS deployment floor is 16.
- [Electron 44 and 45](https://github.com/electron/electron/blob/main/docs/breaking-changes.md) drop 32-bit builds and several sandbox globals. The example uses 64-bit runners and no affected preload APIs. Keep the node-gyp 13 and ASAR 4 compatibility tests. [npm 12](https://github.com/npm/cli/releases/tag/v12.0.0) blocks unapproved install scripts. Validate exact approvals against each lock.
- ShellCheck 0.12 diagnoses grep -q pipelines under pipefail (SC2337). Here strings avoid a producer SIGPIPE while preserving the disabled-graph and retry classifications.

## Workflow and tool versions

| Dependency | Before | Latest selected |
|---|---|---|
| actions/cache restore and save | 6.1.0 | 6.1.0 |
| actions/checkout | v7 and 3d3c42e | 7.0.1 |
| actions/configure-pages | v6 | 6.0.0 |
| actions/dependency-review-action | v5 | 5.0.1 |
| actions/setup-java | v6 | 6.3.0 |
| actions/setup-node | v7 and 949feb2 | 7.2.0 |
| android-actions/setup-android | 4.0.4 | 4.0.4 |
| denoland/setup-deno | 2.0.5 | 2.0.5 |
| docker/build-push-action | v7 | 7.4.0 |
| docker/login-action | v4 | 4.8.0 |
| docker/metadata-action | v6 | 6.2.0 |
| docker/setup-buildx-action | v4 | 4.4.1 |
| github/codeql-action init, autobuild and analyze | v4 | 4.39.7 |
| oven-sh/setup-bun | 2.2.0 | 2.2.0 |
| peter-evans/create-pull-request | 8.1.4 | 8.1.5 |
| zizmorcore/zizmor-action | 0.9.2 | 0.10.0 |
| zizmor | 1.30.1 | 1.34.0 |
| shellcheck-py | 0.11.0.1 | 0.12.0.1 |
| lychee | 0.24.2 | 0.25.0 |
| gh | 2.103.3 | 2.108.0 |
| secretlint | 15.3.0 | 15.5.0 |
| browser-commander | 0.8.1 | 0.37.2 |
| playwright and MCR noble image | 1.59.1 | 1.66.1 |
| Node.js | 24.x | 26.15.1 stable, 27 is alpha |
| npm release CLI | 11 | 12.2.3 |
| Deno | 2.x | 2.9.10 |
| Bun | 1.5.0 | 1.5.0 |
| Temurin | 21 | 27.0.1.1+4 in Adoptium semver form |
| Buildx | action default | 0.39.1 |
| moby/buildkit | buildx-stable-1 | v0.35.2 |
| rhysd/actionlint | 1.7.12 | 1.7.12 |
| Dockerfile FROM scratch | empty | empty, no tag, digest or distribution packages |

Local workflow calls follow the tested revision. GitHub's JavaScript action runtime node24 is runner-managed. Node 26.15.1 bundles npm 11.21.3 for initial installs. Release setup targets npm 12. The two browser jobs share the MCR manifest digest. Both lychee GNU checksum files matched the release asset digests.
