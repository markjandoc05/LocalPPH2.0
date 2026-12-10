import { NextRequest, NextResponse } from 'next/server';
import { unsubscribeRecipient } from '@/lib/email/unsubscribe';

export const dynamic = 'force-dynamic';

// POST only, so link scanners that prefetch URLs cannot unsubscribe anyone.
// - Gmail/Yahoo one-click (RFC 8058) posts "List-Unsubscribe=One-Click": reply 200.
// - The button on /unsubscribe/[id] posts a form: redirect back to that page.
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ recipientId: string }> },
) {
  const { recipientId } = await params;
  const body = await req.text().catch(() => '');
  const isOneClick = body.includes('List-Unsubscribe=One-Click');

  let ok = false;
  try {
    ok = await unsubscribeRecipient(recipientId);
  } catch (error) {
    console.error('Email unsubscribe failed:', error);
    return new NextResponse('Unsubscribe failed. Please try again or email support@localpages.ph.', {
      status: 500,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    });
  }

  if (isOneClick) {
    return new NextResponse(ok ? 'Unsubscribed.' : 'Unknown unsubscribe link.', {
      status: ok ? 200 : 404,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    });
  }

  // Relative Location keeps the visitor on the host they came from.
  return new NextResponse(null, {
    status: 303,
    headers: { Location: `/unsubscribe/${encodeURIComponent(recipientId)}` },
  });
}
