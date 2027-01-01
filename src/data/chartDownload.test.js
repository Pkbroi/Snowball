// Fullscreen chart download: picker refusal fallback, display-
// proven decode, staged errors. The reported bug: Electron
// fullscreen, chart displays fine, download alerted the generic
// "Could not download the chart. Please try again." — the picker
// refused (non-AbortError) and there was no anchor fallback, and
// a strict img.decode() could reject a displayable legacy chart.
import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  runChartDownload, pickSaveFilePicker, createChartPngBlob, writeBlobToHandle, downloadErrorMessage,
} from './chartDownload.js';
import { loadChartImage, exportChartPng, chartDownloadError } from './exportChart.js';

const abort = () => new DOMException('The user aborted a request.', 'AbortError');
const refusal = (name = 'SecurityError') => new DOMException('Refused.', name);
const pngBlob = () => new Blob(['\x89PNG\r\n\x1a\nfake-png-bytes'], { type: 'image/png' });

// Controllable fake <img>: setting src fires load/error on a
// microtask, like a cached blob: URL.
function fakeImage({
  width = 800, height = 450, load = true, decode = 'resolve', complete = true,
} = {}) {
  const img = {
    naturalWidth: load ? width : 0,
    naturalHeight: load ? height : 0,
    complete,
    decodeCalls: 0,
    decode() {
      img.decodeCalls++;
      if (decode === 'resolve') return Promise.resolve();
      if (decode === 'reject') return Promise.reject(new DOMException('broken', 'EncodingError'));
      if (decode === 'throw') throw new Error('decode refused');
      return new Promise(() => {}); // 'hang'
    },
  };
  Object.defineProperty(img, 'src', {
    set() {
      if (load === 'hang') return;
      queueMicrotask(() => {
        if (load) img.onload?.();
        else img.onerror?.(new Error('load failed'));
      });
    },
  });
  return img;
}

afterEach(() => vi.restoreAllMocks());

describe('loadChartImage (display-proven decode)', () => {
  it('resolves when decode() resolves', async () => {
    const img = fakeImage();
    await expect(loadChartImage('blob:x', { createImage: () => img })).resolves.toBe(img);
    expect(img.decodeCalls).toBe(1);
  });

  it('decode() rejects but the chart loaded with a natural size: resolves (legacy displayable)', async () => {
    const img = fakeImage({ decode: 'reject' });
    await expect(loadChartImage('blob:x', { createImage: () => img })).resolves.toBe(img);
  });

  it('decode() throws synchronously after load: still display-proven', async () => {
    const img = fakeImage({ decode: 'throw' });
    await expect(loadChartImage('blob:x', { createImage: () => img })).resolves.toBe(img);
  });

  it('load error is a staged decode failure, decode() never called', async () => {
    const img = fakeImage({ load: false });
    const err = await loadChartImage('blob:x', { createImage: () => img }).catch((e) => e);
    expect(err.stage).toBe('decode');
    expect(err.userMessage).toMatch(/stored original could not be decoded/);
    expect(img.decodeCalls).toBe(0);
  });

  it('zero natural size on load is a decode failure', async () => {
    const img = fakeImage({ width: 0, height: 0 });
    await expect(loadChartImage('blob:x', { createImage: () => img }))
      .rejects.toMatchObject({ stage: 'decode' });
  });

  it('oversize is refused at load, before decode() expands it, naming the size', async () => {
    const img = fakeImage({ width: 20000, height: 20000 });
    const err = await loadChartImage('blob:x', { createImage: () => img }).catch((e) => e);
    expect(err.stage).toBe('too-large');
    expect(err.userMessage).toContain('20000x20000');
    expect(err.userMessage).toMatch(/over the 16384px/);
    expect(img.decodeCalls).toBe(0);
  });

  it('missing original URL is the original stage', async () => {
    await expect(loadChartImage(null)).rejects.toMatchObject({ stage: 'original' });
    await expect(loadChartImage('')).rejects.toMatchObject({ stage: 'original' });
  });

  it('timeout with nothing loaded is decode; timeout after load is display-proven', async () => {
    const stuck = fakeImage({ load: 'hang', complete: false });
    await expect(loadChartImage('blob:x', { createImage: () => stuck, timeoutMs: 10 }))
      .rejects.toMatchObject({ stage: 'decode' });

    const slowDecode = fakeImage({ decode: 'hang' });
    await expect(loadChartImage('blob:x', { createImage: () => slowDecode, timeoutMs: 10 }))
      .resolves.toBe(slowDecode);
  });
});

