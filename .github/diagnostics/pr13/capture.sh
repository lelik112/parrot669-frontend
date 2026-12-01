#!/bin/bash
set -euo pipefail
# Run only after exact approval, in a dedicated throwaway checkout with dependencies already installed.
source_sha=4747a2cec76607d29612933ced8e3c77432d9bee
spec=tests/e2e/host-period-editor.spec.cjs
test "$(git rev-parse HEAD)" = "$source_sha"
test -z "$(git status --porcelain --untracked-files=no)"
. /etc/os-release
test "$ID:$VERSION_ID" = ubuntu:24.04
node -e 'if(!process.version.startsWith("v22.") || require("@playwright/test/package.json").version!=="1.63.0")process.exit(2)'
: "${RUNNER_TEMP:?dedicated runner required}"
run=$(mktemp -d "$RUNNER_TEMP/pr13-capture.XXXXXXXX")
export SNAPSHOT_SCRATCH="$run"
cfg=$(mktemp "$PWD/.pr13-capture.XXXXXXXX.cjs")
trap 'rm -f -- "$cfg"' EXIT
cat > "$cfg" <<'CFG'
const path=require('node:path');
const base=require('./playwright.config.cjs');
const out=process.env.SNAPSHOT_SCRATCH;
module.exports={...base,workers:1,retries:0,globalTimeout:180000,
  snapshotPathTemplate:path.join(out,'candidates','{projectName}','{arg}{ext}'),
  outputDir:path.join(out,'playwright-output'),
  use:{...base.use,trace:'off',screenshot:'off',video:'off'},
  reporter:[['line'],['json',{outputFile:path.join(out,'result.json')}],['junit',{outputFile:path.join(out,'junit.xml')}]]
};
CFG
base=(node_modules/.bin/playwright test "$spec" "--config=$cfg" --grep 'workspace disclosure/editor geometry 1280/en$')
for name in chromium-desktop webkit-desktop mobile-emulation; do base+=("--project=$name"); done
"${base[@]}" --list --reporter=json > "$run/list.json"
python3 - "$run/list.json" <<'PY'
import json,sys
from collections import Counter
def tests(suites):
    for s in suites:
        yield from tests(s.get('suites', []))
        for spec in s.get('specs', []):
            for t in spec['tests']:
                yield (spec['title'],t['projectName'])
want=Counter(('workspace disclosure/editor geometry 1280/en',p) for p in ('chromium-desktop','webkit-desktop','mobile-emulation'))
with open(sys.argv[1]) as f:
    assert Counter(tests(json.load(f)['suites'])) == want
PY
{
  printf 'source=%s\nrunner_image=%s\n' "$source_sha" "${ImageVersion:-unknown}"
  node --version
  fc-match sans-serif
  sha256sum "$spec" playwright.config.cjs package-lock.json
} > "$run/manifest.txt"
rc=0
test ! -e "$run/candidates"
"${base[@]}" --update-snapshots=changed || rc=$?
if test "$rc" = 0; then
  for profile in chromium-desktop webkit-desktop mobile-emulation; do
    test -s "$run/candidates/$profile/host-s4-1280-en.png"
  done
  test "$(find "$run/candidates" -type f | wc -l)" = 3
fi
test -z "$(git status --porcelain --untracked-files=no)"
printf 'exit=%s\n' "$rc" >> "$run/manifest.txt"
printf 'Candidate output: %s\n' "$run"
exit "$rc"
