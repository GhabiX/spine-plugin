# Release

The SpineTree release gate that preceded this section described the former
`@spinetree/plugin`; it is archived with that package in
[`archive/spinetree_plugin_20261027`](../archive/spinetree_plugin_20261027/RELEASE.md).

## DSH 0.2.0: DeepSeek Harness 0.4

`@spinejit/dsh-spinejit` 0.2.0 moves the plugin to DSH 0.4. The peer ranges
accept every DSH 0.4.x release and prerelease and Cordis 4.3 to 4.5. DSH 0.2.x
stays on 0.1.5, and DSH 0.3 is not supported. The Spine tools and the tree are
unchanged, and `@spinejit/spine-sdk` stays at 0.1.3. Continuing a session that
was started on DSH 0.2.x has not been tested.

What changed since 0.1.5:

- Spawn children are forked, run and stopped by DSH 0.4's own subagent service.
  Spine keeps only their place on the tree and how they fold. A child now sees
  the Spawn call that bore it.
- A child is told that its final reply is its result, so it no longer reports a
  second time with `send_message`.
- A sampling begins at its own slot in the log. DSH 0.4 may log a session title
  while a request starts, and that no longer fails the request.
- A summary request may use up to 32,768 output tokens (it was 4,096), and at
  most a quarter of the model's window. A thinking model could spend the old
  allowance on reasoning, which failed the compaction and ended the turn.
- A summary request now asks for the summary again after the conversation. With
  the request only in the system prompt, a model could carry on with the work
  and leave a tool call where the summary should be, losing the history.

Known issue: when one Spawn child is stopped on its own, the parent may redo its
part with DSH's own subagent tool. That helper works, but it is not on the tree.

Checks before publishing:

```bash
npm run check -w @spinejit/dsh-spinejit
npm test -w @spinejit/dsh-spinejit
npm run test:hosts -w @spinejit/dsh-spinejit -- /absolute/fresh/dsh-host-matrix
```

Set `DSH_WEB_HOST` to a directory with DSH installed to include the Web preset
tests (standard, ptc, minimal and cordis). Publish from the manual workflow with
`package: dsh`.

## Pi 0.1.8 validation

The 0.1.8 candidate changes only two runtime behaviors: compaction uses the
model's output limit, and `spine_spawn` shares the other control tools' admission
check after a durability fault. Provider-normalized usage counters remain strict;
no missing-cache fallback or fractional-token rounding is added. The development
host baseline remains 1.1.0 and all existing peer ranges remain unchanged.

Run the workspace checks before the isolated release gate:

```bash
npm run check
npm test
```

For each Node version (22.19+ and 25), use a new absolute evidence directory
outside the checkout. The gate retains successful and failed outputs and never
reuses a previous run:

```bash
node packages/plugin/scripts/verify-release.mjs /absolute/new/evidence all 0.1.8
```

This checks Pi 1.1.0, 1.5.1 and 1.12.0 in separate source builds and clean tarball
consumers, including type checking, every plugin test, explicit dry-run/actual
packing, installed-byte hashes, dependency bindings and real Pi CLI discovery
with an offline provider and an independently discovered neighboring extension.
The CI matrix covers both Node versions and all three hosts. Two existing optional
source-checkout/tsx tests skip when a Pi source checkout is unavailable; the
installed CLI smoke runs separately. Fork, recovery, child cancellation and
compaction also have targeted tests; do not confuse those fixtures with live
provider or interactive TUI testing. This gate does not load a user's agent home
or prove arbitrary third-party extension combinations compatible.

## npm publishing

The public Pi extension is `@spinejit/pi-spinejit`; SDK and host remain
`@spinejit/spine-sdk` and `@spinejit/spine-host`; each is versioned on its own.
The rename changes the plugin package and host registration identity; compiled
entrypoints and exported subpaths are preserved. Update companion packages
together with their new import and host dependency references.

Run `npm test` and inspect the plugin tarball before publishing. Verify a clean
consumer resolves the published SDK/host and Pi discovers the compiled extension.
The manual workflow defaults to `package: plugin`, so a plugin release does not
attempt to republish existing SDK/host versions. When those versions change,
publish SDK, then host, then plugin as applicable.

A new npm package requires an authenticated first publish or a configured npm
publishing mechanism. The old package's Trusted Publisher setting does not
transfer to the new name. For subsequent OIDC releases configure
`@spinejit/pi-spinejit` with GitHub owner `GhabiX`, repository `spine-plugin`,
and workflow `publish.yml`. The repository was renamed from `spine-sdk-plugin`
on 2026-10-27; update any Trusted Publisher entry that still names the old
repository before the next OIDC release. The Trusted Publisher grants only
`npm stage publish`, so `publish.yml` stages the version; a maintainer then
approves it with 2FA on npmjs.com or with `npm stage approve <stage-id>`.

After publishing and verifying the new package, mark the old version deprecated:

```bash
npm deprecate '@spinejit/spine-plugin@0.1.0' 'Renamed to @spinejit/pi-spinejit. Install with: pi install npm:@spinejit/pi-spinejit. Remove the old package and restart Pi; do not load both.'
```

Deprecation preserves old installations and provides a migration warning.
Only apply it after the new package can be installed. The repository is named
`spine-plugin`; the SDK and host it also contains keep their own package names.

For interactive releases, use a current npm CLI (at least 11.15 for staged
publishing) and `--browser=false` on headless hosts. Complete npm's web 2FA
challenge through its displayed link. If the registry exposes only a
`0.0.0-stage` placeholder, check `npm stage list @spinejit/pi-spinejit` and the
staged version before proceeding. A successful CLI exit alone is not a release
gate: confirm the public version and tarball integrity, then run a normal
registry install and `pi install` before deprecating an old name.

Verify npm metadata, clean installation, the direct Pi detail page, and Pi
catalog search separately. A working detail page does not prove catalog search
inclusion. The `pi-package` keyword and `pi.extensions` are present; discovery
still depends on upstream indexing.

### pi-spinejit 0.1.0 rename validation (2026-10-08)

`npm test`: 380 passed, 0 failed (SDK 8, host 18, Pi plugin 175,
SpineTree 161, navigation 18). Core-source verification passed for 48 files.
The packed plugin passed an isolated npm install using published dependencies;
Pi 0.87.1 loaded one extension with zero errors and all four Spine tools.
All seven exported subpaths imported successfully. Tarball integrity and
compiled entry inclusion were checked before publishing. These are package and
loader checks, not a new live-model evaluation or Pi 1.x compatibility claim.

Migration completed on 2026-10-08: `@spinejit/pi-spinejit@0.1.0` is public;
registry installation, Pi installation/listing, and extension loading passed.
The registry integrity matches the tested tarball. `@spinejit/spine-plugin@0.1.0`
is deprecated with instructions to install the new name; its version remains
available. Pi catalog search still had no match at the final check, so catalog
inclusion is not claimed. The release record is in
[`archive/pi_spinejit_rename_20261008_1722`](../archive/pi_spinejit_rename_20261008_1722/worklog.md).
