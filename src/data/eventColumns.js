/* Event column roles (2027-01-01: first/last columns deletable).
   A column's type — typed-text notes vs chart-with-detail — used
   to follow position only (first/last = notes, middle = chart),
   which is why the edge columns could not be deleted: removing
   one would silently turn the next chart column into a notes
   column and strand its detail. Now a column may carry an
   explicit `role` ('notes' | 'chart'); grids written before this
   (no role field) keep the positional reading exactly, and any
   structural change (delete/add column) stamps every column's
   effective role first, so remaining columns keep their type,
   content, heading and width whatever position they land in.
   The role rides on the column object, so backup export/import
   and grid sanitising preserve it like heading/width. */

export function colRoleOf(col, colIndex, totalCols) {
  if (col?.role === 'notes' || col?.role === 'chart') return col.role;
  return colIndex === 0 || colIndex === totalCols - 1 ? 'notes' : 'chart';
}

/** Columns with their effective role written explicitly. Other
    fields (id, w, heading, unknown/future) pass through. */
export function stampColumnRoles(cols) {
  const list = cols ?? [];
  return list.map((c, i) => ({ ...c, role: colRoleOf(c, i, list.length) }));
}

/** Why deleting this column is blocked, or null. Only the last
    remaining column is protected (an event grid needs at least
    one column to right-click); first/last delete like any other
    because the delete stamps roles, so no detail is stranded. */
export function columnDeleteBlock(cols, _rows, colId) {
  const idx = (cols ?? []).findIndex((c) => c.id === colId);
  if (idx < 0) return 'Column not found';
  if (cols.length <= 1) return 'Cannot delete the last column';
  return null;
}
