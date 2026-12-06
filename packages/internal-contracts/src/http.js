'use strict';

const escapeHtml = (value) =>
  String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');

const MIME_BY_EXT = Object.freeze({
  '.ashfox': 'text/plain; charset=utf-8',
  '.bin': 'application/octet-stream',
  '.cs': 'text/plain; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.gd': 'text/plain; charset=utf-8',
  '.gif': 'image/gif',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.mp4': 'video/mp4',
  '.ogg': 'audio/ogg',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.tgz': 'application/gzip',
  '.ts': 'text/typescript; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.wav': 'audio/wav',
  '.webp': 'image/webp',
  '.zip': 'application/zip',
});

const mimeTypeForPath = (filePath) => {
  const clean = String(filePath ?? '').split(/[?#]/u)[0];
  const slash = Math.max(clean.lastIndexOf('/'), clean.lastIndexOf('\\'));
  const base = slash >= 0 ? clean.slice(slash + 1) : clean;
  const dot = base.lastIndexOf('.');
  const ext = dot >= 0 ? base.slice(dot).toLowerCase() : '';
  return (
    (ext && Object.hasOwn(MIME_BY_EXT, ext) ? MIME_BY_EXT[ext] : undefined) ||
    'application/octet-stream'
  );
};

module.exports = {
  MIME_BY_EXT,
  escapeHtml,
  mimeTypeForPath,
};
