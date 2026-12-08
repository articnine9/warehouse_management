import { NextRequest } from "next/server";
import mongoose from "mongoose";
import { connectDB } from "@/lib/mongodb";
import { buildMongoTokenRegexes, prepareSearchQuery, scoreSearchMatch } from "@/lib/search";
import Inventory from "@/models/Inventory";
import Product from "@/models/Product";
import Warehouse from "@/models/Warehouse";
import Zone from "@/models/Zone";
import Rack from "@/models/Rack";

type InventorySearchFilter = {
  warehouseId?: string | mongoose.Types.ObjectId;
  rackId?: string | mongoose.Types.ObjectId;
  status?: "AVAILABLE" | "LOW_STOCK" | "OUT_OF_STOCK" | string;
  productId?: { $in: mongoose.Types.ObjectId[] };
  $or?: Record<string, unknown>[];
  $and?: Record<string, unknown>[];
};

export async function GET(request: NextRequest) {
  try {
    await connectDB();

    void Product;
    void Warehouse;
    void Zone;
    void Rack;

    const { searchParams } = new URL(request.url);
    const query = searchParams.get("query") || searchParams.get("q") || "";
    const warehouseId = searchParams.get("warehouseId");
    const rackId = searchParams.get("rackId");
    const status = searchParams.get("status");

    const filter: InventorySearchFilter = {};

    if (warehouseId) {
      filter.warehouseId = warehouseId;
    }

    if (rackId) {
      filter.rackId = rackId;
    }

    if (status) {
      filter.status = status;
    }

    if (query.trim()) {
      const tokenRegexes = buildMongoTokenRegexes(query);
      const tokenOrClauses = await Promise.all(
        tokenRegexes.map(async (regex) => {
          const [matchingProducts, matchingWarehouses, matchingZones, matchingRacks] =
            await Promise.all([
              Product.find({
                $or: [
                  { name: regex },
                  { sku: regex },
                  { category: regex },
                  { sellerName: regex },
                  { serialNumber: regex },
                ],
              }).select("_id"),
              Warehouse.find({ $or: [{ name: regex }, { code: regex }] }).select("_id"),
              Zone.find({ $or: [{ name: regex }, { code: regex }] }).select("_id"),
              Rack.find({ $or: [{ name: regex }, { code: regex }] }).select("_id"),
            ]);

          const zIds = matchingZones.map((z) => z._id);
          const racksInZones = zIds.length
            ? await Rack.find({ zoneId: { $in: zIds } }).select("_id")
            : [];
          const rackIds = [
            ...matchingRacks.map((r) => r._id),
            ...racksInZones.map((r) => r._id),
          ];

          return [
            { productId: { $in: matchingProducts.map((p) => p._id) } },
            { warehouseId: { $in: matchingWarehouses.map((w) => w._id) } },
            { rackId: { $in: rackIds } },
          ];
        })
      );

      if (tokenOrClauses.length === 1) {
        filter.$or = tokenOrClauses[0];
      } else if (tokenOrClauses.length > 1) {
        filter.$and = tokenOrClauses.map((clauses) => ({ $or: clauses }));
      }
    }

    const inventory = await Inventory.find(filter as any)
      .populate("productId", "name sku category price sellerName serialNumber")
      .populate("warehouseId", "name code")
      .populate("rackId", "name code")
      .sort({ createdAt: -1 });

    const prepared = prepareSearchQuery(query);
    const ranked =
      !prepared.isEmpty && inventory.length > 1
        ? [...inventory]
            .map((item) => {
              const p = item.productId as any;
              const w = item.warehouseId as any;
              const r = item.rackId as any;
              return {
                item,
                score: scoreSearchMatch(
                  prepared,
                  [p?.name, p?.sku],
                  [p?.category, p?.sellerName, p?.serialNumber, w?.name, w?.code, r?.name, r?.code]
                ),
              };
            })
            .sort((a, b) => b.score - a.score)
            .map((entry) => entry.item)
        : inventory;

    return Response.json({
      success: true,
      data: ranked,
      count: ranked.length,
    });
  } catch (error) {
    console.error("GET inventory search error:", error);

    return Response.json(
      {
        success: false,
        message: "Failed to search inventory",
        error: error instanceof Error ? error.message : String(error),
      },
      { status: 500 }
    );
  }
}
