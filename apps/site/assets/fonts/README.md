# Site fonts

Subsets of Pretendard Variable 1.309, JetBrains Mono 2.211 and Galmuri11 2.403. `fonts.css` maps
them by unicode-range, so a page fetches only the files its text needs. The license is served at
`/fonts/OFL.txt`; it reserves the name Pretendard, so the changed font is called Ashfox Sans.

| File                                  | Holds                                                            |
| ------------------------------------- | ---------------------------------------------------------------- |
| `ashfox-sans-latin`                   | Latin, punctuation, arrows                                       |
| `ashfox-sans-hangul`                  | every syllable in the Korean messages, docs and showcase         |
| `ashfox-sans-hangul-rest`             | the other KS X 1001 syllables, fetched only when a page uses one |
| `jetbrains-mono`                      | the Latin set, for code                                          |
| `galmuri11-latin`, `galmuri11-hangul` | the same sets, for short labels about a world                    |

New Korean text works without a rebuild. To rebuild, run this from the repository root in a Python
environment with `fonttools==4.60.2` and `brotli`, with the three original files in `fonts/`. It
prints the unicode-range of `ashfox-sans-hangul` for `fonts.css`.

```python
from pathlib import Path
from fontTools.subset import Options, Subsetter
from fontTools.ttLib import TTFont
from fontTools.varLib.instancer import instantiateVariableFont

OUT = Path('apps/site/assets/fonts')
LATIN = [*range(0x20, 0x7F), *range(0xA0, 0x100), *range(0x2010, 0x2028), 0x2030, 0x2032, 0x2033,
         0x2039, 0x203A, 0x20AC, 0x2122, *range(0x2190, 0x219A), 0x2212, 0x2248, 0x2260, 0x2264,
         0x2265, 0x2318, 0x2713]
TEXT = [Path('apps/site/src/messages/ko.json'), Path('docs/locales.json'),
        *Path('apps/site/src').rglob('*.*js'), *Path('docs/translations/ko').rglob('*.md'),
        *Path('docs/showcase').rglob('*.ashfox*'), *Path('scripts/landing').rglob('*.js')]
used = {ord(c) for f in TEXT if f.is_file() for c in f.read_text() if '가' <= c <= '힣'}
ks = {ord(bytes([a, b]).decode('euc-kr')) for a in range(0xB0, 0xC9) for b in range(0xA1, 0xFF)}
hangul = [*range(0x3000, 0x3020), *range(0x3131, 0x3164), *sorted(used)]

def build(source, name, codepoints, features, weights=None, family=None):
    font = TTFont(f'fonts/{source}')
    options = Options(layout_features=features, hinting=False, name_IDs=[0, 1, 2, 3, 4, 5, 6, 13, 14])
    options.drop_tables += ['STAT']
    subsetter = Subsetter(options)
    subsetter.populate(unicodes=codepoints)
    subsetter.subset(font)
    if weights:
        font = instantiateVariableFont(font, {'wght': weights})
    for record in font['name'].names if family else []:
        if record.nameID in (1, 3, 4, 6):
            record.string = family.replace(' ', '') if record.nameID == 6 else family
    font.flavor = 'woff2'
    font.save(OUT / f'{name}.woff2')

SANS = ('PretendardVariable.woff2', (400, 760), 'Ashfox Sans')
for name, codepoints, features in [('latin', LATIN, ['kern', 'ccmp', 'calt', 'tnum', 'mark']),
                                   ('hangul', hangul, ['ccmp']),
                                   ('hangul-rest', sorted(ks - used), ['ccmp'])]:
    build(SANS[0], f'ashfox-sans-{name}', codepoints, features, *SANS[1:])
build('jetbrains-mono-latin-wght-normal.woff2', 'jetbrains-mono', LATIN, ['ccmp'], (400, 700))
build('Galmuri11.woff2', 'galmuri11-latin', LATIN, ['ccmp'])
build('Galmuri11.woff2', 'galmuri11-hangul', sorted(used), ['ccmp'])
print('U+3000-301F, U+3131-3163, ' + ', '.join(f'U+{c:X}' for c in sorted(used)))
```
