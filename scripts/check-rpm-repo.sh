#!/usr/bin/env bash
# Runs build-rpm-repo.sh on a small package with a key of its own, and lets the dnf
# of a Fedora container install from the result, update, and refuse changed
# metadata. A release is the only other time that script runs.
#
# Needs: docker, rpmbuild, rpmsign, createrepo_c, gpg, openssl, python3
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
WORK=$(mktemp -d)
export GNUPGHOME=$WORK/gnupg
trap 'gpgconf --kill all || true; rm -rf "$WORK"' EXIT
mkdir -m 700 "$GNUPGHOME"
mkdir -p "$WORK/www/rpm"

new_key() {
  gpg --batch --quiet --passphrase '' --quick-generate-key "$1" rsa4096 sign never
}
new_key 'Steno test'
new_key 'Someone else'
gpg --batch --armor --export 'Steno test' > "$WORK/www/rpm/RPM-GPG-KEY-steno"
LINUX_PACKAGE_SIGNING_KEY=$(gpg --batch --armor --export-secret-keys 'Steno test')
export LINUX_PACKAGE_SIGNING_KEY

# As on the website, but served from here.
SITE=http://127.0.0.1:8000
sed "s#https://stenoai.co#$SITE#" "$ROOT/website/public/rpm/steno.repo" > "$WORK/steno.repo"

package() { # VERSION: what the build leaves in a directory
  local dir=$WORK/www/v$1 name=stenoAI-linux-$1-x86_64.rpm
  mkdir "$dir"
  cat > "$WORK/steno.spec" <<SPEC
Name: stenoai
Version: $1
Release: 1
Summary: Test
License: MIT
%description
Test
%install
mkdir -p %{buildroot}/opt
echo $1 > %{buildroot}/opt/steno-version
%files
/opt/steno-version
SPEC
  rpmbuild --quiet -bb --target x86_64 --define "_topdir $WORK/rpmbuild" "$WORK/steno.spec"
  cp "$WORK/rpmbuild/RPMS/x86_64/stenoai-$1-1.x86_64.rpm" "$dir/$name"
  printf '%s\n' "version: $1" 'files:' \
    '  - url: other.AppImage' '    sha512: other' '    size: 1' \
    "  - url: $name" '    sha512: unsigned' '    size: 2' \
    'path: other.AppImage' 'sha512: other' > "$dir/latest-linux.yml"
}

build_repo() { # VERSION
  "$ROOT/scripts/build-rpm-repo.sh" "$WORK/www/v$1" "$SITE/v$1" "$WORK/www/rpm/RPM-GPG-KEY-steno"
}

publish() { # VERSION: what the release and deploy-website.yml do
  build_repo "$1"
  rm -rf "$WORK/www/rpm/repodata"
  tar -xzf "$WORK/www/v$1/stenoAI-linux-rpm-repodata.tar.gz" -C "$WORK/www/rpm"
}

fail() { echo "::error::$1"; exit 1; }

package 1.0.0
package 1.0.1
package 1.0.2

OUTPUT=$(LINUX_PACKAGE_SIGNING_KEY=$(gpg --batch --armor --export-secret-keys 'Someone else') build_repo 1.0.2 2>&1) || true
echo "$OUTPUT"
[[ "$OUTPUT" == *'is not the key in'* ]] || fail 'Signing with another key than the published one was not refused'
OUTPUT=$(RPM_IS_PUBLISHED=1 build_repo 1.0.2 2>&1) || true
echo "$OUTPUT"
[[ "$OUTPUT" == *'is not signed with the key in'* ]] || fail 'A published package without a signature was not refused'

publish 1.0.0
RPM=$WORK/www/v1.0.0/stenoAI-linux-1.0.0-x86_64.rpm
SUM=$(openssl dgst -sha512 -binary "$RPM" | base64 -w0)
EXPECTED=$(printf '%s\n' 'version: 1.0.0' 'files:' \
  '  - url: other.AppImage' '    sha512: other' '    size: 1' \
  "  - url: $(basename "$RPM")" "    sha512: $SUM" "    size: $(stat --format=%s "$RPM")" \
  'path: other.AppImage' 'sha512: other')
[ "$(cat "$WORK/www/v1.0.0/latest-linux.yml")" = "$EXPECTED" ] || fail 'The update feed does not match the signed package'
cp -r "$WORK/www/rpm/repodata" "$WORK/repodata-1.0.0"
RPM_IS_PUBLISHED=1 build_repo 1.0.0
[ "$(openssl dgst -sha512 -binary "$RPM" | base64 -w0)" = "$SUM" ] || fail 'A second run changed the published package'

publish 1.0.1
cp -r "$WORK/www/rpm/repodata" "$WORK/repodata-1.0.1"

rm -rf "$WORK/www/rpm/repodata"
chmod -R a+rX "$WORK/www"
docker run --rm -v "$WORK:/work" -v "$WORK/steno.repo:/etc/yum.repos.d/steno.repo:ro" \
  "${FEDORA_IMAGE:-registry.fedoraproject.org/fedora:latest}" bash -euo pipefail -c '
    command -v python3 > /dev/null || dnf install -y -q python3
    python3 -m http.server 8000 --bind 127.0.0.1 -d /work/www > /dev/null 2>&1 &
    until (exec 3<> /dev/tcp/127.0.0.1/8000) 2> /dev/null; do sleep 0.2; done
    use() { rm -rf /work/www/rpm/repodata; cp -r "/work/repodata-$1" /work/www/rpm/repodata; }
    steno() { dnf -y --refresh --repo=steno "$@"; }
    use 1.0.0
    steno install stenoai
    test "$(cat /opt/steno-version)" = 1.0.0
    use 1.0.1
    steno upgrade
    test "$(cat /opt/steno-version)" = 1.0.1
    dnf remove -y stenoai

    echo "Changed metadata is refused:"
    echo "<!-- -->" >> /work/www/rpm/repodata/repomd.xml
    if steno --setopt=steno.skip_if_unavailable=0 install stenoai > /tmp/output 2>&1; then exit 1; fi
    cat /tmp/output
    grep -q "GPG signature verification error" /tmp/output

    chown -R "$1" /work/www
  ' bash "$(id -u):$(id -g)" || fail 'The dnf repository does not work'
echo 'The dnf repository works'
