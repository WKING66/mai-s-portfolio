#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"
bash -n mai
bash mai --help >/dev/null
fixture=$(mktemp -d)
trap 'rm -- "$fixture/mai"; rmdir -- "$fixture"' EXIT
ln -s "$PWD/mai" "$fixture/mai"
bash "$fixture/mai" --help >/dev/null
python3 -m unittest -v test_operations.OperationTest
