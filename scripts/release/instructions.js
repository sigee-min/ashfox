'use strict';

// Shared first-run copy for pinned documentation and newly built releases.
const commands = (lines) => '```sh\n' + lines.join('\n') + '\n```';
const instructions = ({ cli, starter, onboarding, grouped = false, tag }) => ({
  direct: tag
    ? 'For a separate private installation, run `npx --no-install ashfox install-direct --version ' +
      tag +
      '` with a trusted CLI supporting direct installs. Use `node ~/.ashfox-direct/ashfox.cjs upgrade --check` to compare versions. Omit `--check` to upgrade. Keep using npm for project dependencies.'
    : '',
  install: commands([
    `npm install --save-dev ${cli}`,
    `npx --no-install ashfox ${onboarding ? '--version' : 'doctor --json'}`,
  ]),
  start: onboarding
    ? 'Create the bundled starter offline and build your first item:\n\n' +
      commands([
        'npx --no-install ashfox init assets',
        `npx --no-install ashfox build assets/${grouped ? 'assets/sprites/' : ''}wayfinder_dial.ashfox --json`,
      ])
    : `Download and extract the [starter assets](${starter}), then run the install\ncommand above inside that folder:\n\n` +
      commands(['npx --no-install ashfox build assets/sprites/wayfinder_dial.ashfox --json']),
  check: onboarding
    ? 'The second command prints the installed product version. Run\n`npx --no-install ashfox doctor` to check optional Chrome support.'
    : 'The second command prints `ok: true` and the supported commands.',
  offline: commands([
    'npm install --offline --save-dev ./tools/ashfox-cli.tgz',
    `npx --no-install ashfox ${onboarding ? '--version' : 'doctor --json'}`,
  ]),
  availability: onboarding
    ? 'The stable CLI includes help, version, environment checks and offline starter creation.'
    : '`--help`, `--version`, `doctor` and `init` are available in development builds.\nThe published 1.0.0 package uses the starter ZIP workflow in the installation guide.',
});

module.exports = { instructions };
