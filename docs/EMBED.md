# Putting it on a page

Everything is in one file with no dependencies: `splitbrain.js` (94 kB, about 33 kB compressed). Get it from
`npm run build` (it lands in `dist/`) or from the published page, and serve it with your own site:

```html
<script type="module" src="splitbrain.js"></script>
<split-brain></split-brain>
```

Copy the file instead of loading it from github.io, so that a change here cannot break your page.

| Attribute | |
|---|---|
| `compact` | only the cluster, five buttons and the verdict; good for a card or a dialog |
| `mode="hunt"` | start on "Switch off a safety rule" |
| `paused` | wait for the visitor to press Play |
| `theme="light"` or `"dark"` | otherwise it follows the visitor's system |
| `read-link` | open a shared run from the address bar (`#run=...`). Leave it out if your site uses the hash itself |

**Colours** come from custom properties, and the font is inherited:

```css
split-brain { --sb-ink: #111; --sb-soft: #555; --sb-line: #ddd; --sb-panel: #fff; --sb-sunk: #f5f5f5; }
```

Keep `--sb-ink` and `--sb-soft` readable on `--sb-panel` and `--sb-sunk`. If you set them for a dark page, set
`theme="dark"` as well, so that the other colours match.

**Good to know**

- Styles live in a shadow root, so neither side affects the other.
- It adapts to the width it is given, down to about 340 px. `compact` is about 800 to 830 px high, the full version about 980 px on a desktop.
- It stops working when it is scrolled out of view, and for good when it is removed. In a `<dialog>`, add it when the dialog opens.
- It does not start by itself for visitors who ask for reduced motion.
- The hunt runs in web workers made from a `blob:` URL. With a Content-Security-Policy, allow `worker-src blob:`.
- "Copy link" always gives a link to the published page, unless `read-link` is set.

Without JavaScript nothing shows, so put a picture and a link inside the element's place. `docs/preview.png` is 1200 by 630 at 1.5 times.
