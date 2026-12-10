import { NextRequest, NextResponse } from "next/server";
import { db } from "@/db";
import { businesses, businessProfileViews } from "@/db/schema";
import { and, count, eq } from "drizzle-orm";
import { createHash } from "crypto";
import { consumeRateLimit, getRequestClientIp } from "@/lib/server/rate-limit";

// Bounds how many distinct visitors one address can add to one listing.
const RECORDED_VIEWS_PER_IP_PER_BUSINESS = 5;
const RECORDED_VIEWS_WINDOW_MS = 60 * 60_000;
const REQUESTS_PER_IP_PER_MINUTE = 60;

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const getUniqueViewCount = async (businessId: string) => {
  const rows = await db
    .select({ value: count() })
    .from(businessProfileViews)
    .where(eq(businessProfileViews.businessId, businessId));

  return Number(rows[0]?.value || 0);
};

const normalizeVisitorKey = (visitorKey: unknown) => {
  return typeof visitorKey === "string" ? visitorKey.trim() : "";
};

const createRequestVisitorKey = (req: NextRequest) => {
  const userAgent = req.headers.get("user-agent") || "";
  const language = req.headers.get("accept-language") || "";
  const source = [getRequestClientIp(req), userAgent, language].join("|");

  return `request:${createHash("sha256").update(source).digest("hex")}`;
};

export async function GET(req: NextRequest) {
  try {
    const businessId = req.nextUrl.searchParams.get("businessId") || "";
    if (!uuidPattern.test(businessId)) {
      return NextResponse.json({ error: "Valid business ID is required" }, { status: 400 });
    }

    return NextResponse.json({ uniqueViews: await getUniqueViewCount(businessId) });
  } catch (error) {
    console.error("Profile view count error:", error);
    return NextResponse.json({ error: "Failed to load profile views" }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const clientIp = getRequestClientIp(req);
    const requestLimit = consumeRateLimit(`profile-view:${clientIp}`, REQUESTS_PER_IP_PER_MINUTE, 60_000);
    if (!requestLimit.allowed) {
      return NextResponse.json(
        { error: "Too many requests. Please try again shortly." },
        { status: 429, headers: { "Retry-After": String(requestLimit.retryAfterSeconds) } },
      );
    }

    let body: Record<string, unknown>;
    try {
      const parsed = await req.json();
      body = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return NextResponse.json({ error: "Invalid JSON request body" }, { status: 400 });
    }

    const businessId = typeof body.businessId === "string" ? body.businessId : "";
    const normalizedVisitorKey = normalizeVisitorKey(body.visitorKey) || createRequestVisitorKey(req);

    if (!uuidPattern.test(businessId)) {
      return NextResponse.json({ error: "Valid business ID is required" }, { status: 400 });
    }

    if (normalizedVisitorKey.length < 16 || normalizedVisitorKey.length > 128) {
      return NextResponse.json({ error: "Valid visitor key is required" }, { status: 400 });
    }

    const approvedBusiness = await db.query.businesses.findFirst({
      columns: { id: true },
      where: and(eq(businesses.id, businessId), eq(businesses.status, "APPROVED")),
    });
    if (!approvedBusiness) {
      return NextResponse.json({ error: "Business not found" }, { status: 404 });
    }

    // Past the per-address allowance, still answer with the count but record nothing,
    // so rotating visitor keys from one address cannot inflate a listing's views.
    const recordLimit = consumeRateLimit(
      `profile-view-record:${clientIp}:${businessId}`,
      RECORDED_VIEWS_PER_IP_PER_BUSINESS,
      RECORDED_VIEWS_WINDOW_MS,
    );
    if (recordLimit.allowed) {
      await db
        .insert(businessProfileViews)
        .values({
          businessId,
          visitorKey: normalizedVisitorKey,
          lastViewedAt: new Date(),
        })
        .onConflictDoUpdate({
          target: [businessProfileViews.businessId, businessProfileViews.visitorKey],
          set: {
            lastViewedAt: new Date(),
          },
        });
    }

    return NextResponse.json({ uniqueViews: await getUniqueViewCount(businessId) });
  } catch (error) {
    console.error("Profile view tracking error:", error);
    return NextResponse.json({ error: "Failed to track profile view" }, { status: 500 });
  }
}
