#!/bin/sh
# Root-only, explicit credential storage. Never copy or inspect either CLI's credential files.
# Each CLI has its own identity and home (docs/shared-subscription-worker.md): Claude's as 1001
# under /var/lib/updraft-native-auth, Codex's as 1002 under /var/lib/updraft-native-codex, siblings
# with private LOCAL parents. Codex's is set up only where the image installs Codex (updraft-codex).
set -eu
[ "$(id -u)" = 0 ] || { echo 'Run as root' >&2; exit 1; }
claude_parent=/var/lib/updraft-native-auth
codex_parent=/var/lib/updraft-native-codex
codex=
if id updraft-codex >/dev/null 2>&1; then
  [ "$(id -u updraft-codex)" = 1002 ] && [ "$(id -g updraft-codex)" = 1002 ] || exit 1
  codex=1
fi

# A disposable home: a private tmpfs on the local parent, owned by the CLI's identity.
ephemeral() { # parent uid
  parent=$1; uid=$2; home=$parent/home
  # Never provision on disk or reuse a prior runtime home. The image is signed out.
  if [ -L "$parent" ] || [ -e "$home" ] || mountpoint -q "$parent"; then
    echo 'Credential home already exists; refusing to reuse it' >&2
    exit 1
  fi
  install -d -m 0700 "$parent"
  mount -t tmpfs -o "mode=0700,uid=$uid,gid=$uid,size=256m,nosuid,nodev,noexec" tmpfs "$parent"
  install -d -m 0700 -o "$uid" -g "$uid" "$home"
}

# A durable home: an EFS access point mounted beneath a private local parent.
durable() { # filesystem access-point parent uid
  fsid=$1; ap=$2; parent=$3; uid=$4; home=$parent/home
  mkdir -p "$parent"
  chown "$uid:$uid" "$parent"
  chmod 0700 "$parent"
  mkdir -p "$home"
  if mountpoint -q "$home"; then
    echo 'Credential home is already mounted; refusing to replace it' >&2
    exit 1
  fi
  # A failed mount leaves a root-owned, inaccessible directory, never an ephemeral fallback.
  chmod 000 "$home"
  mount -t efs -o "tls,iam,accesspoint=$ap" "$fsid:/" "$home"
  [ "$(findmnt -n -o FSTYPE --mountpoint "$home")" = nfs4 ] || exit 1
  [ "$(stat -c %u "$home")" = "$uid" ] || exit 1
  [ "$(stat -c %a "$home")" = 700 ] || exit 1
}

if [ "$#" = 1 ] && [ "$1" = --ephemeral ]; then
  ephemeral "$claude_parent" 1001
  [ -z "$codex" ] || ephemeral "$codex_parent" 1002
  exit 0
fi
# Codex's access point comes with the image's Codex, and only then.
if [ -n "$codex" ]; then
  [ "$#" = 3 ] || { echo 'Usage: mount-home.sh --ephemeral | fs-ID fsap-CLAUDE fsap-CODEX' >&2; exit 1; }
else
  [ "$#" = 2 ] || { echo 'Usage: mount-home.sh --ephemeral | fs-ID fsap-ID' >&2; exit 1; }
fi
case "$1" in fs-*) ;; *) exit 1;; esac
for ap in "$2" ${3:+"$3"}; do case "$ap" in fsap-*) ;; *) exit 1;; esac; done
# IDs are passed as arguments, never evaluated as shell source or mount options.
case "$1$2${3:-}" in *[!a-z0-9-]*) exit 1;; esac
[ "${3:-}" != "$2" ] || exit 1
durable "$1" "$2" "$claude_parent" 1001
[ -z "$codex" ] || durable "$1" "$3" "$codex_parent" 1002
echo 'Durable CLI homes mounted. No credential files were read.'
