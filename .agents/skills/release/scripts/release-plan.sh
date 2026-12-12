#!/usr/bin/env bash
# Print (never run) the tag + npm publish procedure for the version in package.json, after its PR is merged.
# Read-only: it only reads package.json, git tags and `npm view`. The steps are the ones in the release skill.
#   release-plan.sh          plan for the version in package.json
#   release-plan.sh --help
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../../../.."

case "${1:-}" in
  "") ;;
  -h | --help) sed -n '2,5p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
  *) echo "FAIL: unknown argument '$1' (see --help)" >&2; exit 2 ;;
esac

name=$(node -p "require('./package.json').name")
ver=$(node -p "require('./package.json').version")
tag="v$ver"
base=$(git symbolic-ref --short refs/remotes/origin/HEAD 2>/dev/null | cut -d/ -f2- || true)
base=${base:-main}
published=$(npm view "$name" version 2>/dev/null || true)

echo "package:   $name@$ver (tag $tag, base branch $base)"
echo "published: ${published:-unknown (offline, or never published)}"
if [ "$published" = "$ver" ]; then
  echo "STOP: $ver is already on npm (EPUBLISHCONFLICT). Bump the version in a PR first." >&2
  exit 1
fi
if git rev-parse -q --verify "refs/tags/$tag" >/dev/null; then
  echo "tag:       $tag exists locally: skip step 1"
else
  echo "tag:       $tag not created yet"
fi
echo "branch:    $(git branch --show-current || true)"
echo

cat <<EOF
# 1. Tag the merged commit (annotated: GitHub Releases are built from annotated tags).
#    A rebase-merge rewrites the PR's commits, so tag after the merge, never on the PR branch.
git switch '$base' && git pull --ff-only && git tag -a '$tag' -m 'Release $tag' && git push origin '$tag'

# 2. Check before publishing.
git log -1 --oneline                  # the merged commit
grep '"version"' package.json         # must say $ver
npm whoami                            # must be the account that owns $name
npm publish --dry-run                 # lists what would go out

# 3. Publish. The last line must be "+ $name@$ver"; anything else means it did not publish.
npm publish --access public

# 4. Verify.
npm view $name version                # $ver
npm view $name dist.tarball
# then, in a real host: /maint-updates-check (the pi gallery can lag a few minutes)

# Failures: E404 on PUT or ENEEDAUTH -> npm login; EPUBLISHCONFLICT -> that version exists, bump again.
EOF
