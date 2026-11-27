import { Check, CheckCheck, Clock } from 'lucide-react';
import { MESSAGE_STATUS_LABELS, type MessageStatus } from '@/lib/federation';

/** Status of the user's own message: clock = pending, ✓ = sent, ✓✓ = delivered, colored ✓✓ = read. */
export default function MessageStatusIcon({ status }: { status: MessageStatus }) {
  const label = MESSAGE_STATUS_LABELS[status];
  const props = { className: 'h-3.5 w-3.5', 'aria-label': label };

  return (
    <span title={label} className={STATUS_COLORS[status]}>
      {status === 'pending' && <Clock {...props} />}
      {status === 'sent' && <Check {...props} />}
      {(status === 'delivered' || status === 'read') && <CheckCheck {...props} />}
    </span>
  );
}

const STATUS_COLORS: Record<MessageStatus, string> = {
  pending: 'text-amber-300',
  sent: 'text-gray-300',
  delivered: 'text-gray-300',
  read: 'text-sky-400',
};
