import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";

function load(file, modules = {}) {
  const source = ts.transpileModule(readFileSync(new URL(file, import.meta.url), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
  }).outputText;
  const exports = {};
  new Function("require", "exports", source)((name) => {
    assert.ok(Object.hasOwn(modules, name), `Unexpected dependency: ${name}`);
    return modules[name];
  }, exports);
  return exports;
}

const search = load("../lib/search.ts");
const stock = load("../lib/productStock.ts");

test("matches space & separator variations in both directions (32 mm <-> 32mm)", () => {
  // Stored WITH space, searched WITHOUT space
  assert.equal(search.matchesSearch("32mm", ["32 mm Pvc Union"]), true);
  assert.equal(search.matchesSearch("32mm", ["32   mm Pvc Union"]), true);
  assert.equal(search.matchesSearch("32mm", ["32\u00A0mm Pvc Union"]), true);
  assert.equal(search.matchesSearch("32mm", ["32-mm Pvc Union"]), true);
  assert.equal(search.matchesSearch("32mm", ["32_mm Pvc Union"]), true);

  // Stored WITHOUT space, searched WITH space(s)
  assert.equal(search.matchesSearch("32 mm", ["32mm Pvc Union"]), true);
  assert.equal(search.matchesSearch("  32   mm  ", ["32mm Pvc Union"]), true);
  assert.equal(search.matchesSearch("32-mm", ["32mm Pvc Union"]), true);

  // Other warehouse unit formats & compound units
  assert.equal(search.matchesSearch("10 sqm", ["6c flexible cable 10sqm (9m)"]), true);
  assert.equal(search.matchesSearch("10 sq m", ["6c flexible cable 10sqm (9m)"]), true);
  assert.equal(search.matchesSearch("10sqm", ["6c flexible cable 10 sq m (9 m)"]), true);
  assert.equal(search.matchesSearch("6 c 9 m", ["6c flexible cable 10sqm (9m)"]), true);
  assert.equal(search.matchesSearch("12 v 17 ah", ["Battery (12v 17Ah)"]), true);
  assert.equal(search.matchesSearch("12v17ah", ["Battery (12 v 17 Ah)"]), true);
  assert.equal(search.matchesSearch("14 pin 24 v", ["24V Relay 14PIN"]), true);
  assert.equal(search.matchesSearch("25x32mm", ["25 x 32 mm Reducer"]), true);
  assert.equal(search.matchesSearch("25 x 32 mm", ["25x32mm Reducer"]), true);
  assert.equal(search.matchesSearch("25 x 32 mm", ["25mm x 32mm Reducer"]), true);
  assert.equal(search.matchesSearch("25×32mm", ["25x32mm Reducer"]), true);
});

test("matches SKUs, codes, zones, phones, and accidental spaces inside words", () => {
  assert.equal(search.matchesSearch("pl251", ["PL-251"]), true);
  assert.equal(search.matchesSearch("pl 251", ["PL-251"]), true);
  assert.equal(search.matchesSearch("PL-251", ["PL251"]), true);
  assert.equal(search.matchesSearch("whauh002", ["WH-AUH-002"]), true);
  assert.equal(search.matchesSearch("zone a moi", ["Zone A(MOI)"]), true);
  assert.equal(search.matchesSearch("zoneamoi", ["Zone A(MOI)"]), true);
  assert.equal(search.matchesSearch("lbend", ["50mm PVC L Bend"]), true);
  assert.equal(search.matchesSearch("flex ible", ["6c flexible cable 10sqm (9m)"]), true);
  assert.equal(search.matchesSearch("97150123", ["+971 50-123 4567"]), true);
  assert.equal(search.matchesSearch("cafe", ["Café Adapter"]), true);
});

test("supports multi-word out-of-order, cross-field, and pasted dropdown labels", () => {
  const fields = ["32 mm Pvc Union", "PL-215", "ABU DHABI Distribution Hub", "Zone A(MOI)", "ZAC2"];
  assert.equal(search.matchesSearch("union 32mm", fields), true);
  assert.equal(search.matchesSearch("32mm zac2", fields), true);
  assert.equal(search.matchesSearch("zone a 32 mm", fields), true);
  assert.equal(search.matchesSearch("32 mm Pvc Union (PL-215)", fields), true);
  assert.equal(search.matchesSearch("32mm zac9", fields), false);
});

