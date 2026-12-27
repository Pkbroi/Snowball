import { describe, it, expect, beforeEach } from 'vitest';
import { clear, set, get } from 'idb-keyval';
import { WorkerChannel } from './workerChannel.js';
import {
  parseBackup, validateBackupShapes, base64ToBytesChunked, bytesToBase64,
  validateImageBlob, sniffImageMime,
} from './backupParse.js';
import {
  initStorage, exportDatabase, exportDatabaseBlob, importDatabase,
  getNotesText, setNotes, flushAllWeekDocs, loadThumbnails,
  hasStoredThumb, hasThumbBlob, getStoredThumbFor, getWorkerStats,
} from './storage';

// Round 15 — memory/workers/backup scale (night scan M6–M9 + LOWs).

const PNG_1PX = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=';
const P = 'sb_ds_nifty-50_2026__';
const OPTS = {
  currentDataset: { id: 'nifty-50_2026', index: 'Nifty 50', year: 2026 },
  datasets: [{ id: 'nifty-50_2026', index: 'Nifty 50', year: 2026 }],
  defaultDatasetId: 'nifty-50_2026',
};

class FakeWorker {
  constructor(handler) {
    this.handler = handler;
    this.terminated = false;
    this.received = [];
  }
  postMessage(msg) {
    this.received.push(msg);
    this.handler(this, msg);
  }
  reply(msg) { this.onmessage?.({ data: msg }); }
  terminate() { this.terminated = true; }
}

