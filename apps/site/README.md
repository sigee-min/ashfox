# ashfox Public Site

This workspace builds the landing page and documentation in each registered
language: `/` and `/docs/` in English, `/ko/` and `/ko/docs/` in Korean.

- Landing and interactive interface copy lives in `src/messages/<locale>.json`.
- Technical documentation is read from the repository `docs/` directory.
- The site imports no product or engine package.
- `dist/` contains the site fragment consumed by `npm run build:public`.

Documentation search includes Ashfox commands in inline code and code blocks.
For example, search for `ashfox doctor` to find the installation and CLI guides.

Each documentation code block announces its latest copy result in the page
language. Focus stays on the copy button so readers can retry after a denial.

The copied agent instruction points to the selected language’s asset workflow guide.
See [localization maintenance](../../docs/contributing/localization.md) to add a language.
Canonical and social metadata use `https://ashfox.io`.

The landing opens on Fantasy Harbor. Each scene pairs a native source with its
compiled output. Asset Studio presents the compiled showcase works from
`docs/showcase/.ashfoxworkspace`, with sprite and tile cards classified by the
compiled sprite profile. Waveforms come from the same WAV files that play in the
inspector.

In Asset Studio, Space opens or closes the focused language or View menu.
Outside interactive controls, the preview keeps its playback and fly shortcuts.

Run `npm --workspace @ashfox/site run test:browser` for interaction and responsive
checks alongside `npm run test:site` for localized pages and public links.
