# Release

Create a tag and push, GitHub Actions will build the assets and upload them to different stores.

## Prerelease

```bash
$ git checkout master
$ pnpm bump
$ git push origin master --follow-tags
```

## Release

Merge everything that is ready to release to the `release` branch and bump version.

```bash
$ git checkout release
$ git merge master # or git merge v2.13.2
$ pnpm version minor
$ git push origin release --follow-tags
```

Finally merge `release` back to `master`.

```bash
$ git checkout master
$ git merge release
```

## SparkClaw managed builds

Every build installed into a product browser needs a new manifest version: bump `beta` in
`package.json`. Chrome keeps running the cached service worker of an unpacked extension whose
version did not change, so a rebuilt `sw.js` under the same version is never loaded.
SparkClaw's `scripts/mail_mcp.py install-system` refuses such an artifact.
