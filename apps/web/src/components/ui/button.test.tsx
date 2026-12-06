import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Button } from "./button";

describe("Button", () => {
  it("renders as its child element with asChild", () => {
    render(
      <Button asChild variant="outline">
        <a href="/what-if">
          <svg aria-hidden /> Model it
        </a>
      </Button>,
    );
    const link = screen.getByRole("link", { name: "Model it" });
    expect(link).toHaveAttribute("href", "/what-if");
    expect(link.className).toContain("border");
  });

  it("disables itself and shows a spinner while loading", () => {
    render(<Button loading>Save</Button>);
    const button = screen.getByRole("button", { name: "Save" });
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute("aria-busy", "true");
  });
});
