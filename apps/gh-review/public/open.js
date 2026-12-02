// GitHub links open in one tab of their own, reused by every link from every page. Put that tab in a
// Chrome split view beside gh-review and each `o` loads the PR there. The tab is found by its name,
// which needs the opener link, so no 'noopener' (the target is always github.com).
export const GITHUB_TAB = 'gh-review-github';

/** Open a GitHub link in the shared GitHub tab, from a key press or click. */
export function openLink(url) {
  window.open(url, GITHUB_TAB);
}
