/** The tab exists and is navigable, but message reading is not built yet: it
 *  states that in one sentence and offers nothing else (no read is issued). */
export function MessagesTab() {
  return <p className="bc-sentence" data-tone="grey">Reading messages is not available yet.</p>;
}