test("avoids false positives on merged number+unit, decimals, and fractions", () => {
  // "32 mm" must NOT match "25mm ... PL-232" or "320mm" or "32.5mm"
  assert.equal(search.matchesSearch("32 mm", ["25mm Pvc Tee", "PL-232"]), false);
  assert.equal(search.matchesSearch("32 mm", ["320mm Cable Tie"]), false);
  assert.equal(search.matchesSearch("32 mm", ["32.5 mm Pipe"]), false);
  assert.equal(search.matchesSearch("32mm", ["3.2mm Wire"]), false);

  // Decimal & fraction preservation
  assert.equal(search.matchesSearch("1.5mm", ["1.5 mm Cable"]), true);
  assert.equal(search.matchesSearch("1 . 5 mm", ["1.5mm Cable"]), true);
  assert.equal(search.matchesSearch("15mm", ["1.5 mm Cable"]), false);
  assert.equal(search.matchesSearch("1.5mm", ["15mm Cable"]), false);
  assert.equal(search.matchesSearch("1/2", ["1 1/2'' Elbow SS"]), true);
  assert.equal(search.matchesSearch("1 / 2", ["1/2'' Elbow SS"]), true);
  assert.equal(search.matchesSearch("12", ["1/2'' Elbow SS"]), false);

  // Dots outside digit pairs are still ignored
  assert.equal(search.matchesSearch("cat6", ["CAT.6 UTP Cable"]), true);

  // Cross-field boundaries must not glue separate fields into fake adjacent matches
  assert.equal(search.matchesSearch("32mm", ["Item 32", "mm vendor"]), false);
});

test("handles regex metacharacters and punctuation-only queries safely", () => {
  for (const q of ["Tool [XL]", "Cable (2m)", "A+B", "SKU.*", "[", "\\", "#"]) {
    const regexes = search.buildSearchTokenRegexes(q);
    assert.ok(regexes.length >= 1);
    for (const rx of regexes) {
      assert.ok(rx.test(q), `Expected ${rx} to match ${q}`);
      assert.equal(rx.test("unrelated product"), false);
    }
  }
  assert.equal(search.matchesSearch("#", ["ISSUE #101"]), true);
  assert.equal(search.matchesSearch("#", ["ISSUE 101"]), false);
});

test("MongoDB regex patterns avoid JS \\u escapes and stay bounded for huge inputs", () => {
  const mongoRegexes = search.buildMongoTokenRegexes("32 mm union");
  assert.equal(mongoRegexes.length, 2);
  for (const descriptor of mongoRegexes) {
    assert.equal(descriptor.$options, "i");
    assert.equal(/\\u[0-9a-fA-F]{4}/.test(descriptor.$regex), false, "Must not emit JS \\uXXXX escape for PCRE2");
  }
  const rx32 = new RegExp(mongoRegexes[0].$regex, mongoRegexes[0].$options);
  assert.equal(rx32.test("32mm Pvc Union"), true);
  assert.equal(rx32.test("32 mm Pvc Union"), true);
  assert.equal(rx32.test("32-mm Pvc Union"), true);
  assert.equal(rx32.test("32\u00A0mm Pvc Union"), true);
  assert.equal(rx32.test("320mm Cable Tie"), false);
  assert.equal(rx32.test("3.2mm Wire"), false);

  const huge = "word ".repeat(2000);
  const bounded = search.buildMongoTokenRegexes(huge);
  assert.ok(bounded.length <= 10);
  for (const d of bounded) {
    assert.ok(d.$regex.length < 4000);
  }
});

test("ranks exact, prefix, and boundary matches above mid-number & secondary matches", () => {
  const items = [
    { name: "Cable Gland", sku: "CG-1", note: "Fits 32 mm pipe" },
    { name: "Ball Valve 132 mm", sku: "BV-132", note: "" },
    { name: "Ball Valve 32 mm", sku: "BV-32", note: "" },
    { name: "32 mm Pvc Union", sku: "PL-215", note: "" },
    { name: "32mm", sku: "EX-32", note: "" },
  ];
  const ranked = search.filterAndRankBySearch(
    items,
    "32mm",
    (i) => [i.name, i.sku],
    (i) => [i.note]
  );
  assert.deepEqual(
    ranked.map((i) => i.sku),
    ["EX-32", "PL-215", "BV-32", "BV-132", "CG-1"]
  );

  // Empty query returns the exact same array reference in original order
  assert.equal(search.filterAndRankBySearch(items, "   ", (i) => [i.name]), items);
});

