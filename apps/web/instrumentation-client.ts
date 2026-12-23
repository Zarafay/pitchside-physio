// Next calls this inside the navigation transition for links, router actions
// and history traversal, even before a cold route's loading UI is available.
export function onRouterTransitionStart() {
  window.dispatchEvent(new Event("pitchside:navigate"));
}
