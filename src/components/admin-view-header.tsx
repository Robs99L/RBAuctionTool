import Link from "next/link";

import { OnlineCount } from "@/components/online-count";
import { RbLogo } from "@/components/rb-logo";

export function AdminViewHeader({ authenticated = false, demo = false }: {
  authenticated?: boolean;
  demo?: boolean;
}) {
  return (
    <header className="mb-8 flex flex-col items-start justify-between gap-4 sm:flex-row sm:items-center">
      <Link href="/" className="brand-lockup" aria-label="Back to Christmas Auction">
        <RbLogo />
        <span className="max-w-44 text-sm leading-tight sm:max-w-none sm:text-base">Christmas Auction</span>
      </Link>
      <nav className="flex flex-wrap items-center gap-4" aria-label="Auction views">
        <OnlineCount demo={demo} />
        <Link className="text-link" href="/">View auction</Link>
        {authenticated && (
          <Link className="btn-secondary gap-2" href="/presentation" target="_blank" rel="noopener noreferrer" prefetch={false}>
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
              <rect x="3" y="3" width="18" height="13" rx="2" />
              <path d="M12 16v5m-5 0h10" />
            </svg>
            Presentation view
            <span className="sr-only"> (opens in a new tab)</span>
          </Link>
        )}
      </nav>
    </header>
  );
}
