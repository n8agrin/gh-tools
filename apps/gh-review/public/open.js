// GitHub links open in one tab of their own, reused by every link from every page. Put that tab in a
// Chrome split view beside gh-review and each `o` loads the PR there. The tab is found by its name,
// which needs the opener link, so no 'noopener' (the target is always github.com).
export const GITHUB_TAB = 'gh-review-github';

/** Open a GitHub link in the shared GitHub tab, from a key press or click. */
export function openLink(url) {
  window.open(url, GITHUB_TAB);
}

/** The GitHub URL a plain click on this link should send to the shared tab, or null to let the browser have it. */
export function githubTarget(e) {
  if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return null;
  const a = e.target.closest?.('a[href^="https://github.com/"]');
  return a ? a.href : null;
}

// A target="_blank" GitHub link opens a tab of its own, which Chrome puts behind a split view, so the
// click looks dead. Plain clicks go to the shared tab instead; modifier clicks still open a new tab.
export function routeGitHubLinks(root) {
  root.addEventListener('click', (e) => {
    const href = githubTarget(e);
    if (href) (e.preventDefault(), openLink(href));
  });
}
