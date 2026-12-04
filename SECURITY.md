# Security Policy

FreeWeave handles API tokens for your cloud accounts, so security reports get priority.

## Reporting a vulnerability

Please **do not open a public issue**. Use GitHub's private reporting instead:
**Security → Report a vulnerability** on this repository.

Include what you found, how to reproduce it, and the version (`git rev-parse HEAD`).
You will get a reply within 7 days.

## How FreeWeave treats secrets

- API tokens live in the OS keychain (service `freeweave`) or in `FREEWEAVE_<PROVIDER>_TOKEN` environment variables.
  They are never written to files.
- Secret deploy outputs (database passwords, connection strings) go to the keychain only. `.freeweave/state.json`
  holds account ids, resource ids and public URLs.
- Error messages never include tokens; tests assert this for every adapter.
- FreeWeave has no server. Nothing is sent anywhere except the providers' own APIs.

Things in scope: token or secret leaks (logs, files, errors), ways around the one-account-per-provider guard,
and anything that makes FreeWeave act on an account the user did not register.

## Automated checks

- CodeQL (security-and-quality queries) runs on every pull request, on `main` and weekly.
- Dependabot opens weekly update PRs for npm packages and GitHub Actions.