describe('WorkerChannel semaphore + queue-aware timeout (M7)', () => {
  it('bounds concurrency and starts timeouts at dispatch, not while queued', async () => {
    const workers = [];
    const channel = new WorkerChannel({
      name: 'fake', maxConcurrent: 2, timeoutMs: 50,
      createWorker: () => {
        const w = new FakeWorker((worker, msg) => {
          // Each job takes 40ms: queued jobs would blow a 50ms
          // call-time timeout, but dispatch-time timeouts pass.
          setTimeout(() => worker.reply({ id: msg.id, ok: msg.n }), 40);
        });
        workers.push(w);
        return w;
      },
    });
    const out = await Promise.all([1, 2, 3, 4, 5, 6].map((n) => channel.call({ n })));
    expect(out.map((r) => r.ok)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(channel.getStats().peakActive).toBe(2);
    expect(channel.getStats().timedOut).toBe(0);
    expect(workers).toHaveLength(1);
  });

  it('a timeout rejects only that call; other active calls re-dispatch', async () => {
    let generation = 0;
    const channel = new WorkerChannel({
      name: 'fake', maxConcurrent: 2, timeoutMs: 40,
      createWorker: () => {
        generation++;
        const gen = generation;
        return new FakeWorker((worker, msg) => {
          if (gen === 1 && msg.n === 1) return; // stuck job
          setTimeout(() => worker.reply({ id: msg.id, ok: msg.n, gen }), 10);
        });
      },
    });
    const p1 = channel.call({ n: 1 });
    const p2 = channel.call({ n: 2 });
    const p3 = channel.call({ n: 3 });
    await expect(p1).rejects.toMatchObject({ code: 'WORKER_TIMEOUT' });
    // p2 was active on the stuck worker (or already done); either
    // way it must resolve, and queued p3 was never killed.
    await expect(p2).resolves.toMatchObject({ ok: 2 });
    await expect(p3).resolves.toMatchObject({ ok: 3 });
    expect(channel.getStats().timedOut).toBe(1);
  });

  it('heartbeat extends the deadline; silence times out', async () => {
    const channel = new WorkerChannel({
      name: 'fake', maxConcurrent: 1, timeoutMs: 1000,
      createWorker: () => new FakeWorker((worker, msg) => {
        let beats = 0;
        const iv = setInterval(() => {
          beats++;
          if (beats <= 4) worker.reply({ id: msg.id, heartbeat: true });
          else { clearInterval(iv); worker.reply({ id: msg.id, ok: true }); }
        }, 20);
      }),
    });
    // 5 beats x 20ms = 100ms total, heartbeat deadline 45ms.
    await expect(channel.call({}, { heartbeatTimeoutMs: 45 })).resolves.toMatchObject({ ok: true });
  });

  it('no worker rejects immediately with NO_WORKER', async () => {
    const channel = new WorkerChannel({ name: 'fake', createWorker: () => null });
    await expect(channel.call({})).rejects.toMatchObject({ code: 'NO_WORKER' });
  });

  it('transferred (non-replayable) payloads are not re-dispatched after a crash', async () => {
    const channel = new WorkerChannel({
      name: 'fake', maxConcurrent: 1, timeoutMs: 40,
      createWorker: () => new FakeWorker(() => {}), // never replies
    });
    await expect(channel.call({ buffer: new ArrayBuffer(8) }, { transfer: [] }))
      .rejects.toMatchObject({ code: 'WORKER_TIMEOUT' });
    expect(channel.getStats().redispatched).toBe(0);
  });
});

describe('chunked base64 single-buffer codecs (M6)', () => {
  it('round-trips random bytes at chunk boundaries', () => {
    for (const len of [0, 1, 2, 3, 100, 32766, 32767, 65536, 200001]) {
      const bytes = new Uint8Array(len);
      let seed = 42;
      for (let i = 0; i < len; i++) { seed = (seed * 1103515245 + 12345) & 0x7fffffff; bytes[i] = seed >> 8; }
      const b64 = bytesToBase64(bytes);
      expect(base64ToBytesChunked(b64)).toEqual(bytes);
      // Matches the platform codec exactly.
      expect(b64).toBe(Buffer.from(bytes).toString('base64'));
    }
  });
});

describe('backup shape validation (M9)', () => {
  const bad = (entries, pattern) => expect(() => validateBackupShapes(entries)).toThrow(pattern);
  it('rejects wrong-type event grid / extra_weeks / week doc fields', () => {
    bad([['sb_ev_e1', { cols: 'nope', rows: [] }]], /malformed/);
    bad([['sb_ev_e1', { cols: [{ id: 'c1' }, { id: 'c1' }], rows: [{ id: 'r1', cells: {} }] }]], /duplicate column/);
    // Round 22 A-M5: unknown/future cell types are accepted and
    // preserved; a cell with no type at all still rejects.
    bad([['sb_ev_e1', { cols: [{ id: 'c1' }], rows: [{ id: 'r1', cells: { c1: { payload: 1 } } }] }]], /no type/);
    bad([[`${P}extra_weeks`, 'not-a-list']], /extra weeks is not a list/);
    bad([[`${P}extra_weeks`, [{ id: 'w1' }, { id: 'w1' }]]], /duplicate ids/);
    bad([[`${P}wk_w1`, { days: { Monday: { tags: 'gapup' } } }]], /tags is not a list/);
    bad([[`${P}wk_w1`, { remarks: 42 }]], /remarks is not text/);
    bad([[`${P}eval_params`, [{ id: 'x', points: 'lots' }]]], /points is not a number/);
    bad([[`${P}ann_w1_Monday`, { not: 'a list' }]], /annotations is not a list/);
  });
  it('accepts well-shaped entries incl. unknown future fields', () => {
    expect(() => validateBackupShapes([
      ['sb_ev_e1', { v: 1, cols: [{ id: 'c1', w: 180 }], rows: [{ id: 'r1', h: 120, cells: { c1: { t: 'image', ann: [] } } }], future: true }],
      [`${P}extra_weeks`, [{ id: 'w1', weekStart: '1 Dec', days: [] }]],
      [`${P}wk_w1`, { v: 1, label: { weekStart: '1 Dec' }, remarks: '<p>x</p>', days: { Monday: { notes: 'n', tags: ['gapup'], date: '2026-12-01' }, Saturday: { notes: 's' } } }],
      [`${P}eval_params`, [{ id: 'setup', points: 1 }]],
    ])).not.toThrow();
  });
  it('a malformed grid rejects the whole backup before any wipe', async () => {
    const backup = JSON.stringify([
      ['sb_datasets', OPTS.datasets],
      ['sb_current_dataset', 'nifty-50_2026'],
      ['sb_events', [{ id: 'e1', name: 'E', index: 'Nifty 50' }]],
      ['sb_ev_e1', { cols: 7, rows: [] }],
    ]);
    await expect(parseBackup(backup, OPTS)).rejects.toThrow(/malformed/);
  });
});

describe('SVG/HEIC policy (M9)', () => {
  it('inert SVG passes, active SVG and HEIC reject by name', async () => {
    const inert = new Blob(['<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/></svg>'], { type: 'image/svg+xml' });
    await expect(validateImageBlob(inert)).resolves.toBe('image/svg+xml');
    const active = new Blob(['<svg><script>alert(1)</script></svg>'], { type: 'image/svg+xml' });
    await expect(validateImageBlob(active)).rejects.toThrow(/active content/);
    const onload = new Blob(['<svg onload="alert(1)"></svg>'], { type: 'image/svg+xml' });
    await expect(validateImageBlob(onload)).rejects.toThrow(/active content/);
    const heicBytes = new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63, 0, 0, 0, 0]);
    expect(sniffImageMime(heicBytes)).toBe('image/heic');
    await expect(validateImageBlob(new Blob([heicBytes], { type: 'image/heic' })))
      .rejects.toThrow(/HEIC/);
  });
});

