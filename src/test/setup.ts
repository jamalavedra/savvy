import "@testing-library/jest-dom/vitest";

HTMLDialogElement.prototype.showModal = function () {
  this.setAttribute("open", "");
};
HTMLDialogElement.prototype.close = function () {
  this.removeAttribute("open");
};
Element.prototype.scrollTo = function () {};
// jsdom has no AnimationEvent, and without one React listens for webkitAnimationEnd.
window.AnimationEvent ??= Event as unknown as typeof AnimationEvent;
