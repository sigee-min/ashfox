# Publishing Ashfox documentation

For contributors maintaining the Ashfox documentation site, generated examples and
shared-link previews. For building assets with Ashfox, see the [user guides](../README.md).


Public user pages are selected exclusively by `docs/public.json`. Keep repository
setup, build ownership and contributor commands in this directory or CONTRIBUTING.
User guides use the installed local command `npx --no-install ashfox`.

The first rendered H1 in each language supplies the plain-text title for the browser
tab, navigation and search. Inline formatting stays visible in the article. If the
first H1 is missing or has no text, the title is the source filename without `.md`.

Search excerpts, page metadata and social previews share a description from the
first eligible paragraph in each language. Link labels and inline code contribute
their visible text, including punctuation in names such as `KHR_materials_unlit`.

The site build runs `scripts/docs/build.js` to package the self-contained CLI and
complete starter/project/client/game downloads, and runs `scripts/landing/build.js` to
compile showcase sources and emit site-only specimen SVGs and Open Graph social cards at
build time without committing generated binaries into Git.

Run `npm run test:site`, `node scripts/docs/test.js`, and `npm run build:public`. The
public web-game example is tested from its downloadable ZIP, not from private packages.

To build a CLI package alone: `npm run build:cli`, then
`npm pack --workspace @ashfox/cli --pack-destination /path/to/packages`.

The landing's GLB viewer is maintained in `scripts/landing/viewer.js`.
`scripts/landing/build.js` compiles showcase GLBs, PNGs, and WAV samples from `.ashfox`
sources at build time and bundles the viewer.
The site consumes build-time generated assets and does not import engine or renderer packages.
Run the site browser test for desktop, mobile, reduced motion and load-failure
fallback behavior. Public controls use user-facing actions rather than variant IDs.

The [landing script](../../apps/site/src/landing.js) switches the time of day and the
workbench, and opens one 3D view at a time on request. The page shows still pictures until
then; `apps/site/scripts/captureLanding.mjs` takes them with the public CLI.
Content remains visible without animation, and reduced motion skips decorative motion.

## Languages

See [documentation localization](localization.md) for the locale registry, translation
revision workflow, shared code examples, fallback behavior and verification.
