/**
 * Sortable, paginated table (TanStack Table). Below 768px rows become
 * stacked cards so lists stay usable on a phone.
 */
import {
  type ColumnDef,
  flexRender,
  getCoreRowModel,
  getPaginationRowModel,
  getSortedRowModel,
  type SortingState,
  useReactTable,
} from "@tanstack/react-table";
import { ArrowDown, ArrowUp, ChevronLeft, ChevronRight } from "lucide-react";
import { type ReactNode, useState } from "react";
import { cn } from "@/lib/utils";
import { Button } from "./button";

declare module "@tanstack/react-table" {
  interface ColumnMeta<TData, TValue> {
    /** Right-aligned mono numbers. */
    numeric?: boolean;
    /** Hide this column in the mobile card view. */
    hideOnMobile?: boolean;
    className?: string;
  }
}

export function DataTable<T>({
  columns,
  data,
  onRowClick,
  rowLabel,
  empty,
  pageSize = 25,
  initialSort = [],
  selectedId,
  getRowId,
}: {
  // biome-ignore lint/suspicious/noExplicitAny: TanStack's documented type for mixed-value columns.
  columns: ColumnDef<T, any>[];
  data: T[];
  onRowClick?: (row: T) => void;
  /** Accessible name for a clickable row, e.g. "Open anomaly on web-1". */
  rowLabel?: (row: T) => string;
  empty?: ReactNode;
  pageSize?: number;
  initialSort?: SortingState;
  selectedId?: string;
  getRowId?: (row: T) => string;
}) {
  const [sorting, setSorting] = useState<SortingState>(initialSort);
  const table = useReactTable({
    data,
    columns,
    state: { sorting },
    onSortingChange: setSorting,
    getCoreRowModel: getCoreRowModel(),
    getSortedRowModel: getSortedRowModel(),
    getPaginationRowModel: getPaginationRowModel(),
    getRowId: getRowId ? (row) => getRowId(row) : undefined,
    initialState: { pagination: { pageSize } },
  });

  if (data.length === 0) return <>{empty}</>;

  const rows = table.getRowModel().rows;
  const clickable = Boolean(onRowClick);
  const activate = (row: T) => onRowClick?.(row);

  return (
    <div>
      <div className="hidden overflow-x-auto md:block">
        <table className="w-full text-sm">
          <thead>
            {table.getHeaderGroups().map((group) => (
              <tr key={group.id} className="border-b border-border">
                {group.headers.map((header) => {
                  const meta = header.column.columnDef.meta;
                  const sorted = header.column.getIsSorted();
                  return (
                    <th
                      key={header.id}
                      scope="col"
                      aria-sort={
                        sorted === "asc"
                          ? "ascending"
                          : sorted === "desc"
                            ? "descending"
                            : undefined
                      }
                      className={cn(
                        "whitespace-nowrap px-4 py-2 text-left eyebrow font-normal",
                        meta?.numeric && "text-right",
                        meta?.className,
                      )}
                    >
                      {header.isPlaceholder ? null : header.column.getCanSort() ? (
                        <button
                          type="button"
                          onClick={header.column.getToggleSortingHandler()}
                          className={cn(
                            "inline-flex items-center gap-1 hover:text-foreground",
                            meta?.numeric && "flex-row-reverse",
                          )}
                        >
                          {flexRender(header.column.columnDef.header, header.getContext())}
                          {sorted === "asc" ? (
                            <ArrowUp className="size-3" aria-hidden />
                          ) : sorted === "desc" ? (
                            <ArrowDown className="size-3" aria-hidden />
                          ) : null}
                        </button>
                      ) : (
                        flexRender(header.column.columnDef.header, header.getContext())
                      )}
                    </th>
                  );
                })}
              </tr>
            ))}
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr
                key={row.id}
                onClick={clickable ? () => activate(row.original) : undefined}
                onKeyDown={
                  clickable
                    ? (e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          activate(row.original);
                        }
                      }
                    : undefined
                }
                tabIndex={clickable ? 0 : undefined}
                aria-label={clickable && rowLabel ? rowLabel(row.original) : undefined}
                aria-selected={selectedId ? row.id === selectedId : undefined}
                className={cn(
                  "border-b border-border last:border-0",
                  clickable && "cursor-pointer hover:bg-surface-muted/60",
                  selectedId === row.id && "bg-accent-soft/50",
                )}
              >
                {row.getVisibleCells().map((cell) => {
                  const meta = cell.column.columnDef.meta;
                  return (
                    <td
                      key={cell.id}
                      className={cn(
                        "px-4 py-[var(--row-y)] align-middle",
                        meta?.numeric && "num text-right",
                        meta?.className,
                      )}
                    >
                      {flexRender(cell.column.columnDef.cell, cell.getContext())}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <ul className="divide-y divide-border md:hidden">
        {rows.map((row) => {
          const cells = row.getVisibleCells().filter((c) => !c.column.columnDef.meta?.hideOnMobile);
          const body = (
            <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-sm">
              {cells.map((cell) => (
                <div key={cell.id} className="contents">
                  <dt className="eyebrow self-center">
                    {typeof cell.column.columnDef.header === "string"
                      ? cell.column.columnDef.header
                      : cell.column.id}
                  </dt>
                  <dd className={cn("min-w-0", cell.column.columnDef.meta?.numeric && "num")}>
                    {flexRender(cell.column.columnDef.cell, cell.getContext())}
                  </dd>
                </div>
              ))}
            </dl>
          );
          return (
            <li key={row.id}>
              {clickable ? (
                <button
                  type="button"
                  className="w-full px-4 py-3 text-left hover:bg-surface-muted/60"
                  onClick={() => activate(row.original)}
                  aria-label={rowLabel?.(row.original)}
                >
                  {body}
                </button>
              ) : (
                <div className="px-4 py-3">{body}</div>
              )}
            </li>
          );
        })}
      </ul>

      {table.getPageCount() > 1 ? (
        <div className="flex items-center justify-between border-t border-border px-4 py-2 text-xs text-muted-foreground">
          <span className="num">
            {table.getState().pagination.pageIndex * table.getState().pagination.pageSize + 1}–
            {Math.min(
              (table.getState().pagination.pageIndex + 1) * table.getState().pagination.pageSize,
              data.length,
            )}{" "}
            of {data.length}
          </span>
          <div className="flex gap-1">
            <Button
              variant="ghost"
              size="icon-sm"
              onClick={() => table.previousPage()}
              disabled={!table.getCanPreviousPage()}
              aria-label="Previous page"
            >
              <ChevronLeft />
            </Button>
            <Button
              variant="ghost"
              size="icon-sm"
              onClick={() => table.nextPage()}
              disabled={!table.getCanNextPage()}
              aria-label="Next page"
            >
              <ChevronRight />
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
