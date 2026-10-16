import { useState } from "react";
import { BrokerButton } from "./BrokerControls";
export function RawEvidence({ label, value }: {
    label: string;
    value: unknown;
}) {
    const [open, setOpen] = useState(false);
    const [copyStatus, setCopyStatus] = useState("");
    async function copy() {
        try {
            await navigator.clipboard.writeText(JSON.stringify(value, null, 2));
            setCopyStatus("Copied actual evidence");
        }
        catch {
            setCopyStatus("Copy failed; select the evidence text to copy manually.");
        }
    }
    return <details onToggle={(event) => setOpen(event.currentTarget.open)} className="broker-raw-evidence"><summary>{label}</summary>{open && <><p>Local raw evidence. File export uses only the separate native redacted preview flow.</p><BrokerButton onClick={() => void copy()}>Copy {label.toLowerCase()}</BrokerButton>{copyStatus && <p role="status">{copyStatus}</p>}<pre>{JSON.stringify(value, null, 2)}</pre></>}</details>;
}
