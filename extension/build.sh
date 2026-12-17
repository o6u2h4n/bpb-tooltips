#!/bin/sh
# Builds the zip to upload to Twitch. Usage: ./build.sh https://bpb-helper.<your-subdomain>.workers.dev
set -e
here=$(cd "$(dirname "$0")" && pwd)
shared="$here/../helper/web"
out="$here/dist"
ebs="${1:-https://bpb-helper.YOUR-SUBDOMAIN.workers.dev}"
case "$ebs" in https://*) ;; *) echo "backend address must start with https://" >&2; exit 1 ;; esac
rm -rf "$out/files" && mkdir -p "$out/files"
cp "$here/src/"*.html "$here/src/"*.css "$here/src/twitch-host.js" "$here/src/config.js" "$out/files/"
cp "$shared/overlay.js" "$shared/overlay.css" "$shared/data.js" "$shared/wikitext.js" "$out/files/"
printf "// The address of your Cloudflare Worker (the extension's backend).\nwindow.BPB_EBS = '%s';\n" "${ebs%/}" > "$out/files/ebs.js"
rm -f "$out/bpb-tooltips-twitch.zip"
(cd "$out/files" && zip -q -X -r "../bpb-tooltips-twitch.zip" .)
echo "Built $out/bpb-tooltips-twitch.zip for $ebs"
