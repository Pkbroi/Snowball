import 'fake-indexeddb/auto';
import { Blob as NodeBlob, File as NodeFile } from 'node:buffer';

// jsdom Blob/File do not structured-clone through fake-indexeddb
// (they come back as {}), which masked real read-path behaviour.
// Node's Blob/File clone correctly and match browser semantics.
globalThis.Blob = NodeBlob;
if (NodeFile) globalThis.File = NodeFile;

// jsdom FileReader cannot read Node Blobs; bridge via arrayBuffer.
class TestFileReader {
  readAsDataURL(blob) {
    blob.arrayBuffer().then((buf) => {
      const b64 = Buffer.from(buf).toString('base64');
      this.result = `data:${blob.type || 'application/octet-stream'};base64,${b64}`;
      this.onload?.({ target: this });
    }, (e) => this.onerror?.(e));
  }
  readAsArrayBuffer(blob) {
    blob.arrayBuffer().then((buf) => {
      this.result = buf;
      this.onload?.({ target: this });
    }, (e) => this.onerror?.(e));
  }
}
globalThis.FileReader = TestFileReader;
