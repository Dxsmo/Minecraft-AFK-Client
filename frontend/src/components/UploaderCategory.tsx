import type { ReactNode } from "react";
import { UploaderAvatar } from "./UploaderAvatar";

interface UploaderCategoryProps {
  id: string;
  username: string;
  minecraftUsername: string | null;
  count: number;
  expanded: boolean;
  index: number;
  total: number;
  onToggle: () => void;
  onMove: (direction: -1 | 1) => void;
  children: ReactNode;
}

export function UploaderCategory({ id, username, minecraftUsername, count, expanded, index, total,
  onToggle, onMove, children }: UploaderCategoryProps) {
  const contentId = `uploader-accounts-${id}`;
  return (
    <section className="uploader-category" data-uploader-id={id} data-expanded={expanded}>
      <div className="uploader-header card">
        <div className="uploader-sort" aria-label={`Order of ${username}`}>
          <button type="button" className="btn btn-ghost btn-sm" disabled={index === 0}
            onClick={() => onMove(-1)} title="Move category up" aria-label={`${username}: Move category up`}>↑</button>
          <button type="button" className="btn btn-ghost btn-sm" disabled={index === total - 1}
            onClick={() => onMove(1)} title="Move category down" aria-label={`${username}: Move category down`}>↓</button>
        </div>
        <h2 className="min-w-0 flex-1">
          <button type="button" className="uploader-toggle" onClick={onToggle}
            aria-label={`${username}'s accounts`} aria-expanded={expanded} aria-controls={contentId}>
            <svg className="uploader-chevron" width="16" height="16" viewBox="0 0 24 24" fill="none"
              stroke="currentColor" strokeWidth="1.8" aria-hidden="true"><path d="m9 6 6 6-6 6" /></svg>
            <span className="truncate font-medium" title={username}>{username}</span>
            {id.startsWith("user:") && <UploaderAvatar userId={id.slice(5)} username={username} minecraftUsername={minecraftUsername} />}
            <span className="uploader-count">{count} {count === 1 ? "account" : "accounts"}</span>
          </button>
        </h2>
      </div>
      <div id={contentId} className="uploader-content" inert={!expanded} aria-hidden={!expanded}>
        <div className="uploader-clip">
          <div className="uploader-accounts space-y-2.5">
            {count ? children : <p className="px-3 py-2 text-sm" style={{ color: "var(--text-subtle)" }}>No accounts uploaded.</p>}
          </div>
        </div>
      </div>
    </section>
  );
}
