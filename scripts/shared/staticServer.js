'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { mimeTypeForPath } = require('../../packages/internal-contracts');

const resolveContainedStaticFile = (rootDir, pathname) => {
  const decoded = decodeURIComponent(pathname);
  const relative = decoded.replace(/^\/+/u, '');
  const resolvedRoot = path.resolve(rootDir);
  const requested = path.resolve(resolvedRoot, relative);
  if (requested !== resolvedRoot && !requested.startsWith(`${resolvedRoot}${path.sep}`)) {
    return null;
  }
  const requestedStat = fs.statSync(requested, { throwIfNoEntry: false });
  if (requestedStat?.isFile()) return requested;
  if (requestedStat?.isDirectory()) {
    const directoryIndex = path.join(requested, 'index.html');
    if (fs.statSync(directoryIndex, { throwIfNoEntry: false })?.isFile()) {
      return directoryIndex;
    }
  }
  return undefined;
};

const parseByteRange = (rangeHeader, fileSize) => {
  const match = rangeHeader?.match(/^bytes=(\d*)-(\d*)$/u);
  if (!match) return { ranged: false, valid: true, start: 0, end: fileSize - 1 };
  const [, requestedStart, requestedEnd] = match;
  let start = 0;
  let end = fileSize - 1;
  if (!requestedStart && requestedEnd) {
    start = Math.max(0, fileSize - Number.parseInt(requestedEnd, 10));
  } else {
    start = Number.parseInt(requestedStart || '0', 10);
    if (requestedEnd) end = Number.parseInt(requestedEnd, 10);
  }
  end = Math.min(end, fileSize - 1);
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end) {
    return { ranged: true, valid: false, start: 0, end: -1 };
  }
  return { ranged: true, valid: true, start, end };
};

const sendNotFound = (request, response, pathname, { notFoundFile, onNotFound }) => {
  if (onNotFound) onNotFound(pathname);
  if (notFoundFile && fs.statSync(notFoundFile, { throwIfNoEntry: false })?.isFile()) {
    response.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
    if (request.method === 'HEAD') response.end();
    else fs.createReadStream(notFoundFile).pipe(response);
    return;
  }
  response.writeHead(404).end();
};

/** Serves a contained static file from `rootDir` with optional byte-range and 404 hooks. */
const serveStaticFile = (
  request,
  response,
  {
    rootDir,
    pathname,
    cacheControl,
    rangeRequests = false,
    traversalStatus = 403,
    notFoundFile,
    onNotFound,
  },
) => {
  let file;
  try {
    file = resolveContainedStaticFile(rootDir, pathname);
  } catch {
    file = null;
  }
  if (file === undefined) {
    sendNotFound(request, response, pathname, { notFoundFile, onNotFound });
    return;
  }
  if (!file) {
    response.writeHead(traversalStatus).end();
    return;
  }
  const contentType = mimeTypeForPath(file);
  const fileSize = fs.statSync(file).size;
  const range = rangeRequests
    ? parseByteRange(request.headers.range, fileSize)
    : { ranged: false, valid: true, start: 0, end: Math.max(0, fileSize - 1) };
  if (!range.valid) {
    response.writeHead(416, { 'Content-Range': `bytes */${fileSize}` }).end();
    return;
  }
  const length = fileSize === 0 ? 0 : range.end - range.start + 1;
  const headers = {
    ...(rangeRequests ? { 'Accept-Ranges': 'bytes' } : {}),
    ...(cacheControl ? { 'Cache-Control': cacheControl } : {}),
    'Content-Length': String(length),
    'Content-Type': contentType,
  };
  if (range.ranged) headers['Content-Range'] = `bytes ${range.start}-${range.end}/${fileSize}`;
  response.writeHead(range.ranged ? 206 : 200, headers);
  if (request.method === 'HEAD') {
    response.end();
    return;
  }
  if (fileSize === 0) {
    response.end();
    return;
  }
  fs.createReadStream(file, { start: range.start, end: range.end }).pipe(response);
};

module.exports = Object.freeze({
  resolveContainedStaticFile,
  serveStaticFile,
});
