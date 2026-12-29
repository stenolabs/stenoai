#!/usr/bin/env bash
# Signs the .rpm of a release and makes the dnf repository for it.
#
# The repository is the metadata only, on the website (deploy-website.yml). Its
# entry points to the .rpm on the GitHub release, which is too large for GitHub
# Pages.
#
# Usage: LINUX_PACKAGE_SIGNING_KEY=... scripts/build-rpm-repo.sh DIRECTORY URL PUBLIC_KEY
#   DIRECTORY   has the one .rpm, and latest-linux.yml with its checksum. Both are
#               changed, and stenoAI-linux-rpm-repodata.tar.gz is added.
#   URL         where the .rpm will be downloaded from, without its name
#   PUBLIC_KEY  the key file that users get, to check the signatures with
# LINUX_PACKAGE_SIGNING_KEY is the private key, ASCII-armored and without a passphrase.
# With RPM_IS_PUBLISHED=1, the .rpm was downloaded from the release: it must be signed
# already and is not changed.
set -euo pipefail

DIR=$1
URL=$2
PUBLIC_KEY=$3

: "${LINUX_PACKAGE_SIGNING_KEY:?is not set, so the .rpm cannot be signed}"

RPMS=("$DIR"/*.rpm)
if [ "${#RPMS[@]}" -ne 1 ] || [ ! -f "${RPMS[0]}" ]; then
  echo "::error::Expected one .rpm in $DIR, found: ${RPMS[*]}"
  exit 1
fi
RPM=${RPMS[0]}
FEED=$DIR/latest-linux.yml

WORK=$(mktemp -d)
export GNUPGHOME=$WORK/gnupg
trap 'gpgconf --kill all || true; rm -rf "$WORK"' EXIT
mkdir -m 700 "$GNUPGHOME"
gpg --batch --quiet --import <<< "$LINUX_PACKAGE_SIGNING_KEY"
KEY=$(gpg --batch --with-colons --list-secret-keys | awk -F: '$1 == "fpr" { print $10; exit }')

PUBLIC_FPR=$(gpg --batch --with-colons --show-keys "$PUBLIC_KEY" | awk -F: '$1 == "fpr" { print $10; exit }')
if [ "$KEY" != "$PUBLIC_FPR" ]; then
  echo "::error::LINUX_PACKAGE_SIGNING_KEY is not the key in $PUBLIC_KEY"
  exit 1
fi

mkdir "$WORK/rpmdb"
rpmkeys --dbpath "$WORK/rpmdb" --import "$PUBLIC_KEY"
if [ -z "${RPM_IS_PUBLISHED:-}" ]; then
  rpmsign --define "_gpg_name $KEY" --define "__gpg $(command -v gpg)" --addsign "$RPM"
fi
CHECK=$(LC_ALL=C rpmkeys --dbpath "$WORK/rpmdb" --checksig "$RPM") || true
echo "$CHECK"
if [[ "$CHECK" != *": digests signatures OK" ]]; then
  echo "::error::$(basename "$RPM") is not signed with the key in $PUBLIC_KEY"
  exit 1
fi

# The signature is part of the file, which the app's own updater checks as well.
SUM=$(openssl dgst -sha512 -binary "$RPM" | base64 -w0)
awk -v name="$(basename "$RPM")" -v sum="$SUM" -v size="$(stat --format=%s "$RPM")" '
  /^  - url: / { is_rpm = ($3 == name) }
  is_rpm && /^    sha512: / { $0 = "    sha512: " sum; changed++ }
  is_rpm && /^    size: / { $0 = "    size: " size; changed++ }
  { print }
  END { exit changed != 2 }
' "$FEED" > "$WORK/feed" || { echo "::error::No entry for the .rpm in $FEED"; exit 1; }
cp "$WORK/feed" "$FEED"

mkdir "$WORK/repo"
ln "$RPM" "$WORK/repo/" 2>/dev/null || cp "$RPM" "$WORK/repo/"
createrepo_c --quiet --baseurl "${URL%/}/" "$WORK/repo"
gpg --batch --local-user "$KEY" --armor --detach-sign "$WORK/repo/repodata/repomd.xml"
tar -czf "$DIR/stenoAI-linux-rpm-repodata.tar.gz" -C "$WORK/repo" repodata
echo "Signed $(basename "$RPM") and made the repository for it"
