import { useEffect, useRef } from "react";
import { app } from "@purss/translations/app";
import { Button } from "@purss/ui";


/** Loads the next page when scrolled into view; the button stays for keyboard and screen-reader users. After a page that `failed` only the button asks again. */
export function LoadMore({ hasMore, loading, failed, onMore }: { hasMore: boolean; loading: boolean; failed: boolean; onMore: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const cb = useRef(onMore);
  cb.current = onMore;
  useEffect(() => {
    const el = ref.current;
    if (!el || !hasMore || loading || failed) return;
    const io = new IntersectionObserver((entries) => { if (entries.some((e) => e.isIntersecting)) cb.current(); }, { root: document.getElementById("main"), rootMargin: "400px" });
    io.observe(el);
    return () => io.disconnect();
  }, [hasMore, loading, failed]);
  if (!hasMore && !loading) return null;
  return (
    <div ref={ref} style={{ textAlign: "center", margin: "16px 0" }}>
      {loading ? <p className="state" style={{ justifyContent: "center" }}><span className="spin" aria-hidden="true" />{app.words.loadingMore}</p> : <Button onClick={onMore}>{app.words.showMore}</Button>}
    </div>
  );
}
