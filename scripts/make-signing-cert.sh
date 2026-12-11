#!/bin/sh
# One-time setup: creates a self-signed code-signing certificate called
# "ChordGrid Local Signing" in your login keychain. package.sh signs with it so
# macOS remembers ChordGrid's permissions between builds. It never leaves this Mac.
# Uses macOS's own openssl: newer OpenSSL writes .p12 files the keychain can't read.
set -e
NAME="ChordGrid Local Signing"
if security find-identity -p codesigning | grep -q "\"$NAME\""; then
  echo "\"$NAME\" already exists."
  exit 0
fi
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
cat > "$TMP/cs.cnf" <<EOF
[req]
distinguished_name = dn
prompt = no
x509_extensions = ext
[dn]
CN = $NAME
[ext]
basicConstraints = critical,CA:false
keyUsage = critical,digitalSignature
extendedKeyUsage = critical,codeSigning
EOF
O=/usr/bin/openssl
$O req -x509 -newkey rsa:2048 -nodes -keyout "$TMP/key.pem" -out "$TMP/cert.pem" -days 3650 -config "$TMP/cs.cnf" 2>/dev/null
PASS=$($O rand -hex 12)
$O pkcs12 -export -inkey "$TMP/key.pem" -in "$TMP/cert.pem" -name "$NAME" -out "$TMP/cs.p12" -passout "pass:$PASS"
security import "$TMP/cs.p12" -k "$HOME/Library/Keychains/login.keychain-db" -P "$PASS" -T /usr/bin/codesign
echo "Created \"$NAME\"."
