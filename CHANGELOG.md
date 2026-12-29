# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.1.0] - 2026-12-29

### Added

- Preview, apply, remove and restore a TinyAuth policy for one existing NPM host.
- Audit NPM proxy targets against a local Homepage, Docker and widget inventory.

### Changed

- Refuse API redirects to avoid forwarding credentials to a different endpoint.

## [1.0.3] - 2026-12-10

### Fixed

- Pass an absolute path to npm so Trusted Publishing uploads the verified
  local tarball. The CLI and its dependency versions are unchanged.

## [1.0.2] - 2026-12-10

### Changed

- Prepare tag-driven Trusted Publishing to npm. This version was published
  on GitHub Releases only because the npm workflow rejected the tarball path.
- Lead with npm installation and update the version-pinned GitHub examples.

## [1.0.1] - 2026-12-01

### Changed

- Use `@alsdd/nginx-proxy-manager-cli` as the npm distribution name. The
  `npm-ssl-updater` command is unchanged.
- Lead the README installation section with a version-pinned, one-off GitHub
  command and list its Git/npm prerequisites consistently in both languages.
- Include canonical source, homepage, and issue-tracker links in package metadata.

## [1.0.0] - 2026-08-23

### Added

- CLI for inspecting and hardening Nginx Proxy Manager hosts.
- Safe non-interactive, dry-run, and standard-input credential modes.
- Proxy host, certificate, access-list, and advanced-configuration helpers.
- Automated tests across supported Node.js releases.

[Unreleased]: https://github.com/alsd4git/nginx-proxy-manager-ssl-cli/compare/v1.1.0...HEAD
[1.1.0]: https://github.com/alsd4git/nginx-proxy-manager-ssl-cli/compare/v1.0.3...v1.1.0
[1.0.3]: https://github.com/alsd4git/nginx-proxy-manager-ssl-cli/compare/v1.0.2...v1.0.3
[1.0.2]: https://github.com/alsd4git/nginx-proxy-manager-ssl-cli/compare/v1.0.1...v1.0.2
[1.0.1]: https://github.com/alsd4git/nginx-proxy-manager-ssl-cli/compare/v1.0.0...v1.0.1
[1.0.0]: https://github.com/alsd4git/nginx-proxy-manager-ssl-cli/releases/tag/v1.0.0