test("GET /api/products?view=stock matches 32mm <-> 32 mm, cross-field rack, and ranks best match first", async () => {
  const id = (v) => String(v).padStart(24, "0");
  const wh = { _id: id(100), name: "ABU DHABI Distribution Hub", code: "WH-AUH-002" };
  const rack1 = { _id: id(200), name: "ZAC2", code: "C2", zoneId: { _id: id(400), name: "Zone A(MOI)", code: "ZA" } };
  const rack2 = { _id: id(201), name: "ZAB1", code: "B1", zoneId: { _id: id(400), name: "Zone A(MOI)", code: "ZA" } };
  const catalog = [
    { _id: id(1), name: "32 mm Pvc Union", sku: "PL-215", category: "Plumbing", price: 0, createdAt: "2026-11-01" },
    { _id: id(2), name: "Ball Valve 132mm", sku: "PL-132", category: "Plumbing", price: 0, createdAt: "2026-11-02" },
    { _id: id(3), name: "25mm Pvc Tee", sku: "PL-232", category: "Plumbing", price: 0, createdAt: "2026-11-03" },
    { _id: id(4), name: "32mm Pvc Elbow", sku: "PL-216", category: "Plumbing", price: 0, createdAt: "2026-11-04" },
  ];
  const entries = [
    { _id: id(301), productId: id(1), warehouseId: wh, rackId: rack1, quantity: 5, status: "LOW_STOCK" },
    { _id: id(302), productId: id(2), warehouseId: wh, rackId: rack2, quantity: 10, status: "LOW_STOCK" },
    { _id: id(303), productId: id(3), warehouseId: wh, rackId: rack1, quantity: 12, status: "AVAILABLE" },
    { _id: id(304), productId: id(4), warehouseId: wh, rackId: rack2, quantity: 3, status: "LOW_STOCK" },
  ];
  const val = (v) => (v && typeof v === "object" && "_id" in v ? v._id : v);
  function matches(record, filter) {
    return Object.entries(filter).every(([k, exp]) => {
      if (k === "$and") return exp.every((item) => matches(record, item));
      if (k === "$or") return exp.some((item) => matches(record, item));
      if (exp?.$in) return exp.$in.map(String).includes(String(val(record[k])));
      if (exp?.$regex) return new RegExp(exp.$regex, exp.$options || "").test(record[k] || "");
      return val(record[k]) === exp;
    });
  }
  const makeQuery = (rows) => {
    const q = {
      populate: () => q,
      select: () => q,
      sort: () => q,
      then: (res, rej) => Promise.resolve(rows).then(res, rej),
    };
    return q;
  };
  const { GET } = load("../app/api/products/route.ts", {
    "@/lib/mongodb": { connectDB: async () => {} },
    "@/lib/auth": { requireSessionUser: async () => ({ role: "ADMIN" }), getUserWarehouseId: () => [] },
    "@/lib/productStock": stock,
    "@/lib/productCondition": load("../lib/productCondition.ts"),
    "@/lib/search": search,
    "@/models/Product": { updateMany: async () => ({}), find: (f) => makeQuery([...catalog].reverse().filter((r) => matches(r, f))) },
    "@/models/Inventory": { find: (f) => makeQuery(entries.filter((r) => matches(r, f))) },
    "@/models/Warehouse": { find: (f) => makeQuery([wh].filter((r) => matches(r, f))) },
    "@/models/Zone": { find: (f) => makeQuery([{ _id: id(400), name: "Zone A(MOI)", code: "ZA" }].filter((r) => matches(r, f))) },
    "@/models/Rack": { find: (f) => makeQuery([rack1, rack2].filter((r) => matches(r, f))) },
    "@/models/Category": { findOne: async () => null },
    "@/models/ProductHistory": {},
    "@/models/StockMovement": {},
  });

  // Search "32mm" finds both "32 mm Pvc Union" and "32mm Pvc Elbow" first, "132mm" last, and excludes "25mm PL-232"
  const resNoSpace = await (await GET(new Request("http://localhost/api/products?view=stock&limit=10&q=32mm"))).json();
  assert.deepEqual(resNoSpace.data.map((p) => p.sku), ["PL-216", "PL-215", "PL-132"]);

  // Search "32 mm" (with space) returns identical ranked result
  const resWithSpace = await (await GET(new Request("http://localhost/api/products?view=stock&limit=10&q=32%20mm"))).json();
  assert.deepEqual(resWithSpace.data.map((p) => p.sku), ["PL-216", "PL-215", "PL-132"]);

  // Cross-field search "32mm zac2" matches only "32 mm Pvc Union" in rack ZAC2
  const resCross = await (await GET(new Request("http://localhost/api/products?view=stock&limit=10&q=32mm%20zac2"))).json();
  assert.deepEqual(resCross.data.map((p) => p.sku), ["PL-215"]);

  // SKU without hyphen "pl215" finds "PL-215"
  const resSku = await (await GET(new Request("http://localhost/api/products?view=stock&limit=10&q=pl215"))).json();
  assert.deepEqual(resSku.data.map((p) => p.sku), ["PL-215"]);
});

test("filters and ranks 5,000 products quickly", () => {
  const dataset = Array.from({ length: 5000 }, (_, i) => ({
    name: i % 50 === 0 ? `32 mm Pvc Union #${i}` : i % 75 === 0 ? `Ball Valve 32mm #${i}` : `25mm Cable Tie #${i}`,
    sku: `PL-${1000 + i}`,
    category: "Plumbing",
    rack: `ZAC${i % 10}`,
  }));
  const start = performance.now();
  const result = search.filterAndRankBySearch(
    dataset,
    "32mm",
    (item) => [item.name, item.sku],
    (item) => [item.category, item.rack]
  );
  const elapsed = performance.now() - start;
  assert.ok(result.length > 100);
  assert.ok(result[0].name.startsWith("32 mm"));
  assert.ok(elapsed < 250, `Expected <250ms for 5,000 products, got ${elapsed.toFixed(1)}ms`);
});
