set -e
node /tmp/render2583.cjs "$1"
node /tmp/run2583.cjs "$1"
node /tmp/renderworld2583.cjs "$2"
node /tmp/run2583.cjs "$2"
