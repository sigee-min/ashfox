set -eu
d=$(cd "$(dirname "$0")" && pwd)
mkdir -p "$d/$1"
npm run build:cli
for m in tideline_heron climbing_gecko gliding_ray orchard_automaton stride horse; do
 case "$m" in
 stride|horse) f="$d/$m.ashfox" ;;
 *) f="docs/showcase/assets/models/$m.ashfox" ;;
 esac
 for l in modern_daylight golden_hour; do
 node_modules/.bin/ashfox render "$f" --view portrait --look "$l" --output "$d/$1/$m-$l.png"
 done
done
