import type { FormEvent } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { Alert, Button } from "./ui";

it("keeps ordinary actions out of form submission and allows an explicit submit", () => {
  const submit = vi.fn((event: FormEvent) => event.preventDefault());
  render(
    <form onSubmit={submit}>
      <Button>Inspect</Button>
      <Button type="submit">Search</Button>
    </form>,
  );
  fireEvent.click(screen.getByRole("button", { name: "Inspect" }));
  expect(submit).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Search" }));
  expect(submit).toHaveBeenCalledOnce();
});

it("announces errors and progress with their intended urgency", () => {
  render(
    <>
      <Alert>Could not connect</Alert>
      <Alert variant="info">Searching</Alert>
      <Alert variant="warning" role="status">
        Two minutes remain
      </Alert>
    </>,
  );
  expect(screen.getByRole("alert")).toHaveTextContent("Could not connect");
  expect(
    screen.getAllByRole("status").map((status) => status.textContent),
  ).toEqual(["Searching", "Two minutes remain"]);
});
