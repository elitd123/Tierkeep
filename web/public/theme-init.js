// apply the saved theme before first paint to avoid a flash
try {
  const t = localStorage.getItem("tkeep-theme") === "light" ? "light" : "dark";
  document.documentElement.dataset.theme = t;
  document.documentElement.style.background =
    t === "light" ? "#f4f7fb" : "#090e16";
  document
    .querySelector('meta[name="color-scheme"]')
    .setAttribute("content", t);
} catch {
  /* Local storage may be blocked. Use the default theme. */
}
