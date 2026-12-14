"use client";

import { useId, useRef, useState } from "react";
import type { AuctionActivityScope } from "@/lib/auction-activity";

export function ClearAuctionActivityControl({ scope, eventTitle, disabled, demo, onClear }: {
  scope: AuctionActivityScope;
  eventTitle?: string;
  disabled: boolean;
  demo: boolean;
  onClear: () => void;
}) {
  const id = useId();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const [confirmation, setConfirmation] = useState("");
  const all = scope === "all";
  const label = all ? "Delete bids & participants" : "Delete bids";

  function close() {
    dialogRef.current?.close();
    setConfirmation("");
  }

  return (
    <>
      <button type="button" className={all
        ? "min-h-11 text-sm font-semibold text-[#8d2f20] underline underline-offset-4 disabled:no-underline"
        : "btn-danger w-full sm:w-auto"} disabled={disabled} onClick={() => {
        setConfirmation("");
        dialogRef.current?.showModal();
        cancelRef.current?.focus();
      }}>{label}</button>
      <dialog ref={dialogRef} aria-labelledby={`${id}-title`} aria-describedby={`${id}-description`}
        onClose={() => setConfirmation("")}
        className="fixed inset-0 m-auto max-h-[calc(100dvh-2rem)] w-[calc(100%_-_2rem)] max-w-lg overflow-y-auto rounded-2xl border-0 bg-white p-5 text-ink shadow-2xl backdrop:bg-ink/55 sm:p-6">
        <h2 id={`${id}-title`} className="text-xl font-semibold">{all ? "Delete all bids and participants?" : "Delete this event’s bids?"}</h2>
        <p id={`${id}-description`} className="mt-3 text-sm leading-6 text-ink/70">
          {all
            ? "This permanently deletes all bids, participant registrations, contact details, winners and payment records. All events, images, settings and their current status are kept. Participants will need to register again."
            : <>This permanently deletes all bids, winners and payment records for <strong>{eventTitle}</strong>. This event, its status and participant registrations are kept. Other events and their bids are kept.</>}
          {demo && " This affects only the local demo."}
          {" "}This cannot be undone. Live events remain open for new bids.
        </p>
        {!demo && <p className="mt-3 text-sm text-ink/70">Download the winner report first if you need to keep the results.</p>}
        <form className="mt-5" onSubmit={event => {
          event.preventDefault();
          if (confirmation !== "DELETE" || disabled) return;
          close();
          onClear();
        }}>
          <label htmlFor={`${id}-confirmation`} className="field-label">Type DELETE to confirm</label>
          <input id={`${id}-confirmation`} className="field" value={confirmation} onChange={event => setConfirmation(event.target.value)} autoComplete="off" spellCheck={false} required />
          <div className="mt-6 grid gap-3 sm:flex sm:justify-end">
            <button ref={cancelRef} type="button" className="btn-secondary" onClick={close}>Cancel</button>
            <button type="submit" className="btn-danger" disabled={disabled || confirmation !== "DELETE"}>{label}</button>
          </div>
        </form>
      </dialog>
    </>
  );
}
