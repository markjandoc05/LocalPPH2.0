import { and, eq, ilike, notInArray } from 'drizzle-orm';
import { db } from '@/db';
import { businesses, categories, cities, provinces, regions } from '@/db/schema';
import { legacyCategorySlugs } from '@/lib/data-connect/seed/categories';

// Lightweight existence checks used by src/proxy.ts so that missing public
// pages return a real 404 status. They must match the lookups the pages use:
// - /business/[slug]: getApprovedBusinessBySlug (database-provider.ts)
// - /categories, /locations: directory-service.ts (active rows only)

const escapeLike = (value: string) => value.replace(/[\\%_]/g, '\\$&');

export async function approvedBusinessExists(slug: string): Promise<boolean> {
  const row = await db
    .select({ id: businesses.id })
    .from(businesses)
    .where(and(ilike(businesses.slug, escapeLike(slug)), eq(businesses.status, 'APPROVED')))
    .limit(1);
  return row.length > 0;
}

export async function categoryExists(slug: string): Promise<boolean> {
  const row = await db
    .select({ id: categories.id })
    .from(categories)
    .where(and(
      eq(categories.slug, slug),
      eq(categories.status, true),
      notInArray(categories.slug, legacyCategorySlugs),
    ))
    .limit(1);
  return row.length > 0;
}

export async function regionExists(slug: string): Promise<boolean> {
  const row = await db
    .select({ id: regions.id })
    .from(regions)
    .where(and(eq(regions.slug, slug), eq(regions.status, true)))
    .limit(1);
  return row.length > 0;
}

export async function provinceExists(slug: string): Promise<boolean> {
  const row = await db
    .select({ id: provinces.id })
    .from(provinces)
    .where(and(eq(provinces.slug, slug), eq(provinces.status, true)))
    .limit(1);
  return row.length > 0;
}

export async function cityExists(slug: string): Promise<boolean> {
  const row = await db
    .select({ id: cities.id })
    .from(cities)
    .where(and(eq(cities.slug, slug), eq(cities.status, true)))
    .limit(1);
  return row.length > 0;
}
