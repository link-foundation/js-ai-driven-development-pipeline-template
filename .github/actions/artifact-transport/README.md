# Artifact SDK compatibility

This action keeps the official `@actions/artifact` client for authentication,
immutable artifact IDs, digests and transport. Scoped npm overrides pin the
SDK reader `unzip-stream` at 0.4.0 and replace `archiver-utils`' deprecated
glob 10.5.0 with glob 15.0.20, which preserves the only API it uses,
`glob.sync`.

Downloads use the SDK's documented `skipDecompress` option and pass the digest
recorded at upload time as `expectedHash`, so the SDK still verifies every
downloaded archive. `zip.js` 2.32.0 then extracts it. The SDK's own reader,
unzip-stream 0.4.0, fixes the Buffer deprecation but does not check entry CRCs. zip.js has no runtime
dependencies and supports ZIP64 and streamed decompression.

## Adapter inventory

`extract.mjs` implements the download/extraction adapter. All behavior used by
this action is implemented and tested:

| Contract                                  | Implementation and verification                                                                                                                                                                                                      |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| SDK transport, retries and digest results | Raw download into an owned temporary directory; reject missing/extra files and digest mismatches. `scripts/artifact-transport.mjs` retries transient failures. The hosted roundtrip exercises the actual SDK.                        |
| Complete extraction before success        | Await each file's streamed writer; return the destination only after extraction. The probe checks bytes immediately after return.                                                                                                    |
| Bounded memory and ZIP64                  | Read a disk-backed Blob; decompress one entry at a time without workers or whole-archive buffering. The probe uses real ZIP64 metadata with small files.                                                                             |
| Names and safety                          | Preserve binary, empty, nested and dot-prefixed files. Refuse traversal in either slash spelling, absolute and drive paths, and pre-existing destination links. Archive symlinks stay ordinary data files, as with the SDK's reader. |
| Corruption and cleanup                    | Verify CRC32; propagate malformed archive, filesystem and transport errors. Remove only the owned download directory on success and failure.                                                                                         |

Password-protected or split archives are not produced by this action and are
outside its contract. Concurrent untrusted modification of the destination is
not supported; jobs own their output directories.

Run `npm ci --prefix .github/actions/artifact-transport --ignore-scripts`, then
`node --pending-deprecation --throw-deprecation scripts/check-artifact-archive.mjs`.
The probe exercises the real archive dependencies, glob exclusions, ZIP64,
binary/empty/nested files, traversal, CRC failure, symlinks and cleanup. The
`Artifact Transport Regression` job in `workflows.yml` additionally uploads and
downloads bytes and a Pages tar file through GitHub. Deprecations fail these
checks instead of being suppressed.

Remove the glob override when its consumer ships a maintained compatible
dependency. Remove the reader pin when the SDK adopts 0.4.0. Retire the extraction adapter when the SDK
provides CRC validation and equivalent path protections. Keep the local and hosted
assertions when updating versions. All three npm locks are audited on every PR
and on the weekly security schedule.

Upload discovery in `search.mjs` uses the glob iterator and glob-parent.
The search roots include missing outputs so successful matrix legs keep
their relative paths. The artifact file tests check visible directory
contents, file symlinks, broken links and the empty evidence refusal.
