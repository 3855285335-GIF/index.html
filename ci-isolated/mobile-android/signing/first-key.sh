#!/usr/bin/env bash
# 在仓库外的私人目录生成一次；现有身份永远不会被覆盖。
set -euo pipefail
umask 077
dest=${1:?需要新建的私人目录路径}
mkdir -m 700 -- "$dest"
openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:3072 -out "$dest/identity.pem" 2>/dev/null
openssl req -new -x509 -sha256 -key "$dest/identity.pem" -days 10950 \
  -subj '/CN=Chatter Android/' -out "$dest/public.pem"
cat "$dest/public.pem" >> "$dest/identity.pem"
openssl x509 -in "$dest/public.pem" -noout -sha256 -fingerprint
