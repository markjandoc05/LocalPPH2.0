import type { Metadata } from 'next';
import Link from 'next/link';
import { findUnsubscribeRecipient, maskEmail, SUPPORT_EMAIL } from '@/lib/email/unsubscribe';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Unsubscribe | LocalPages.ph',
  robots: { index: false, follow: false },
};

export default async function UnsubscribePage({ params }: { params: Promise<{ recipientId: string }> }) {
  const { recipientId } = await params;
  let recipient: Awaited<ReturnType<typeof findUnsubscribeRecipient>> = null;
  let failed = false;
  try {
    recipient = await findUnsubscribeRecipient(recipientId);
  } catch (error) {
    console.error('Unsubscribe page lookup failed:', error);
    failed = true;
  }

  let title: string;
  let body: React.ReactNode;

  if (failed) {
    title = 'Something went wrong';
    body = <p>We could not load this unsubscribe link. Please try again later, or email <a className="underline" href={`mailto:${SUPPORT_EMAIL}?subject=unsubscribe`}>{SUPPORT_EMAIL}</a> and we will remove you.</p>;
  } else if (!recipient) {
    title = 'Link not recognized';
    body = <p>This unsubscribe link is not valid. To stop marketing emails, email <a className="underline" href={`mailto:${SUPPORT_EMAIL}?subject=unsubscribe`}>{SUPPORT_EMAIL}</a> from the address you want removed.</p>;
  } else if (recipient.unsubscribed) {
    title = 'You are unsubscribed';
    body = (
      <>
        <p><strong>{maskEmail(recipient.email)}</strong> will no longer receive marketing emails from LocalPages.ph.</p>
        <p>You will still receive important notices about your account and listings.</p>
      </>
    );
  } else {
    title = 'Unsubscribe from LocalPages.ph emails';
    body = (
      <>
        <p>Stop marketing emails to <strong>{maskEmail(recipient.email)}</strong>?</p>
        <p>You will still receive important notices about your account and listings.</p>
        <form method="post" action={`/api/email/unsubscribe/${recipient.id}`} className="pt-2">
          <button type="submit" className="rounded-lg bg-slate-900 px-5 py-2.5 text-sm font-semibold text-white hover:bg-slate-800">
            Unsubscribe
          </button>
        </form>
      </>
    );
  }

  return (
    <div className="flex-1 bg-slate-50 px-4 py-16">
      <div className="mx-auto max-w-lg space-y-4 rounded-2xl border border-slate-200 bg-white p-8 text-slate-700">
        <h1 className="text-2xl font-bold text-slate-900">{title}</h1>
        <div className="space-y-3 text-sm leading-6">{body}</div>
        <p className="pt-4 text-xs text-slate-500">
          See our <Link className="underline" href="/privacy">Privacy Policy</Link> for how we handle your data under the Data Privacy Act of 2012.
        </p>
      </div>
    </div>
  );
}
