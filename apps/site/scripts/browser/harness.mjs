const createContext = (w, d) => {
  const pageErrors = [];
  w.addEventListener('error', (event) => pageErrors.push(event.message || 'Runtime error'));
  w.addEventListener('unhandledrejection', (event) => pageErrors.push(String(event.reason)));
  return {
    w,
    d,
    pageErrors,
    q: (s) => d.querySelector(s),
    qa: (s) => [...d.querySelectorAll(s)],
    until: async (fn, message, limit = 200) => {
      for (let i = 0; i < limit; i += 1) {
        if (fn()) return;
        await new Promise((r) => setTimeout(r, 50));
      }
      throw Error(typeof message === 'function' ? message() : message);
    },
    check: (value, message) => {
      if (!value) throw Error(message);
    },
    mockClipboard: (writeText) =>
      Object.defineProperty(w.navigator, 'clipboard', { configurable: true, value: { writeText } }),
  };
};

export const wrapHarness = ({ src, helpers, entry, htmlAttrs = '' }) => {
  const defs = Object.entries(helpers)
    .map(([name, fn]) => `const ${name} = ${fn.toString()};`)
    .join('\n');
  return `<!doctype html><html${htmlAttrs ? ` ${htmlAttrs}` : ''} data-fast-layout="false"><meta charset="utf-8"><style>body{margin:0}iframe{border:0;width:100vw;height:100vh}</style><img src="/hold" hidden><iframe src="${src}"></iframe><pre id="status">running</pre><script>
const createContext = ${createContext.toString()};
${defs}
const frame = document.querySelector('iframe');
let started = false;
const start = () => {
  if (started) return;
  const w = frame.contentWindow;
  const doc = frame.contentDocument;
  if (!w || !doc || doc.readyState !== 'complete' || w.location.href === 'about:blank') return;
  started = true;
  const ctx = createContext(w, doc);
  ${entry}(ctx)
    .then((summary) => {
      ctx.check(ctx.pageErrors.length === 0, 'Uncaught page errors: ' + ctx.pageErrors.join('; '));
      ctx.check(doc.documentElement.scrollWidth <= w.innerWidth + 1, 'Horizontal overflow');
      document.documentElement.dataset.result = 'passed';
      document.querySelector('#status').textContent = summary || 'passed';
    })
    .catch((error) => {
      document.documentElement.dataset.result = 'failed';
      document.querySelector('#status').textContent = error.stack;
    })
    .finally(() =>
      fetch('/done', {
        method: 'POST',
        body: JSON.stringify({
          result: document.documentElement.dataset.result || '',
          status: document.querySelector('#status').textContent,
        }),
      }),
    );
};
frame.addEventListener('load', start);
if (frame.contentDocument?.readyState === 'complete') start();
</script>`;
};
