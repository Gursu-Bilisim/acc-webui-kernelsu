#!/system/bin/sh
#
# $id Online Installer
# Back-end of "acc --upgrade"
#
# Copyright 2019-2024, VR25
# Copyright 2027, Gürsu Bilişim
# License: GPLv3+
#
# Usage: sh install-online.sh [-c|--changelog] [-f|--force] [-n|--non-interactive] [%parent install dir%] [commit]
#
# commit: tag, branch or commit ID. Default: latest version on the release channel in use.


set +x
echo
id=acc
domain=vr25
data_dir=/data/adb/$domain/${id}-data

# log
[ -z "${LINENO-}" ] || export PS4='$LINENO: '
mkdir -p $data_dir/logs
set -x &>$data_dir/logs/install-online.sh.log

trap 'e=$?; echo; exit $e' EXIT


# set up busybox
#BB#
bin_dir=/data/adb/vr25/bin
busybox_dir=/dev/.vr25/busybox
magisk_busybox="$(ls /data/adb/*/bin/busybox /data/adb/magisk/busybox 2>/dev/null || :)"
[ -x $busybox_dir/ls ] || {
  mkdir -p $busybox_dir
  chmod 0755 $busybox_dir $bin_dir/busybox 2>/dev/null || :
  for f in $bin_dir/busybox $magisk_busybox /system/*bin/busybox*; do
    [ -x $f ] && eval $f --install -s $busybox_dir/ && break || :
  done
  [ -x $busybox_dir/ls ] || {
    echo "Install busybox or simply place it in $bin_dir/"
    echo
    exit 3
  }
}
case $PATH in
  $bin_dir:*) ;;
  *) export PATH="$bin_dir:$busybox_dir:$PATH";;
esac
unset f bin_dir busybox_dir magisk_busybox
#/BB#


# root check
[ $(id -u) -ne 0 ] && {
  echo "$0 must run as root (su)"
  exit 4
}


set -eu

repo=Gursu-Bilisim/acc-webui-kernelsu
raw=https://raw.githubusercontent.com/$repo
workDir=/dev/.$domain/${id}-online
changelog=false
force=false
nonInteractive=false
commit=

for arg; do
  case "$arg" in
    -c|--changelog) changelog=true;;
    -f|--force) force=true;;
    -n|--non-interactive) nonInteractive=true;;
    %*%) arg=${arg#%}; : ${installDir:=${arg%\%}};;
    ?*) commit=$arg;;
  esac
done
unset arg

get_ver() { sed -n 's/^versionCode=//p' "$@"; }

fail() {
  echo "$1" >&2
  rm -rf "$workDir"
  exit 1
}


rm -rf "$workDir"
mkdir -p "$workDir"


# Whatever is downloaded here runs as root, so the server certificate must be valid.
# There is no wget fallback, because busybox wget does not verify certificates.

! test -f /data/adb/vr25/bin/curl || {
  test -x /data/adb/vr25/bin/curl \
    || chmod -R 0755 /data/adb/vr25/bin
}

curl_=
for f in $(which curl 2>/dev/null || :) /system/bin/curl; do
  [ -x $f ] && [ ".$(head -n 1 $f 2>/dev/null | tr -d '\0')" != ".#!/system/bin/sh" ] && { curl_=$f; break; } || :
done
unset f
[ -n "$curl_" ] || fail "curl not found. Update from the root manager, or place a curl binary in /data/adb/vr25/bin/"

# static curl builds carry no CA certificates; use Android's
for d in /apex/com.android.conscrypt/cacerts /system/etc/security/cacerts; do
  [ ! -d $d ] || { for f in $d/*; do cat $f; echo; done > $workDir/ca.pem 2>/dev/null || :; }
  ! grep -q 'BEGIN CERTIFICATE' $workDir/ca.pem 2>/dev/null || break
done
unset d f

_curl() {
  if grep -q 'BEGIN CERTIFICATE' $workDir/ca.pem 2>/dev/null; then
    set -- --cacert $workDir/ca.pem "$@"
  fi
  ! $curl_ --help 2>/dev/null | grep -q '\-\-dns\-servers' || set -- --dns-servers 9.9.9.9,1.1.1.1 "$@"
  $curl_ --proto '=https' -fL --connect-timeout 20 "$@"
}


if [ -z "$commit" ]; then
  case "$(sed -n 's/^updateJson=//p' /data/adb/$domain/$id/module.prop 2>/dev/null || :)" in
    *module-beta.json) json=module-beta.json;;
    *) json=module.json;;
  esac
  _curl -sS -o $workDir/update.json $raw/dev/$json || fail "Download failed: $raw/dev/$json"
  commit=$(sed -n 's/.*"version": *"\([^"]*\)".*/\1/p' $workDir/update.json)
  [ -n "$commit" ] || fail "No version found in $raw/dev/$json"
fi

installedVersion=$(get_ver /data/adb/$domain/$id/module.prop 2>/dev/null || :)

_curl -sS -o $workDir/module.prop $raw/$commit/module.prop || fail "Download failed: $raw/$commit/module.prop"
onlineVersion=$(get_ver $workDir/module.prop)


if [ ${installedVersion:-0} -lt ${onlineVersion:-0} ] || $force; then

  ! $changelog || {
    if $nonInteractive; then
      echo $onlineVersion
      echo "https://github.com/$repo/blob/$commit/changelog.md"
      rm -rf "$workDir"
      exit 5 # update available
    else
      echo
      print_available $id $onlineVersion 2>/dev/null \
        || echo "$id $onlineVersion is available"
      print_install_prompt 2>/dev/null \
        || echo -n "- Download and install? ([enter]: yes, CTRL-C: no) "
      read REPLY
    fi
  }

  echo
  _curl --progress-bar -o $workDir/src.tar.gz https://github.com/$repo/archive/$commit.tar.gz \
    || fail "Download failed: https://github.com/$repo/archive/$commit.tar.gz"
  mkdir $workDir/src
  tar -xzf $workDir/src.tar.gz -C $workDir/src || fail "The downloaded archive is damaged"
  rm $workDir/src.tar.gz

  export installDir
  set +eu
  trap - EXIT
  ash $workDir/src/*/install.sh
  e=$?
  rm -rf "$workDir"
  exit $e

else
  rm -rf "$workDir"
  echo
  print_no_update 2>/dev/null || echo "No update available"
  exit 6
fi
