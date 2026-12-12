#!/bin/sh
# Collects licence notices into /usr/share/licenses/scf (#1460). Run inside an image build: sh notices.sh <image name>.
# Debian copyright files, licence-like files under /usr/local, /opt and /app, and the JDK legal folder.
# Never overwrites a file, so a layer does not copy the notices of the base again.
set -eu

name="${1:?usage: notices.sh <image name>}"
dest=/usr/share/licenses/scf
mkdir -p "$dest/debian" "$dest/files" "$dest/images"

copy_file() {
  # $1 = source path; the copy goes to $dest/files$1
  target="$dest/files$1"
  if [ ! -e "$target" ]; then
    mkdir -p "$(dirname "$target")"
    cp "$1" "$target"
  fi
}

for pkg in $(dpkg-query -W -f '${Package}\n'); do
  src="/usr/share/doc/$pkg/copyright"
  if [ -e "$src" ] && [ ! -e "$dest/debian/$pkg/copyright" ]; then
    mkdir -p "$dest/debian/$pkg"
    cp "$src" "$dest/debian/$pkg/copyright"
  fi
done

for root in /usr/local /opt /app; do
  [ -d "$root" ] || continue
  find "$root" -xdev -type f \( -iname 'LICEN[CS]E*' -o -iname '*-LICEN[CS]E*' -o -iname '*-OFL*' -o -iname 'OFL*' -o -iname 'COPYING*' -o -iname 'NOTICE*' \) ! -path "$dest/*" > /tmp/scf-notice-list
  while IFS= read -r f; do
    copy_file "$f"
  done < /tmp/scf-notice-list
done

if [ -d /opt/java/openjdk/legal ]; then
  find /opt/java/openjdk/legal -type f > /tmp/scf-notice-list
  while IFS= read -r f; do
    copy_file "$f"
  done < /tmp/scf-notice-list
fi
rm -f /tmp/scf-notice-list

{
  echo "image: $name"
  echo "packages:"
  dpkg-query -W -f '  ${Package} ${Version}\n'
  echo "files:"
  (cd "$dest" && find files -type f | sort)
} > "$dest/images/$name.txt"

if [ -z "$(ls -A "$dest/debian")" ]; then
  echo "notices.sh: no Debian copyright file found" >&2
  exit 1
fi
