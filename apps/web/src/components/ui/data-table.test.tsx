import { createColumnHelper } from "@tanstack/react-table";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { DataTable } from "./data-table";

interface Row {
  id: string;
  name: string;
  cost: number;
}

const col = createColumnHelper<Row>();
const columns = [
  col.accessor("name", { header: "Name" }),
  col.accessor("cost", { header: "Cost", meta: { numeric: true } }),
];
const rows: Row[] = [
  { id: "a", name: "alpha", cost: 3 },
  { id: "b", name: "bravo", cost: 10 },
  { id: "c", name: "charlie", cost: 1 },
];

// The desktop table and the mobile card list are both in the DOM (CSS picks one).
const table = () => screen.getByRole("table");
const bodyNames = () =>
  within(table())
    .getAllByRole("row")
    .slice(1)
    .map((r) => within(r).getAllByRole("cell")[0]!.textContent);

describe("DataTable", () => {
  it("renders the empty state when there are no rows", () => {
    render(<DataTable columns={columns} data={[]} empty={<p>Nothing here</p>} />);
    expect(screen.getByText("Nothing here")).toBeInTheDocument();
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
  });

  it("sorts by a column and reports it with aria-sort", async () => {
    const user = userEvent.setup();
    render(<DataTable columns={columns} data={rows} />);
    expect(bodyNames()).toEqual(["alpha", "bravo", "charlie"]);

    const header = within(table()).getByRole("columnheader", { name: /cost/i });
    await user.click(within(header).getByRole("button"));
    // Numbers sort descending first in TanStack Table.
    expect(header).toHaveAttribute("aria-sort", "descending");
    expect(bodyNames()).toEqual(["bravo", "alpha", "charlie"]);

    await user.click(within(header).getByRole("button"));
    expect(header).toHaveAttribute("aria-sort", "ascending");
    expect(bodyNames()).toEqual(["charlie", "alpha", "bravo"]);
  });

  it("opens a row by click or keyboard", async () => {
    const user = userEvent.setup();
    const onRowClick = vi.fn();
    render(
      <DataTable
        columns={columns}
        data={rows}
        onRowClick={onRowClick}
        rowLabel={(r) => `Open ${r.name}`}
        getRowId={(r) => r.id}
      />,
    );
    const rowEl = within(table()).getByRole("row", { name: "Open bravo" });
    await user.click(rowEl);
    expect(onRowClick).toHaveBeenLastCalledWith(rows[1]);

    within(table()).getByRole("row", { name: "Open charlie" }).focus();
    await user.keyboard("{Enter}");
    expect(onRowClick).toHaveBeenLastCalledWith(rows[2]);
  });

  it("paginates beyond the page size", async () => {
    const user = userEvent.setup();
    render(<DataTable columns={columns} data={rows} pageSize={2} />);
    expect(bodyNames()).toHaveLength(2);
    expect(screen.getByText(/1–2/)).toHaveTextContent("1–2 of 3");
    await user.click(screen.getByRole("button", { name: "Next page" }));
    expect(bodyNames()).toEqual(["charlie"]);
  });
});
