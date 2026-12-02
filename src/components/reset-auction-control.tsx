"use client";

import { useRef, useState } from "react";

export function ResetAuctionControl({ eventCount, saving, demo, onReset }: {
  eventCount: number;
  saving: boolean;
  demo: boolean;
  onReset: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const [confirmation, setConfirmation] = useState("");

  function close() {
    dialogRef.current?.close();
    setConfirmation("");
  }

  return (
    <>
      <button type="button" className="min-h-11 text-sm font-semibold text-[#8d2f20] underline underline-offset-4 disabled:no-underline" disabled={saving || eventCount === 0} onClick={() => {
        setConfirmation("");
        dialogRef.current?.showModal();
        cancelRef.current?.focus();
      }}>Reset database</button>
      <dialog ref={dialogRef} aria-labelledby="reset-auction-title" aria-describedby="reset-auction-description" onClose={() => setConfirmation("")} className="fixed inset-0 m-auto max-h-[calc(100dvh-2rem)] w-[calc(100%_-_2rem)] max-w-lg overflow-y-auto rounded-2xl border-0 bg-white p-5 text-ink shadow-2xl backdrop:bg-ink/55 sm:p-6">
        <h2 id="reset-auction-title" className="text-xl font-semibold">Reset the entire auction?</h2>
        <p id="reset-auction-description" className="mt-3 text-sm leading-6 text-ink/70">
          This permanently deletes all {eventCount} {eventCount === 1 ? "event" : "events"}, participant registrations, contact details, bids, winners and payment records{demo ? " in this local demo" : ""}.
          {" "}Any live bidding will stop. This cannot be undone.
        </p>
        {!demo && <p className="mt-3 text-sm text-ink/70">Download the winner report before resetting if you need to keep the results.</p>}
        <form className="mt-5" onSubmit={event => {
          event.preventDefault();
          if (confirmation !== "RESET" || saving) return;
          close();
          onReset();
        }}>
          <label htmlFor="reset-auction-confirmation" className="field-label">Type RESET to confirm</label>
          <input id="reset-auction-confirmation" className="field" value={confirmation} onChange={event => setConfirmation(event.target.value)} autoComplete="off" spellCheck={false} required />
          <div className="mt-6 grid gap-3 sm:flex sm:justify-end">
            <button ref={cancelRef} type="button" className="btn-secondary" onClick={close}>Cancel</button>
            <button type="submit" className="btn-danger" disabled={saving || confirmation !== "RESET"}>Delete all auction data</button>
          </div>
        </form>
      </dialog>
    </>
  );
}
