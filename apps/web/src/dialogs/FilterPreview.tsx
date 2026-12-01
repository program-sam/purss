import { app } from "@purss/translations/app";

/** What a filter that is being tried would do with the latest posts. */
export function FilterPreview({ posts, withSource }: { posts: readonly { itemId: string; title: string; sourceTitle: string | null; dropped: boolean; note?: string }[]; withSource: boolean }) {
  return (
    <ul className="ordlist aif-preview" aria-label={app.words.whatTheFilterWouldDo}>
      {posts.map((p) => (
        <li className={`ordrow${p.dropped ? " aif-dropped" : ""}`} key={p.itemId}>
          <span className={`aif-verdict ${p.dropped ? "aif-drop" : "aif-keep"}`}>{p.dropped ? app.words.drop : app.words.keep}</span>
          <span className="nm" dir="auto">{p.title}{withSource && p.sourceTitle ? <span className="fine"> · {p.sourceTitle}</span> : null}</span>
          {p.note ? <span className="fine aif-pct">{p.note}</span> : null}
        </li>
      ))}
    </ul>
  );
}
