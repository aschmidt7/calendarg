# Multi-month batch generation

Batch PDF generation: month lists/ranges, whole-year default, directory
output with Spanish auto names, per-month reporting with partial failure.

## Specs

- S1: `--month 1-5` generates the five files from January to May of the
  specified `--year`.
- S2: `--month 2,3,9` generates the February, March and September files
  of the same year.
- S3: when `--month` is omitted the command generates all 12 months of
  the specified `--year`.
- S4: in batch mode `--output` is a directory and files are named
  automatically as `month-year.pdf` using Spanish lowercase month names
  (e.g. `enero-2027.pdf`), overwriting when `--force` is given.
- S5: existing files are not overwritten without `--force` in directory
  mode either (per-month skip or failure must be observable in stdout).
- S6: a failing month does not abort the run: remaining months still
  generate, each month is reported individually, and the exit code is 1
  when at least one month failed.
- S7: single-month runs keep the current behavior: `--output` accepts an
  exact file path and the no-overwrite protection stays.
- S8: month tokens are validated: duplicates collapse, order is
  normalized ascending, and invalid tokens (0, 13, non-numeric, reversed
  range like 5-2) exit 2 with a clear message.
- S9: mixed lists like `--month 1-3,7` resolve to ascending unique months.

## Tasks

- T1 (S8, S9): month argument parsing and validation + tests.
- T2 (S1-S4, S9): batch orchestration, directory output, auto naming,
  per-month report + tests.
- T3 (S5, S6): per-month overwrite protection and partial-failure
  reporting + tests.
- T4 (S1-S9): README and --help documentation.

## Log

- L1: "1. Quiero poder generar varios calendarios de distintos meses en
  una sola corrida, por ejemplo que se pueda indicar en el parametro
  --month un rango de meses o una lista separada por coma, ejemplos
  --month 1-5 genera los 5 archivos de Enero a Mayo del mismo año
  especificado y --month 2,3,9 genere los archivos del mes Febrero,
  Marzo y Septiembre del mismo año.
  2. Poder generar todos los archivos de un año completo, por ejemplo
  haciendo que el parametro --month sea opcional y en caso de no tenerlo
  que genere los 12 meses del año especificado en --year
  3. Complementario de los 2 puntos anteriores, quisiera que los nombres
  de archivos se generen solos sin tener que especificarlo, hacer que el
  parametro --output sea un path a un directorio y que los archivos se
  generen con el nombre mes-año.pdf (si el archivo ya existe que lo
  sobreescriba)"
- L2: user confirmed: Spanish lowercase auto names; overwrite requires
  --force in directory mode too; partial failures continue and are
  reported per month; --output keeps file-path compatibility for single
  month runs.
- L3: slice boundary: the feature ships as one PR (~434 lines over two
  work-unit commits: implementation+tests, docs); all nine specs covered
  by the same candidate.
