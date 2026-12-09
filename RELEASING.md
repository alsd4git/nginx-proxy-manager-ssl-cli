# Releasing Nginx Proxy Manager CLI

Before the first automated npm release, configure the GitHub `npm` environment
to allow release tags only. In the npm package settings, add a
[GitHub Actions Trusted Publisher](https://docs.npmjs.com/trusted-publishers/):

- Package: `@alsdd/nginx-proxy-manager-cli`
- GitHub owner: `alsd4git`
- Repository: `nginx-proxy-manager-ssl-cli`
- Workflow: `release.yml`
- Environment: `npm`
- Allowed action: `npm publish`

No npm access token is required. A new Trusted Publisher expires if it does not
complete a successful publish within two days. Register it when a release is
ready. Do not cut a release until this setup is complete.

After updating the package version, lockfile, and dated changelog on `main`,
push the matching `vX.Y.Z` tag. The release workflow validates the tag against
`main`, runs tests, and smoke-tests the packed CLI. It uploads that same
tarball to GitHub Releases and npm. If only npm publication fails, fix the
publisher setup and rerun the failed job without moving the tag.

Verify the GitHub Release, npm version, and installed command:

```sh
npm exec --yes --package '@alsdd/nginx-proxy-manager-cli@X.Y.Z' -- npm-ssl-updater --help
```