describe('exportChartPng staged errors', () => {
  it('not decoded -> decode stage; oversize -> too-large stage', async () => {
    await expect(exportChartPng({ naturalWidth: 0, naturalHeight: 0 }, [], 900))
      .rejects.toMatchObject({ stage: 'decode' });
    await expect(exportChartPng({ naturalWidth: 20000, naturalHeight: 20000 }, [], 900))
      .rejects.toMatchObject({ stage: 'too-large' });
  });

  function stubCanvas({ blob = pngBlob(), ctx = null } = {}) {
    const context = ctx ?? {
      drawImage: vi.fn(), save: vi.fn(), restore: vi.fn(), fillRect: vi.fn(),
    };
    const canvas = {
      width: 0, height: 0,
      getContext: () => context,
      toBlob: (cb, type) => cb(blob && type === 'image/png' ? blob : null),
    };
    vi.spyOn(document, 'createElement').mockReturnValue(canvas);
    return { canvas, context };
  }

  it('native-size canvas, marks drawn, PNG blob returned', async () => {
    const { canvas, context } = stubCanvas();
    const img = { naturalWidth: 2560, naturalHeight: 1440 };
    const out = await exportChartPng(img, [{ id: 'l', type: 'line', x: 50, y: 70 }], 1280);
    expect(canvas.width).toBe(2560);
    expect(canvas.height).toBe(1440);
    expect(context.drawImage).toHaveBeenCalledWith(img, 0, 0);
    // Line mark: white edge + black core fillRects at native scale.
    expect(context.fillRect).toHaveBeenCalledTimes(2);
    expect(out.type).toBe('image/png');
    expect(out.size).toBeGreaterThan(0);
  });

  it('toBlob null -> encode stage naming the PNG creation', async () => {
    stubCanvas({ blob: null });
    const err = await exportChartPng({ naturalWidth: 800, naturalHeight: 450 }, [], 800)
      .catch((e) => e);
    expect(err.stage).toBe('encode');
    expect(err.userMessage).toMatch(/PNG could not be created/);
  });

  it('drawImage throwing -> decode stage', async () => {
    stubCanvas({ ctx: { drawImage: () => { throw new Error('broken pixels'); } } });
    await expect(exportChartPng({ naturalWidth: 800, naturalHeight: 450 }, [], 800))
      .rejects.toMatchObject({ stage: 'decode' });
  });
});

describe('createChartPngBlob', () => {
  it('original read failure and missing original are the original stage', async () => {
    await expect(createChartPngBlob({
      getOriginalUrl: async () => { throw new Error('idb gone'); },
      annotations: [], displayedWidth: 900,
    })).rejects.toMatchObject({ stage: 'original' });
    const err = await createChartPngBlob({
      getOriginalUrl: async () => null, annotations: [], displayedWidth: 900,
    }).catch((e) => e);
    expect(err.stage).toBe('original');
    expect(err.userMessage).toMatch(/could not be found in storage/);
  });

  it('displayable legacy original (decode rejects) still produces the PNG with marks', async () => {
    const context = {
      drawImage: vi.fn(), save: vi.fn(), restore: vi.fn(), fillRect: vi.fn(),
    };
    const canvas = {
      width: 0, height: 0, getContext: () => context,
      toBlob: (cb) => cb(pngBlob()),
    };
    vi.spyOn(document, 'createElement').mockReturnValue(canvas);
    const img = fakeImage({ width: 1920, height: 1080, decode: 'reject' });
    const out = await createChartPngBlob({
      getOriginalUrl: async () => 'blob:legacy',
      annotations: [{ id: 'l', type: 'line', x: 50, y: 70 }],
      displayedWidth: 960,
      createImage: () => img,
    });
    expect(canvas.width).toBe(1920);
    expect(canvas.height).toBe(1080);
    expect(context.fillRect).toHaveBeenCalledTimes(2);
    expect(await out.text()).toContain('fake-png-bytes');
  });
});

