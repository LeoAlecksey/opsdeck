export type SidebarMode = "compact" | "expanded" | "auto";
const KEY = "opsdeck.sidebar.mode";

function read(): SidebarMode {
  try {
    const value = localStorage.getItem(KEY);
    if (value === "expanded" || value === "auto") return value;
  } catch { /* storage unavailable */ }
  return "compact";
}

let selected = read();
export const sidebarMode = () => selected;
function apply() {
  document.documentElement.dataset.sidebarMode = selected;
  window.dispatchEvent(new Event("sidebar-mode-changed"));
}
export function setSidebarMode(value: SidebarMode) {
  selected = value;
  try { localStorage.setItem(KEY, value); } catch { /* keep this window's choice */ }
  apply();
}
apply();
window.addEventListener("storage", (e) => {
  if (e.key === KEY || e.key === null) { selected = read(); apply(); }
});
