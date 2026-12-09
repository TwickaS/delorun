---
area: Install and update
section: Fixed
---

- Each runtime archive now carries `THIRD_PARTY_LICENSES.md`, the licence text of every third-party npm package the release ships, those the browser builds embed included, and a copy of `THIRD_PARTY_NOTICES.md`. A package that publishes no licence file is given the SPDX text of its declared licence with the author its manifest names, and a release build stops if any shipped package has no text.
