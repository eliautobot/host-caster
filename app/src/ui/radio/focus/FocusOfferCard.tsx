// The chat's Yes/No card under the hosts' offer of the whole library ("Fleetwood Mac isn't on this station, but it's
// in your library"), in the look of the chat's other confirmation cards (ActionCard). A yes sets the focus from the
// whole library; the host answers in the thread.
import { useState } from 'react';
import { Check, Library, Lock, X } from 'lucide-react';
import { hostChat } from '@/core/call';
import type { FocusOfferView } from '@/core/call/session';
import { Button, cx } from '../../components';
import '../../actions/actions.css';

export function FocusOfferCard({ offer, className }: { offer: FocusOfferView; className?: string }) {
  const [busy, setBusy] = useState<'yes' | 'no'>();
  const answer = (yes: boolean) => {
    setBusy(yes ? 'yes' : 'no');
    void hostChat.answerOffer(offer.id, yes).finally(() => setBusy(undefined));
  };
  const status = offer.answer === 'yes' ? 'done' : offer.answer ? 'cancelled' : 'proposed';
  return (
    <section className={cx('aw-action', `aw-action--${status}`, className)} aria-label="Your hosts offer your whole library" data-focus-offer={offer.id}>
      <div className="aw-action__head">
        <span className="aw-action__icon" aria-hidden>
          <Library />
        </span>
        <div className="aw-action__titles">
          <p className="aw-action__eyebrow">{offer.answer ? 'You asked your hosts' : 'Should I go ahead?'}</p>
          <p className="aw-action__summary">Play only {offer.what}, from your whole library</p>
        </div>
      </div>
      <p className="aw-action__level">
        <Lock aria-hidden />
        <span>Only on this device, until you ask for everything again</span>
      </p>
      {!offer.answer && (
        <div className="aw-action__bar">
          <span className="aw-action__timer">Not on this station</span>
          <div className="aw-action__buttons">
            <Button variant="secondary" icon={X} onClick={() => answer(false)} disabled={Boolean(busy)} loading={busy === 'no'}>
              No
            </Button>
            <Button variant="primary" icon={Check} onClick={() => answer(true)} disabled={Boolean(busy)} loading={busy === 'yes'}>
              Yes
            </Button>
          </div>
        </div>
      )}
      {offer.answer === 'yes' && (
        <p className="aw-action__result aw-action__result--ok" role="status">
          Playing only {offer.what} from your whole library.
        </p>
      )}
      {offer.answer === 'no' && <p className="aw-action__result">Okay, nothing changed.</p>}
      {offer.answer === 'gone' && <p className="aw-action__result">This offer ended, so nothing changed. Ask your hosts again any time.</p>}
    </section>
  );
}