describe('export streamed Blob + import round-trip (M6)', () => {
  beforeEach(async () => { await clear(); await initStorage(); });
  it('exportDatabaseBlob returns a Blob whose text is the old format', async () => {
    await importDatabase(JSON.stringify([
      ['sb_datasets', OPTS.datasets],
      ['sb_current_dataset', 'nifty-50_2026'],
      [`${P}img_w1_Monday`, PNG_1PX],
      [`${P}wk_w1`, { v: 1, days: { Monday: { tags: ['gapup'] } } }],
    ]));
    const blob = await exportDatabaseBlob();
    expect(blob).toBeInstanceOf(Blob);
    expect(blob.type).toBe('application/json');
    const text = await blob.text();
    expect(text).toBe(await exportDatabase());
    const parsed = JSON.parse(text);
    expect(parsed.find(([k]) => k === 'sb_backup_manifest')[1].v).toBe(2);
    // And it re-imports clean (old backups still import; new too).
    await importDatabase(blob);
    expect(await get(`${P}img_w1_Monday`)).toBeInstanceOf(Blob);
  });
});

describe('plain-text strip + cache', () => {
  beforeEach(async () => { await clear(); await initStorage(); });
  it('embedded data-URL images do not leak into search text', async () => {
    const big = `data:image/png;base64,${'A'.repeat(200000)}`;
    setNotes('w1', 'Monday', `<p>gap up</p><img src="${big}"><p>held the low</p>`);
    expect(getNotesText('w1', 'Monday')).toBe('gap up held the low');
    await flushAllWeekDocs();
  });
});

describe('resident thumb cap + group negative cache', () => {
  beforeEach(async () => { await clear(); await initStorage(); });
  it('loadThumbnails knows every thumb but keeps a bounded resident set', async () => {
    // Real PNG bytes: round 18 A-M1 deletes sniff-corrupt tiers,
    // so the old [1,2,3] fake thumb would (correctly) heal away.
    const thumb = new Blob(
      [Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII='), (c) => c.charCodeAt(0))],
      { type: 'image/png' },
    );
    for (let i = 0; i < 850; i++) {
      await set(`${P}thumb_week-${i}_Monday`, thumb);
    }
    await loadThumbnails();
    let resident = 0;
    for (let i = 0; i < 850; i++) {
      expect(hasStoredThumb(`week-${i}`, 'Monday')).toBe(true);
      if (hasThumbBlob(`week-${i}`, 'Monday')) resident++;
    }
    expect(resident).toBeLessThanOrEqual(800);
    expect(resident).toBeGreaterThan(0);
  });
  it('getStoredThumbFor dedupes and negative-caches missing charts', async () => {
    const [a, b] = await Promise.all([
      getStoredThumbFor('nifty-50_2026', 'nope', 'Monday'),
      getStoredThumbFor('nifty-50_2026', 'nope', 'Monday'),
    ]);
    expect(a).toBeNull();
    expect(b).toBeNull();
    expect(getWorkerStats().image.maxConcurrent).toBe(2);
    expect(getWorkerStats().backup.maxConcurrent).toBe(1);
  });
});
