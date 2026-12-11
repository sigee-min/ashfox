'use strict';

// The release repository is source-owned; a fork's CI environment cannot redirect it.
const repository = 'sigee-hub/ashfox';
const repositoryUrl = `https://github.com/${repository}`;
const assetUrl = (tag, name) => `${repositoryUrl}/releases/download/${tag}/${name}`;

module.exports = Object.freeze({ repository, repositoryUrl, assetUrl });
