import { Button } from "@/components/ui/button";

/** There is no registered browse/peek transport. Navigation is the only action. */
export function BrokerMessageAvailability({onPlayground,onSubscriptions}:{onPlayground():void;onSubscriptions():void}) {
  return <section className="broker-message-availability" aria-label="Message browsing availability">
    <h2>Messages · Unsupported</h2>
    <p>Message browsing is unavailable in this version. Safe read-only inspection is unavailable, so message contents cannot be displayed.</p>
    <p>Playground prepares an explicitly entered payload. Subscriptions shows captured delivery measurements.</p>
    <div className="broker-inspector-context-actions"><Button size="sm" variant="outline" onClick={onPlayground}>Open in Playground</Button><Button size="sm" variant="outline" onClick={onSubscriptions}>View subscriptions</Button></div>
  </section>;
}
