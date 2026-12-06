'use strict';

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { serveStaticFile } = require('../shared/staticServer');

const publicRoot = path.resolve(__dirname, '../..', 'dist', 'public');
const port = Number.parseInt(process.env.PORT ?? '4173', 10);
const host = '127.0.0.1';

if (!fs.statSync(publicRoot, { throwIfNoEntry: false })?.isDirectory()) {
  throw new Error('Run npm run build:public before previewing.');
}

const handleRequest = (request, response) => {
  const url = new URL(request.url ?? '/', `http://${host}:${port}`);
  if (url.pathname === '/home' || url.pathname === '/home/') {
    response.writeHead(301, { Location: '/' });
    response.end();
    return;
  }
  if (url.pathname === '/docs') {
    response.writeHead(301, { Location: `${url.pathname}/` });
    response.end();
    return;
  }
  serveStaticFile(request, response, {
    rootDir: publicRoot,
    pathname: url.pathname,
    cacheControl: 'no-store',
    rangeRequests: true,
    traversalStatus: 400,
    notFoundFile: path.join(publicRoot, '404.html'),
  });
};

const server = http.createServer(handleRequest).listen(port, host, () => {
  console.log(`ashfox preview: http://${host}:${server.address().port}/`);
});
