# Changelog

All notable Calendarg changes are documented here.

## [1.1.0](https://github.com/aschmidt7/calendarg/compare/v1.0.0...v1.1.0) (2026-12-18)


### Features

* multi-month batch generation with directory output ([#37](https://github.com/aschmidt7/calendarg/issues/37)) ([b6ac68c](https://github.com/aschmidt7/calendarg/commit/b6ac68c357f237f056eb5c172f7fbf8e4b8199a7))

## [1.0.0] - 2026-12-18


### Features

* future-year holiday fallback and TTL-based coverage refresh ([#22](https://github.com/aschmidt7/calendarg/issues/22)) ([8978484](https://github.com/aschmidt7/calendarg/commit/89784843070d04dd7fcc916d2c495d453c7cff3a))
* **product:** add local monthly calendar generator ([5818d63](https://github.com/aschmidt7/calendarg/commit/5818d63efe8a6ef37cec15b705bec6b51d72a71a))
* release Calendarg v0.1.0 product baseline ([9107b4e](https://github.com/aschmidt7/calendarg/commit/9107b4e2eedeb926f63781b9b6a206804f68df60))

## [Unreleased]

### Added

- Primary moon phases (new, first quarter, full, last quarter) computed by a
  pure local astronomical calculation (Meeus chapter 49) in Argentine official
  time (fixed UTC-3), marked with a classic black-and-white glyph in the
  day-number band of each cell.
- Moon-phase regression fixtures against Servicio de Hidrografía Naval
  official tables for 2024–2026.

## [0.1.0] - 2026-09-27

### Added

- Local-first monthly A4 calendar generation.
- One vertical Spanish Monday-first template.
- Argentine national holiday support for `inamovible` and `trasladable` records.
- Local JSON holiday coverage with ArgentinaDatos fallback.
- Offline degraded generation with explicit unverified-holiday diagnostics.
- Protected writable regions optimized for handwriting.
- Restricted SVG and `rsvg-convert` PDF rendering.
- Local `npm run generate` command.
- Real local rsvg/Poppler integration tests.
- Printer-scoped calibration evidence for HP LaserJet 1020.

### Scope limitations

- The 10 mm safe area is experimental and validated only for the documented printer configuration.
- Moon phases, additional templates, editing, cloud services, and backend features are deferred.
- ArgentinaDatos is a non-official optional fallback; local coverage remains the primary source.
