'use strict';

const SKILL_INSTALL_TARGETS = Object.freeze(
  [
    {
      client: 'agent-skills',
      project: '.agents/skills/ashfox',
      user: '~/.agents/skills/ashfox',
    },
    {
      client: 'claude-code',
      project: '.claude/skills/ashfox',
      user: '~/.claude/skills/ashfox',
    },
    {
      client: 'cursor',
      project: '.cursor/skills/ashfox',
      user: '~/.cursor/skills/ashfox',
    },
    {
      client: 'github-copilot',
      project: '.github/skills/ashfox',
      user: '~/.copilot/skills/ashfox',
    },
    {
      client: 'gemini-cli',
      project: '.gemini/skills/ashfox',
      user: '~/.gemini/skills/ashfox',
    },
    {
      client: 'codex',
      project: '.codex/skills/ashfox',
      user: '~/.codex/skills/ashfox',
    },
  ].map((entry) => Object.freeze(entry)),
);

module.exports = {
  SKILL_INSTALL_TARGETS,
};
