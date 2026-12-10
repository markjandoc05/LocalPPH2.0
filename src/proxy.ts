import { NextResponse, type NextRequest } from 'next/server';
import {
  approvedBusinessExists,
  categoryExists,
  cityExists,
  provinceExists,
  regionExists,
} from '@/lib/server/page-existence';

// The root app/loading.tsx starts streaming every page with a 200 status, so a
// notFound() inside a page can no longer change it (see Next.js "Streaming:
// The HTTP contract"). Check the slug here, before rendering starts, so missing
// listings, categories and locations return a real 404 to visitors and crawlers.

// Owner dashboard routes that live next to /business/[slug].
const RESERVED_BUSINESS_SEGMENTS = new Set(['inquiries', 'listings', 'settings']);

const decode = (segment: string): string | null => {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
};

async function pageExists(segments: string[]): Promise<boolean> {
  const [section, ...rest] = segments;
  const slugs = rest.map(decode);
  if (slugs.some((slug) => !slug)) return false;
  const [first, second, third] = slugs as string[];

  if (section === 'business') {
    if (RESERVED_BUSINESS_SEGMENTS.has(first)) return true;
    return approvedBusinessExists(first);
  }
  if (section === 'categories') {
    return categoryExists(first);
  }
  if (section === 'locations') {
    // Same rule as the location pages: each level must exist and be active.
    const checks = [regionExists(first)];
    if (second) checks.push(provinceExists(second));
    if (third) checks.push(cityExists(third));
    return (await Promise.all(checks)).every(Boolean);
  }
  return true;
}

export async function proxy(request: NextRequest) {
  const segments = request.nextUrl.pathname.split('/').filter(Boolean);

  try {
    if (await pageExists(segments)) {
      return NextResponse.next();
    }
  } catch (error) {
    // Never take pages down because the check failed; the page handles it.
    console.error('Page existence check failed:', error);
    return NextResponse.next();
  }

  // Rewrite to a path no route matches: Next.js renders app/not-found.tsx with a 404.
  return NextResponse.rewrite(new URL('/__not-found', request.url), { status: 404 });
}

export const config = {
  matcher: [
    '/business/:slug',
    '/categories/:categorySlug',
    '/locations/:regionSlug',
    '/locations/:regionSlug/:provinceSlug',
    '/locations/:regionSlug/:provinceSlug/:citySlug',
  ],
};
