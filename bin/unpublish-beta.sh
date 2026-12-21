#!/usr/bin/env bash

PACKAGE_NAME=$1
PACKAGE_VERSION=$2
ESCAPED_VERSION=$(printf '%s' "$PACKAGE_VERSION" | sed 's/\./\\./g')
VERSIONS=$(npm view $PACKAGE_NAME versions --json | jq -r '.[]')
PRERELEASE_VERSIONS=$(echo "$VERSIONS" | grep -E "^$ESCAPED_VERSION-[a-z]+\.[0-9]+$" || echo "")

echo "$PACKAGE_NAME@$PACKAGE_VERSION"
echo "PRERELEASE_VERSIONS: $PRERELEASE_VERSIONS"

for VERSION in $PRERELEASE_VERSIONS; do
    echo "Deprecation $VERSION"
    npm deprecate $PACKAGE_NAME@$VERSION "This is a prerelease version. Why can't it be deleted?" || echo ""

    echo "Unpublishing $VERSION"
    npm unpublish $PACKAGE_NAME@$VERSION --force || echo ""
done
