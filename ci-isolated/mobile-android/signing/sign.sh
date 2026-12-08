#!/usr/bin/env bash
# 在有签名身份的机器上签名。身份由文件传入，日志只显示公开证书。
set -euo pipefail
umask 077
identity=${1:?需要签名身份文件}
unsigned=${2:?需要待签安装包}
out=${3:?需要输出文件名}
signer=${APKSIGNER:-apksigner}
work=$(mktemp -d)
cleanup() { rm -r -- "$work"; }
trap cleanup EXIT
openssl pkcs8 -topk8 -inform PEM -outform DER -nocrypt -in "$identity" -out "$work/key.der"
openssl x509 -in "$identity" -out "$work/cert.pem"
"$signer" sign --key "$work/key.der" --cert "$work/cert.pem" \
  --v1-signing-enabled false --v2-signing-enabled true --v3-signing-enabled true \
  --alignment-preserved true --v4-signing-enabled false --out "$out" "$unsigned"
"$signer" verify --verbose --print-certs "$out"
