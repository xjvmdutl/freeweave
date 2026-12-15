#!/usr/bin/env bash
# Used by .github/workflows/release.yml.
#
#   release-npm.sh publish <dir>...  publish each package dir to npm, in order, unless that version is already
#                                    there. A failure is recorded and the next package still runs; this always
#                                    exits 0 so the GitHub Release step after it runs too.
#   release-npm.sh verify <dir>...   check each package's version is on the registry (retrying while the
#                                    registry catches up), write a summary table, exit 1 if any is missing.
#
# Results go to $RELEASE_RESULTS (default: release-results.txt) and the table to $GITHUB_STEP_SUMMARY when set.
set -uo pipefail

cmd=${1:-}
shift || true
results=${RELEASE_RESULTS:-release-results.txt}
summary=${GITHUB_STEP_SUMMARY:-/dev/null}
attempts=${VERIFY_ATTEMPTS:-12}
delay=${VERIFY_DELAY:-15}

pkg() { node -p "require('./$1/package.json').$2"; }
on_npm() { npm view "$1" version --prefer-online >/dev/null 2>&1; }

case "$cmd" in
  publish)
    : >"$results"
    for dir in "$@"; do
      spec="$(pkg "$dir" name)@$(pkg "$dir" version)"
      if on_npm "$spec"; then
        echo "$spec already" >>"$results"
        echo "$spec is already on npm"
      elif (cd "$dir" && npm publish --provenance --access public); then
        echo "$spec published" >>"$results"
      else
        echo "$spec failed" >>"$results"
        echo "::error title=npm publish failed::$spec could not be published. Check the package's Trusted Publisher on npmjs.com (GitHub Actions, this repository, release.yml, no environment, Allow npm publish), then re-run the failed job."
      fi
    done
    exit 0
    ;;
  verify)
    missing=0
    {
      echo "### npm packages"
      echo
      echo "| Package | Publish step | On npm |"
      echo "| --- | --- | --- |"
    } >>"$summary"
    for dir in "$@"; do
      spec="$(pkg "$dir" name)@$(pkg "$dir" version)"
      step=$(awk -v s="$spec" '$1 == s {print $2}' "$results" 2>/dev/null)
      found=no
      for ((i = 1; i <= attempts; i++)); do
        if on_npm "$spec"; then found=yes; break; fi
        # A failed publish won't show up later: don't wait for it.
        [ "$step" = "failed" ] && break
        [ "$i" -lt "$attempts" ] && sleep "$delay"
      done
      echo "| \`$spec\` | ${step:-not run} | $found |" >>"$summary"
      echo "$spec: publish ${step:-not run}, on npm: $found"
      if [ "$found" != yes ]; then
        missing=1
        echo "::error title=Missing on npm::$spec is not on the npm registry."
      fi
    done
    if [ "$missing" = 1 ]; then
      printf '\n**Some packages are not on npm.** Fix the cause, then re-run the failed job: published versions and an existing GitHub Release are skipped.\n' >>"$summary"
      exit 1
    fi
    ;;
  *)
    echo "usage: $0 publish|verify <package dir>..." >&2
    exit 2
    ;;
esac
