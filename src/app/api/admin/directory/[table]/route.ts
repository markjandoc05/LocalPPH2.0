import { NextRequest, NextResponse } from "next/server";
import { requireActiveAdmin } from '@/lib/auth/server-authorization';
import { db } from "@/db";
import * as schema from "@/db/schema";
import { eq, ilike, or, asc } from "drizzle-orm";

function slugify(text: string) {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)+/g, '');
}

// Only the directory taxonomy tables are editable here, and only these columns.
const DIRECTORY_TABLES = {
  regions: { table: schema.regions, columns: ['name', 'slug', 'status'] },
  provinces: { table: schema.provinces, columns: ['regionId', 'name', 'slug', 'status'] },
  cities: { table: schema.cities, columns: ['provinceId', 'name', 'slug', 'status'] },
  categories: { table: schema.categories, columns: ['name', 'slug', 'description', 'status'] },
  subcategories: { table: schema.subcategories, columns: ['categoryId', 'name', 'slug', 'status'] },
} as const;

type DirectoryTable = keyof typeof DIRECTORY_TABLES;

const isDirectoryTable = (table: string): table is DirectoryTable =>
  Object.hasOwn(DIRECTORY_TABLES, table);

const pickColumns = (data: unknown, columns: readonly string[]) => {
  const source = data && typeof data === 'object' && !Array.isArray(data)
    ? data as Record<string, unknown>
    : {};
  return Object.fromEntries(
    columns.filter((column) => column in source).map((column) => [column, source[column]]),
  );
};

const readId = (data: unknown) => {
  const id = data && typeof data === 'object' ? (data as Record<string, unknown>).id : undefined;
  return typeof id === 'string' && id ? id : null;
};

export async function POST(req: NextRequest, { params }: { params: Promise<{ table: string }> }) {
  const authorization = await requireActiveAdmin(req);
  if (authorization.error) return authorization.error;

  const { table } = await params;
  if (!isDirectoryTable(table)) return NextResponse.json({ error: "Invalid table" }, { status: 400 });
  const { table: dbTable, columns } = DIRECTORY_TABLES[table] as { table: any; columns: readonly string[] };

  let action: unknown;
  let data: unknown;
  try {
    ({ action, data } = await req.json());
  } catch {
    return NextResponse.json({ error: "Invalid JSON request body" }, { status: 400 });
  }

  try {
    if (action === 'list') {
      let query = db.select().from(dbTable).orderBy(asc(dbTable.name));
      
      // Add joins based on table
      if (table === 'subcategories') {
          query = db.select({
              id: schema.subcategories.id,
              name: schema.subcategories.name,
              slug: schema.subcategories.slug,
              status: schema.subcategories.status,
              categoryName: schema.categories.name
          }).from(schema.subcategories).leftJoin(schema.categories, eq(schema.subcategories.categoryId, schema.categories.id)) as any;
      } else if (table === 'provinces') {
          query = db.select({
              id: schema.provinces.id,
              name: schema.provinces.name,
              slug: schema.provinces.slug,
              status: schema.provinces.status,
              regionName: schema.regions.name
          }).from(schema.provinces).leftJoin(schema.regions, eq(schema.provinces.regionId, schema.regions.id)) as any;
      } else if (table === 'cities') {
        query = db.select({
            id: schema.cities.id,
            name: schema.cities.name,
            slug: schema.cities.slug,
            provinceName: schema.provinces.name,
            regionName: schema.regions.name
        }).from(schema.cities)
        .leftJoin(schema.provinces, eq(schema.cities.provinceId, schema.provinces.id))
        .leftJoin(schema.regions, eq(schema.provinces.regionId, schema.regions.id)) as any;
      } else {
        query = (query as any).orderBy(asc(dbTable.name));
      }

      const results = await query;
      return NextResponse.json(results);
    } else if (action === 'options') {
        const results = await db.select({ id: dbTable.id, name: dbTable.name }).from(dbTable).where(eq(dbTable.status, true));
        return NextResponse.json(results);
    } else if (action === 'create') {
      const values = pickColumns(data, columns);
      if (typeof values.name !== 'string' || !values.name.trim()) {
        return NextResponse.json({ error: "Name is required" }, { status: 400 });
      }
      const slug = typeof values.slug === 'string' && values.slug.trim() ? values.slug : slugify(values.name);
      await db.insert(dbTable).values({ ...values, slug });
      return NextResponse.json({ success: true });
    } else if (action === 'update') {
      const id = readId(data);
      const updateData = pickColumns(data, columns);
      if (!id || Object.keys(updateData).length === 0) {
        return NextResponse.json({ error: "ID and at least one field are required" }, { status: 400 });
      }
      await db.update(dbTable).set(updateData).where(eq(dbTable.id, id));
      return NextResponse.json({ success: true });
    } else if (action === 'toggle-status') {
      const id = readId(data);
      const status = data && typeof data === 'object' ? (data as Record<string, unknown>).status : undefined;
      if (!id || typeof status !== 'boolean') {
        return NextResponse.json({ error: "ID and boolean status are required" }, { status: 400 });
      }
      await db.update(dbTable).set({ status }).where(eq(dbTable.id, id));
      return NextResponse.json({ success: true });
    }

    return NextResponse.json({ error: "Invalid action" }, { status: 400 });
  } catch (error) {
    console.error(error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