describe('runChartDownload (picker refusal fallback)', () => {
  const base = () => ({
    suggestedName: 'Snowball Monday.png',
    exportBlob: async () => pngBlob(),
    anchorDownload: vi.fn(),
  });

  it('opens the picker synchronously, before the export, with name + PNG filter', async () => {
    const order = [];
    const picker = vi.fn((opts) => {
      order.push('picker');
      expect(opts.suggestedName).toBe('Snowball Monday.png');
      expect(opts.types[0].accept['image/png']).toEqual(['.png']);
      return new Promise(() => {}); // dialog stays open
    });
    const run = runChartDownload({
      ...base(),
      showSaveFilePicker: picker,
      exportBlob: async () => { order.push('export'); return pngBlob(); },
    });
    // Both started inside the click gesture, picker first.
    expect(order).toEqual(['picker', 'export']);
    run.catch(() => {});
  });

  it('picker success writes the exact blob bytes through the handle', async () => {
    const written = [];
    const handle = {
      createWritable: async () => ({
        write: async (b) => written.push(b),
        close: async () => {},
        abort: async () => {},
      }),
    };
    const anchorDownload = vi.fn();
    const out = await runChartDownload({
      ...base(), anchorDownload, showSaveFilePicker: async () => handle,
    });
    expect(out.status).toBe('picker');
    expect(anchorDownload).not.toHaveBeenCalled();
    expect(written).toHaveLength(1);
    expect(await written[0].text()).toContain('fake-png-bytes');
  });

  it('picker refused (SecurityError) falls back to the anchor download', async () => {
    const anchorDownload = vi.fn();
    const onPickerRefused = vi.fn();
    const out = await runChartDownload({
      ...base(),
      anchorDownload,
      onPickerRefused,
      showSaveFilePicker: async () => { throw refusal(); },
    });
    expect(out.status).toBe('fallback');
    expect(out.pickerError.name).toBe('SecurityError');
    expect(onPickerRefused).toHaveBeenCalledTimes(1);
    expect(anchorDownload).toHaveBeenCalledTimes(1);
    const [blob, name] = anchorDownload.mock.calls[0];
    expect(name).toBe('Snowball Monday.png');
    expect(await blob.text()).toContain('fake-png-bytes');
  });

  it('picker throwing synchronously (NotAllowedError) also falls back', async () => {
    const anchorDownload = vi.fn();
    const out = await runChartDownload({
      ...base(),
      anchorDownload,
      showSaveFilePicker: () => { throw refusal('NotAllowedError'); },
    });
    expect(out.status).toBe('fallback');
    expect(anchorDownload).toHaveBeenCalledTimes(1);
  });

  it('no picker API: anchor download', async () => {
    const anchorDownload = vi.fn();
    const out = await runChartDownload({ ...base(), anchorDownload });
    expect(out.status).toBe('anchor');
    expect(anchorDownload).toHaveBeenCalledTimes(1);
  });

  it('picker cancel (AbortError) is silent: no anchor, even if the export failed', async () => {
    const anchorDownload = vi.fn();
    await expect(runChartDownload({
      ...base(), anchorDownload, showSaveFilePicker: async () => { throw abort(); },
    })).resolves.toEqual({ status: 'cancelled' });
    await expect(runChartDownload({
      ...base(),
      anchorDownload,
      showSaveFilePicker: async () => { throw abort(); },
      exportBlob: async () => { throw chartDownloadError('decode', 'x'); },
    })).resolves.toEqual({ status: 'cancelled' });
    expect(anchorDownload).not.toHaveBeenCalled();
  });

  it('export failure keeps its stage even when the picker also refused', async () => {
    const anchorDownload = vi.fn();
    const err = await runChartDownload({
      ...base(),
      anchorDownload,
      showSaveFilePicker: async () => { throw refusal(); },
      exportBlob: async () => {
        throw chartDownloadError('original', 'Could not download the chart: original gone');
      },
    }).catch((e) => e);
    expect(err.stage).toBe('original');
    expect(anchorDownload).not.toHaveBeenCalled();
  });

  it('write failure aborts the writable and names the write stage', async () => {
    const abortWritable = vi.fn(async () => {});
    const handle = {
      createWritable: async () => ({
        write: async () => { throw new Error('disk full'); },
        close: async () => {},
        abort: abortWritable,
      }),
    };
    const anchorDownload = vi.fn();
    const err = await runChartDownload({
      ...base(), anchorDownload, showSaveFilePicker: async () => handle,
    }).catch((e) => e);
    expect(err.stage).toBe('write');
    expect(err.userMessage).toMatch(/could not be written to the file you picked/);
    expect(abortWritable).toHaveBeenCalledTimes(1);
    expect(anchorDownload).not.toHaveBeenCalled();
  });

  it('createWritable refusal after dialog shown: NO fallback (no second Save dialog)', async () => {
    const handle = {
      createWritable: async () => { throw refusal('NotAllowedError'); },
    };
    const anchorDownload = vi.fn();
    const err = await runChartDownload({
      ...base(), anchorDownload, showSaveFilePicker: async () => handle,
    }).catch((e) => e);
    expect(err.stage).toBe('write');
    expect(anchorDownload).not.toHaveBeenCalled();
  });

  it('pickSaveFilePicker: Electron bridge means anchor-only, browser binds picker', () => {
    const picker = vi.fn();
    const win = { showSaveFilePicker: picker };
    const bound = pickSaveFilePicker(win);
    bound({ suggestedName: 'x.png' });
    expect(picker).toHaveBeenCalledTimes(1);
    expect(picker.mock.instances[0]).toBe(win);
    // Packaged app: preload bridge present -> picker never opened,
    // so will-download shows the only Save As dialog.
    expect(pickSaveFilePicker({ ...win, snowballDownloads: { onDone: () => {} } }))
      .toBeUndefined();
    expect(pickSaveFilePicker({})).toBeUndefined();
    expect(pickSaveFilePicker(undefined)).toBeUndefined();
  });

  it('anchor download failing is the write stage', async () => {
    const err = await runChartDownload({
      ...base(),
      showSaveFilePicker: async () => { throw refusal(); },
      anchorDownload: () => { throw new Error('no download'); },
    }).catch((e) => e);
    expect(err.stage).toBe('write');
    expect(err.userMessage).toMatch(/save could not be started/);
  });
});

describe('writeBlobToHandle / downloadErrorMessage', () => {
  it('close failure also aborts; AbortError passes through silent', async () => {
    const abortWritable = vi.fn(async () => {});
    await expect(writeBlobToHandle({
      createWritable: async () => ({
        write: async () => {}, close: async () => { throw new Error('flush failed'); },
        abort: abortWritable,
      }),
    }, pngBlob())).rejects.toMatchObject({ stage: 'write' });
    expect(abortWritable).toHaveBeenCalledTimes(1);

    await expect(writeBlobToHandle({
      createWritable: async () => { throw abort(); },
    }, pngBlob())).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('staged message wins; unknown errors keep the generic line', () => {
    expect(downloadErrorMessage(chartDownloadError('decode', 'staged'))).toBe('staged');
    expect(downloadErrorMessage(new Error('???')))
      .toBe('Could not download the chart. Please try again.');
  });
});
