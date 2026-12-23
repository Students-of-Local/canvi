# Data

Use Data to explore an existing table. Run `canvi new data --title "Orders"`,
put the table in `project/data.json` and run `canvi publish FOLDER --id ID`
from outside the folder containing `project/`. Read `canvi get ID` before
replacing a table someone else may have updated.

Use an array of flat records. Columns appear in the order their keys first
appear. Missing keys and nulls display as blanks.

```json
[
  {"Order":"0012","Warehouse":"Dock A","Units":18},
  {"Order":"0013","Warehouse":"Depot B","Units":7}
]
```

An array of rows with the header first works too. The browser stores CSV
and JSON imports in this shape, preserving CSV fields as strings.

```json
[["Order","Warehouse","Units"],["0012","Dock A","18"],["0013","Depot B","7"]]
```

- Use UTF-8, unique nonempty column names up to 256 characters, and at least
  one row. CSV uses commas and double quotes. Double a quote inside a field.
  Give each row the same number of fields.
- Use strings up to 16,384 characters, booleans, nulls or finite numbers.
  Quote long identifiers and integers beyond the JavaScript safe integer range.
- The input and stored table each fit in 8 MiB. Limit the table to 50,000
  rows, 100 columns and 500,000 cells, including blanks.
- Pick a column to see its distribution or most common values. Numeric
  summaries use decimal values within the safe integer magnitude and skip
  blanks. Select a column header to sort. Search and sorting are local.
- Export CSV includes all matching rows in display order. Formula-like text
  gets a leading apostrophe on export. Editors can replace the data with a
  new version. Viewers can explore and export.
