# MSGR Lab: ZIP provenance

Recorded 2026-10-22. Read-only check: the clones were not fetched, modified or built during this check.

## Result

All three ZIPs are **byte-identical to the current `upstream/main` HEAD** of their clone. There is no drift and no extra or missing files.

| Repo | ZIP (C:\Users\Daniel\Downloads) | ZIP sha256 | Matching upstream commit | Commit date | Tree | Files |
|---|---|---|---|---|---|---|
| msgr-server | msgr-server-main.zip (614,004 B) | `ed36b784437da5ff7553c5214ad67f1fc9399e7bfe9a25243ce30777e11e383d` | `3381150a6ff60cc0ea324b4e84482756ea3158b3`, "fix: preflight private deployment env through bounded Compose elevation (#36)" | 2026-10-14T22:10:03-07:00 | `dd23a2f35abf630be094e476bc9d1e985863ee4f` | 214 |
| msgr-android | msgr-android-main.zip (1,781,282 B) | `3d325f446b6b46785b1123691bbce749a3e2d3f144e51364eed34ec5b4f675e7` | `020bd986008272ddcfe29fa056ce244c258a950b`, "feat(MSGR-11.44-ANDROID): Fast follow ANDROID: 1 review nit(s) from MSGR-5.12-ANDROID (#53)" | 2026-10-22T19:56:30-07:00 | `e5078162336e89fb28635eaaca660aedb4d05a65` | 653 |
| msgr-ios | msgr-ios-main.zip (2,023,145 B) | `9a4cd904c2a909f83e127ccc6b80091e5cef5c5855a962d6e2d25023b5c06fec` | `de1ebb9fcc4ad14cde3d442a5451035cda23632f`, "MSGR-137 Call history in the Calls tab and conversation (#53)" | 2026-10-22T20:51:45-07:00 | `ff2466e14b7548e7348fe3f6b9cd3da93b62aa52` | 828 |

## Clone state at the time of the check

| Clone (then M:\Atlas-experiments\MSGR\…, moved to M:\AtlasEngineering\MSGR\ on 2026-10-23) | upstream remote | `upstream/main` HEAD | Commits on `upstream/main` | `lab/main` |
|---|---|---|---|---|
| msgr-server | https://github.com/jonathan132c/msgr-server.git | `3381150a6ff6…` | 41 | = upstream/main |
| msgr-android | https://github.com/jonathan132c/msgr-android.git | `020bd9860082…` | 58 | = upstream/main |
| msgr-ios | https://github.com/jonathan132c/msgr-ios.git | `de1ebb9fcc4a…` | 58 | = upstream/main |

The `upstream/main` values are what the clones last fetched. Run `git fetch upstream` before relying on them as "latest".

## Method

1. Each ZIP was extracted into its own new, empty directory under the session scratchpad (`…\scratchpad\zips\<repo>\<repo>-main\`). This content is untrusted data and nothing in it was executed.
2. Candidate commit: GitHub "Download ZIP" archives carry the source commit SHA as the ZIP comment (`unzip -z`). All three comments named the clone's `upstream/main` HEAD.
3. Verification did not rely on that comment:
   - Ran `git -c core.autocrlf=false -C <clone> archive <sha> | tar -x` into a separate scratch directory.
   - Ran `diff -rq` between that directory and the extracted ZIP. Result: **0 differences** for all three repos, and identical file counts (`git ls-tree -r` count = extracted file count).
   - This approach writes nothing to the clones. No index or object writes were made, so there was no `git add` or `hash-object -w`.
   - A first pass with the default `core.autocrlf` showed spurious differences, which were CRLF conversion in `git archive` on Windows. The comparison above disables that conversion.
4. Limitation: `diff -rq` compares file content and paths only. It does not compare the executable bit or symlink-ness. That is adequate for content provenance.
