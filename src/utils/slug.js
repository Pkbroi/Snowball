// Shared index slug (T1): the dataset menu test ids and the Playwright
// helper must slug an index name exactly the same way. The helper used
// to replace only whitespace, so an index like "S&P 500" slugged to
// "s&p-500" in tests but "s-p-500" in the app — the menu rows could
// never be found. A pure module with no dependencies, so the Node-side
// test helper can import it too.
export const idxSlug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
