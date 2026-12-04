'use strict';

const { register } = require('ts-node');

register({
  transpileOnly: true,
  compilerOptions: { module: 'CommonJS', moduleResolution: 'Node' },
});

const {
  encodeRgbaBufferPng,
  openAssetProject,
  readWorkspaceFile,
  writeWorkspaceFile,
} = require('../../../packages/engine-core/src');
const {
  BUILD_CAPTURE_FPS,
  createBuildCapturePlan,
} = require('@ashfox/render-core/capture/buildCaptureTimeline');
const {
  GIF_CAPTURE_HEIGHT,
  GIF_CAPTURE_WIDTH,
} = require('@ashfox/render-core/capture/gifCaptureSurface');

module.exports = Object.freeze({
  BUILD_CAPTURE_FPS,
  GIF_CAPTURE_HEIGHT,
  GIF_CAPTURE_WIDTH,
  createBuildCapturePlan,
  encodeRgbaBufferPng,
  openAssetProject,
  readWorkspaceFile,
  writeWorkspaceFile,
});
