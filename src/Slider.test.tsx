import { render, screen } from "@testing-library/react";
import { expect, it } from "vitest";
import { Slider } from "./Slider";

it("fills the rail within its bounds, including a zero-length recording", () => {
  const { rerender } = render(
    <Slider aria-label="Position" min={0} max={10} value={5} readOnly />,
  );
  const slider = screen.getByRole("slider", { name: "Position" });
  expect(slider.style.backgroundImage).toContain("50%");
  rerender(
    <Slider aria-label="Position" min={0} max={10} value={20} readOnly />,
  );
  expect(slider.style.backgroundImage).toContain("100%");
  rerender(<Slider aria-label="Position" min={0} max={0} value={0} readOnly />);
  expect(slider.style.backgroundImage).toContain("0%");
  expect(slider.style.backgroundImage).not.toMatch(/NaN|Infinity/);
});
