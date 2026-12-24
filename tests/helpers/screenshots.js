// Round 17 test-debt: screenshots used to hardcode one machine's
// /home/.../your_files path, so the suite only ran there. They now
// land in test-results/screenshots (gitignored) unless
// SNOWBALL_SCREENSHOT_DIR points elsewhere (e.g. a review folder).
import fs from 'node:fs';

export const OUT = process.env.SNOWBALL_SCREENSHOT_DIR || 'test-results/screenshots';
fs.mkdirSync(OUT, { recursive: true });
