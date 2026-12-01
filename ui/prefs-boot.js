// Runs before the stylesheets: applies the last choice so the page does not flash. The rest is in prefs.js.
(function () {
  var root, last;
  try {
    root = document.documentElement;
    // the default look, also when storage is missing or broken
    root.setAttribute("data-look", "calm");
  } catch (e) {
    return;
  }
  try {
    var p = JSON.parse(localStorage.getItem("scf.prefs"));
    last = p && p.v === 1 && p.last;
  } catch (e) {
    // no storage or broken data: the defaults below
  }
  last = last || {};
  if (last.theme === "light" || last.theme === "dark") root.setAttribute("data-theme", last.theme);
  if (last.density === "compact") root.setAttribute("data-density", "compact");
  if (["calm", "midnight", "friendly", "editorial", "bento"].indexOf(last.look) >= 0) root.setAttribute("data-look", last.look);
  if (last.layout === "current") return;
  // the list is LAYOUTS in prefs.js, and "hearth" its DEFAULT_LAYOUT (tests/ui-layout-prefs.test.ts keeps them equal)
  var known = ["hearth", "launchpad", "storyboard", "workbench", "studio", "fieldnotes", "signal", "playroom", "concierge", "atlas"];
  root.setAttribute("data-layout", known.indexOf(last.layout) >= 0 ? last.layout : "hearth");
  if (last.layoutLook !== "saved") root.setAttribute("data-look", "layout");
})();
