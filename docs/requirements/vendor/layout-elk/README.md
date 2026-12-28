# ELK layout for Mermaid

The files `mermaid-layout-elk.esm.min.mjs` and `chunks/mermaid-layout-elk.esm.min/` are the unchanged `dist` files
of the npm package [@mermaid-js/layout-elk](https://www.npmjs.com/package/@mermaid-js/layout-elk) 0.2.0, the ELK
layout for Mermaid 11. StrictDoc 0.33.1 ships Mermaid 11.12.2 without it. `docs/requirements/render.sh` checks them
against `SHA256SUMS` and copies them next to the `mermaid.min.js` of the export, and `docs/requirements/mermaid-elk.js`
loads them in the browser.

Licences:

- @mermaid-js/layout-elk: MIT, `LICENSE` (copied from the package).
- elkjs 0.9.3, bundled in the render chunk: Eclipse Public License 2.0, `LICENSE-elkjs.md` (copied from the elkjs
  package). Its source is at https://github.com/kieler/elkjs.
- d3 7.9.0, bundled in the render chunk: ISC, `LICENSE-d3` (copied from the d3 package).

To change the version (for a new StrictDoc with a new Mermaid major version, use the matching layout-elk version):

1. `npm pack @mermaid-js/layout-elk@<version>` and copy `dist/mermaid-layout-elk.esm.min.mjs` and
   `dist/chunks/mermaid-layout-elk.esm.min/*.mjs` (not the `.map` files) here. Remove the old chunks.
2. Copy the licence files again if they changed, and write the new versions in this file.
3. `sha256sum mermaid-layout-elk.esm.min.mjs chunks/mermaid-layout-elk.esm.min/*.mjs > SHA256SUMS`
4. Render the pages and look at a page with a flowchart: its edges have right angles when ELK is active.
