'use strict';

const ts = require('typescript');

const astCache = new Map();

const getSourceAst = (file, source) => {
  const cached = astCache.get(file);
  if (cached && cached.source === source) return cached.sourceFile;
  const sourceFile = ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  astCache.set(file, { source, sourceFile });
  return sourceFile;
};

module.exports = { getSourceAst };
