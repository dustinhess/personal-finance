# Security policy

## Reporting a vulnerability

Please report security issues privately, not in a public issue or pull request.

Use GitHub's **Report a vulnerability** button on the repository's **Security** tab ([private vulnerability reporting](https://docs.github.com/en/code-security/security-advisories/guidance-on-reporting-and-writing-information-about-vulnerabilities/privately-reporting-a-security-vulnerability)). Include what you found, the steps to reproduce it, and the version (the tag shown in the app header). Use synthetic data only: never send real statements, balances, backups, access URLs, enrollment links or tokens.

This is a small project maintained in spare time. Expect an acknowledgement within about a week and a fix or mitigation as soon as practical. Please allow time for a release before disclosing publicly.

## Supported versions

Only the latest release (the `latest` container image) receives fixes. Update by pulling the new image and restarting, as described in the README.

## Scope

In scope: the web app, sign-in and passkeys, the optional `/mcp` endpoint, and the published container image. Out of scope: weaknesses that need access to the data volume or the host, and the security of SimpleFIN Bridge, your reverse proxy or your AI assistant.

See **Security and privacy** in the [README](README.md) for how data is stored and protected.
