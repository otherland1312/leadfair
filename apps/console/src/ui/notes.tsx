// NoteLog (web, note-log.md): the same model and look as the phone (runs by author, own right in
// bubble-own, colleagues left in bubble-other, "edited", pending clock), from the same tokens.
import { useId, useState } from "react";
import { useI18n } from "../i18n/index.tsx";
import { Icon } from "./icons.tsx";
import { initials, noteRuns, type NoteEntry } from "@leadfair/design-tokens/notes";

export type { NoteEntry } from "@leadfair/design-tokens/notes";

/** `onEdit` / `onDelete`: actions on own entries (same model as the phone). */
export function NoteLog({
  entries,
  meId,
  onSend,
  onEdit,
  onDelete,
}: {
  entries: NoteEntry[];
  meId: string;
  onSend?: (body: string) => void;
  onEdit?: (e: NoteEntry) => void;
  onDelete?: (e: NoteEntry) => void;
}) {
  const { t, dateTime } = useI18n();
  const composerId = useId();
  const [body, setBody] = useState("");
  const runs = noteRuns(entries, meId);
  return (
    <div className="note-log">
      {runs.length === 0 ? <p className="muted">{t("ds.note.empty")}</p> : null}
      <ol className="note-list">
        {runs.map((m) => (
          <li
            key={m.entry.id}
            className={`note ${m.own ? "note-own" : "note-other"} ${m.firstOfRun ? "note-first" : ""} ${m.lastOfRun ? "note-last" : ""}`}
          >
            {!m.own && m.firstOfRun ? (
              <span className="note-avatar" aria-hidden="true">
                {initials(m.entry.authorName)}
              </span>
            ) : null}
            <div className="note-col">
              {!m.own && m.firstOfRun ? <span className="note-author">{m.entry.authorName}</span> : null}
              <p className="note-bubble">{m.entry.body}</p>
              {m.lastOfRun ? (
                <span className="note-meta">
                  {dateTime(m.entry.at)}
                  {m.entry.editedAt ? ` · ${t("ds.note.edited")}` : ""}
                </span>
              ) : null}
              {m.own && (m.entry.pending || onEdit || onDelete) ? (
                <span className="note-meta">
                  {m.entry.pending ? (
                    <span aria-label={t("ds.note.pending")}>
                      <Icon name="clock" size="xs" />
                    </span>
                  ) : null}
                  {onEdit ? (
                    <button type="button" className="btn btn-ghost compact" onClick={() => onEdit(m.entry)}>
                      {t("ds.note.edit")}
                    </button>
                  ) : null}
                  {onDelete ? (
                    <button type="button" className="btn btn-ghost compact" onClick={() => onDelete(m.entry)}>
                      {t("ds.note.delete")}
                    </button>
                  ) : null}
                </span>
              ) : null}
            </div>
          </li>
        ))}
      </ol>
      {onSend ? (
        <form
          className="note-composer"
          onSubmit={(e) => {
            e.preventDefault();
            if (!body.trim()) return;
            onSend(body.trim());
            setBody("");
          }}
        >
          <label className="sr-only" htmlFor={composerId}>
            {t("ds.note.placeholder")}
          </label>
          <textarea
            id={composerId}
            className="input textarea"
            value={body}
            placeholder={t("ds.note.placeholder")}
            onChange={(e) => setBody(e.target.value)}
            maxLength={5000}
          />
          <button type="submit" className="btn btn-primary" aria-disabled={!body.trim() || undefined}>
            {t("ds.note.send")}
          </button>
        </form>
      ) : null}
    </div>
  );
}
