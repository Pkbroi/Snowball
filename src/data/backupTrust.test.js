import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  readLastExport, recordLastExport, formatLastExport, formatBackupSize,
  LAST_EXPORT_KEY, __resetLastExportForTests,
} from './backupTrust.js';

describe('last export record', () => {
  let outcomeCb = null;
  beforeEach(() => {
    window.localStorage.clear();
    __resetLastExportForTests();
    outcomeCb = null;
    window.snowballDownloads = {
      onDone: (cb) => { outcomeCb = cb; return () => {}; },
    };
  });
  afterEach(() => { delete window.snowballDownloads; });

  it('records time, size and filename in localStorage and formats the line', () => {
    const rec = recordLastExport({
      size: Math.round(84.2 * 1048576),
      filename: 'snowball-backup-2026-12-28.json',
      at: new Date('2026-12-28T12:40:00'),
    });
    expect(rec.filename).toBe('snowball-backup-2026-12-28.json');
    expect(readLastExport()).toEqual(rec);
    expect(JSON.parse(window.localStorage.getItem(LAST_EXPORT_KEY)).size).toBe(rec.size);
    const line = formatLastExport(rec);
    expect(line).toMatch(/^Last export: .*28 Dec.*12:40 · 84\.2 MB$/);
  });

  it('a cancelled download restores the previous record (never claims saved)', () => {
    const first = recordLastExport({ size: 1000, filename: 'snowball-backup-2026-12-27.json' });
    outcomeCb({ filename: 'snowball-backup-2026-12-27.json', state: 'completed', path: '/tmp/a.json' });
    expect(readLastExport()).toEqual(first);

    recordLastExport({ size: 2000, filename: 'snowball-backup-2026-12-28.json' });
    expect(readLastExport().size).toBe(2000);
    outcomeCb({ filename: 'snowball-backup-2026-12-28.json', state: 'cancelled' });
    expect(readLastExport()).toEqual(first);
  });

  it('a cancelled first export leaves no record', () => {
    recordLastExport({ size: 2000, filename: 'snowball-backup-2026-12-28.json' });
    outcomeCb({ filename: 'snowball-backup-2026-12-28.json', state: 'interrupted' });
    expect(readLastExport()).toBeNull();
  });

  it('damaged records read as none; sizes format at each scale', () => {
    window.localStorage.setItem(LAST_EXPORT_KEY, '{"at":"nope","size":-1}');
    expect(readLastExport()).toBeNull();
    window.localStorage.setItem(LAST_EXPORT_KEY, 'not json');
    expect(readLastExport()).toBeNull();
    expect(formatBackupSize(940)).toBe('940 B');
    expect(formatBackupSize(812 * 1024)).toBe('812 KB');
    expect(formatBackupSize(3 * 1048576)).toBe('3.0 MB');
    expect(formatLastExport(null)).toBe('');
  });
});
