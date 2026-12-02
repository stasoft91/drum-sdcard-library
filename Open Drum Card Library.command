#!/bin/zsh
cd -- "${0:A:h}" || exit 1
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
if ! command -v node >/dev/null; then
  print "Install Node.js 24 or newer, then reopen this launcher."
  read
  exit 1
fi
node server/index.ts
