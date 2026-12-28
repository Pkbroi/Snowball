import ReactQuill, { Quill } from 'react-quill-new';
import { richTextClipboardMatchers } from '../data/sanitizeHtml.js';
import 'react-quill-new/dist/quill.snow.css';

/* ─── Remarks editor (lazy) ──────────────────────────────────────────────
   The journal's remarks modal uses a full toolbar Quill. It is the same
   editor as before — same value, same onChange, same toolbar — but it
   lives in its own lazy chunk (perf step 8): WeeklyJournal never imports
   react-quill-new, so the ~200KB Quill bundle is not in the journal's
   initial load. It loads only when the user actually opens a remarks
   modal. ─────────────────────────────────────────────────────────────── */

/* Module-level constant: see NotesEditor — a fresh modules object
   with matcher functions makes react-quill recreate the editor. */
const REMARKS_MODULES = {
  clipboard: { matchers: richTextClipboardMatchers(Quill.import('delta')) },
  toolbar: [
    [{ header: [1, 2, 3, false] }],
    ['bold', 'italic', 'underline', 'strike'],
    [{ list: 'ordered' }, { list: 'bullet' }],
    ['link', 'image'],
    ['clean'],
  ],
};

export default function RemarksEditor({ value, onChange }) {
  return (
    <ReactQuill
      theme="snow"
      // B-M7: uncontrolled like NotesEditor — controlled value fed
      // every keystroke back through ReactQuill's string compare and
      // re-rendered the modal. The parent remounts (key) only when a
      // blob: embed is inlined and the HTML must be replaced.
      defaultValue={value}
      onChange={onChange}
      placeholder="Start writing… (formatting toolbar available)"
      className="remarks-editor h-full min-h-[350px] text-on-surface"
      modules={REMARKS_MODULES}
    />
  );
}
