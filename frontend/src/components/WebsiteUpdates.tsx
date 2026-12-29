import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import type { useWebsiteUpdates, WebsiteFeature } from "../lib/useWebsiteUpdates";

type Updates = ReturnType<typeof useWebsiteUpdates>;

export function WebsiteVersion({ updates, compact = false }: { updates: Updates; compact?: boolean }) {
  const unread = updates.data?.unread ?? false;
  return <div className={`website-version${compact ? " website-version-compact" : ""}`}>
    <span className="version-badge" aria-label="Version V4.2.0">
      <span className="version-icon" aria-hidden="true"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="m12 3 8 4.5v9L12 21l-8-4.5v-9L12 3ZM4 7.5l8 4.5 8-4.5M12 12v9" /></svg></span>
      <span className="version-text">V4.2.0</span>
      <span className="version-spark" aria-hidden="true" />
    </span>
    <button type="button" className={`updates-bell${unread ? " updates-bell-unread" : ""}`}
      aria-label={unread ? "Show updates – new updates available" : "Show updates"}
      aria-haspopup="dialog" aria-expanded={updates.open} aria-controls={updates.open ? "website-updates" : undefined}
      title={unread ? "New updates available" : "Show updates"} onClick={updates.show}>
      <svg className="updates-bell-icon" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path className="updates-bell-clapper" d="M10.2 19.6a1.9 1.9 0 0 0 3.6 0" />
        <path className="updates-bell-body" d="M12 3.2V2M12 3.2a5.6 5.6 0 0 0-5.6 5.6c0 5.1-2.2 6.3-2.2 7.9h15.6c0-1.6-2.2-2.8-2.2-7.9A5.6 5.6 0 0 0 12 3.2Z" />
        {unread && <path className="updates-bell-waves" d="M2.5 10A10.5 10.5 0 0 1 4.6 3.7M21.5 10A10.5 10.5 0 0 0 19.4 3.7" />}
      </svg>
      {unread && <span className="updates-count" aria-hidden="true">{updates.data?.announcement.items.length}</span>}
    </button>
  </div>;
}

export function WebsiteUpdatesDialog({ updates }: { updates: Updates }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const onClose = useRef(updates.close);
  onClose.current = updates.close;
  useEffect(() => {
    const node = dialog.current;
    const previous = document.activeElement as HTMLElement | null;
    const overflow = document.body.style.overflow;
    node?.showModal(); document.body.style.overflow = "hidden";
    return () => { node?.close(); document.body.style.overflow = overflow; previous?.focus(); };
  }, []);

  const announcement = updates.data?.announcement;
  return createPortal(<dialog ref={dialog} id="website-updates" className="updates-dialog" aria-labelledby="website-updates-title"
    onCancel={event => { event.preventDefault(); onClose.current(); }}
    onClick={event => {
      if (event.target !== event.currentTarget) return;
      const rect = event.currentTarget.getBoundingClientRect();
      if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) onClose.current();
    }}>
    <header className="updates-heading">
      <div><p className="updates-eyebrow">MINECRAFT AFK <span>WHAT'S NEW?</span></p>
        <h2 id="website-updates-title">{announcement?.title ?? "Website updates"}</h2>
        <p className="updates-introduction">{announcement?.introduction ?? "The latest changes for you."}</p>
      </div>
      <button type="button" className="updates-close" aria-label="Close updates" onClick={updates.close} autoFocus>
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18" /></svg>
      </button>
    </header>
    <div className="updates-content">
      {updates.loading && !announcement && <p role="status">Loading updates…</p>}
      {updates.error && <div className="updates-error" role="alert"><p>{updates.error}</p><button type="button" className="btn btn-ghost btn-sm" onClick={updates.retry}>Try again</button></div>}
      {announcement && <>
        <div className="updates-release"><span className="updates-release-dot" aria-hidden="true" />Website update <ReleaseDate date={announcement.date} /></div>
        <Features items={announcement.items} />
        {announcement.earlier.items.length > 0 && <>
          <div className="updates-release updates-earlier">Earlier <ReleaseDate date={announcement.earlier.date} /></div>
          <Features items={announcement.earlier.items} />
        </>}
      </>}
    </div>
    <footer className="updates-footer"><p>Click the bell to read this again.</p><button type="button" className="btn btn-primary btn-sm" onClick={updates.close}>Got it</button></footer>
  </dialog>, document.body);
}

function ReleaseDate({ date }: { date: string }) {
  return <time dateTime={date}>{new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" }).format(new Date(date))}</time>;
}

function Features({ items }: { items: WebsiteFeature[] }) {
  return <ol className="updates-list">{items.map(item => <li key={item.title} className="updates-feature">
    {item.image && <a href={item.image.src} target="_blank" rel="noreferrer" title="Open the picture"><img {...item.image} className="updates-image" loading="lazy" /></a>}
    <div><h3>{item.title}</h3><p>{item.description}</p>{item.hint && <p className="updates-hint">{item.hint}</p>}</div>
  </li>)}</ol>;
}
