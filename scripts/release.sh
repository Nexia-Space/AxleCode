#!/usr/bin/env bash
#
# Cut the next release tag.
#
# Version numbers were being chosen by hand, which is how v1.1.58 ended up
# claimed twice by two people working at once. This reads the highest existing
# v* tag and increments from it, so the number is never guessed.
#
# The tag is pushed from here rather than from a workflow on purpose: a tag
# pushed by Actions using GITHUB_TOKEN does not trigger other workflows, so
# "Build Axle Desktop" would never start. Pushing from a developer's machine
# triggers it normally.
#
#   ./scripts/release.sh          # 1.1.65 -> 1.1.66
#   ./scripts/release.sh minor    # 1.1.65 -> 1.2.0
#   ./scripts/release.sh major    # 1.1.65 -> 2.0.0
#   ./scripts/release.sh --dry-run
#
set -euo pipefail

bump="patch"
dry_run="false"
for argument in "$@"; do
  case "$argument" in
    major | minor | patch) bump="$argument" ;;
    --dry-run) dry_run="true" ;;
    *)
      echo "usage: $0 [major|minor|patch] [--dry-run]" >&2
      exit 2
      ;;
  esac
done

# Refuse to tag work that is not on the remote: the build checks out the tag
# from GitHub, so a tag on unpushed commits builds something nobody can see.
git fetch --quiet origin --tags
branch="$(git rev-parse --abbrev-ref HEAD)"
if [[ "$branch" != "main" ]]; then
  echo "error: releases are cut from main, not '$branch'." >&2
  exit 1
fi
if [[ -n "$(git status --porcelain)" ]]; then
  echo "error: working tree is dirty. Commit or stash first." >&2
  exit 1
fi
if [[ -n "$(git rev-list origin/main..HEAD)" ]]; then
  echo "error: local commits are not pushed. Run 'git push origin main' first." >&2
  exit 1
fi

latest="$(git tag --list 'v*' --sort=-v:refname | head -n 1)"
if [[ -z "$latest" ]]; then
  echo "error: no existing v* tag to increment from." >&2
  exit 1
fi

if [[ ! "$latest" =~ ^v([0-9]+)\.([0-9]+)\.([0-9]+)$ ]]; then
  echo "error: latest tag '$latest' is not vMAJOR.MINOR.PATCH." >&2
  exit 1
fi
major="${BASH_REMATCH[1]}"
minor="${BASH_REMATCH[2]}"
patch="${BASH_REMATCH[3]}"

case "$bump" in
  major) major=$((major + 1)); minor=0; patch=0 ;;
  minor) minor=$((minor + 1)); patch=0 ;;
  patch) patch=$((patch + 1)) ;;
esac
next="v${major}.${minor}.${patch}"

if git rev-parse --verify --quiet "refs/tags/${next}" >/dev/null; then
  echo "error: ${next} already exists locally." >&2
  exit 1
fi

echo "${latest} -> ${next}"
if [[ "$dry_run" == "true" ]]; then
  echo "(dry run, nothing pushed)"
  exit 0
fi

git tag -a "$next" -m "Axle $next"
git push origin "$next"
echo "Pushed ${next}. Build Axle Desktop will publish the release."
