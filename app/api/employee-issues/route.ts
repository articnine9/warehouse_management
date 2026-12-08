import { requireWriteUser } from "@/lib/auth";
import { connectDB } from "@/lib/mongodb";
import { getUserWarehouseId, requireSessionUser } from "@/lib/auth";
import { buildMongoFieldSearchFilter } from "@/lib/search";
import Employee from "@/models/Employee";
import EmployeeIssue, { IEmployeeIssueItem } from "@/models/EmployeeIssue";
import Inventory from "@/models/Inventory";
import Product from "@/models/Product";
import Rack from "@/models/Rack";
import Warehouse from "@/models/Warehouse";
import StockMovement from "@/models/StockMovement";

const allowedReasons = new Set([
  "INSTALLATION_WORK",
  "MAINTENANCE_AMC",
  "EQUIPMENT_REPLACEMENT",
  "OTHER",
]);

function getNextStatus(quantity: number) {
  if (quantity === 0) return "OUT_OF_STOCK";
  if (quantity <= 10) return "LOW_STOCK";
  return "AVAILABLE";
}

type PopulatedWarehouse = {
  _id: { toString(): string };
  name: string;
  code: string;
};

type EmployeeDocument = {
  _id: { toString(): string };
  employeeCode: string;
  name: string;
  phone?: string;
  email?: string;
  department: string;
  designation: string;
  status: "ACTIVE" | "INACTIVE";
  warehouseId?: PopulatedWarehouse | null;
};

function isPopulatedWarehouse(value: unknown): value is PopulatedWarehouse {
  return Boolean(
    value &&
      typeof value === "object" &&
      "_id" in value &&
      "name" in value &&
      "code" in value
  );
}

function formatEmployee(employee: EmployeeDocument) {
  const warehouse = employee.warehouseId;

  return {
    id: employee._id.toString(),
    employeeCode: employee.employeeCode,
    name: employee.name,
    phone: employee.phone || "",
    email: employee.email || "",
    department: employee.department,
    designation: employee.designation,
    status: employee.status,
    warehouse: isPopulatedWarehouse(warehouse)
      ? {
          id: warehouse._id.toString(),
          name: warehouse.name,
          code: warehouse.code,
        }
      : null,
  };
}

export async function GET(request: Request) {
  try {
    await connectDB();
    const currentUser = await requireSessionUser();

    void Product;
    void Rack;
    void Warehouse;
    void Inventory;

    const { searchParams } = new URL(request.url);
    const query = searchParams.get("q") || searchParams.get("search");

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const filter: Record<string, any> = {};

    if (query?.trim()) {
      const searchFilter = buildMongoFieldSearchFilter(query, [
        "issueNumber",
        "employeeName",
        "employeeEmail",
        "employeePhone",
        "employeeDepartment",
        "reason",
        "siteName",
        "issuedByName",
        "items.productName",
        "items.sku",
        "items.serialNumber",
        "items.warehouseName",
        "items.rackName",
      ]);
      if (searchFilter) {
        Object.assign(filter, searchFilter);
      }
    }

    if (currentUser.role === "STAFF") {
      filter.issuedBy = currentUser._id;
    }

    const [issues, employees] = await Promise.all([
      EmployeeIssue.find(filter).sort({ createdAt: -1 }).lean(),
      Employee.find({})
        .populate("warehouseId", "name code")
        .sort({ status: 1, employeeCode: 1 })
        .lean(),
    ]);

    return Response.json({
      success: true,
      data: issues,
      employees: employees.map((employee) => formatEmployee(employee as unknown as EmployeeDocument)),
    });
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") {
      return Response.json({ success: false, message: "Not authenticated" }, { status: 401 });
    }

    console.error("GET /api/employee-issues error:", error);
    return Response.json(
      {
        success: false,
        message: "Failed to fetch employee issues",
        error: error instanceof Error ? error.message : String(error),
      },
      { status: 500 }
    );
  }
}

export async function POST(request: Request) {
  try {
    await connectDB();
    const currentUser = await requireWriteUser();

    void Product;
    void Rack;
    void Warehouse;

    const body = await request.json();
    const employeeId = body.employeeId?.trim();
    const reason = allowedReasons.has(body.reason) ? body.reason : "INSTALLATION_WORK";
    const siteName = body.siteName?.trim() || "";
    const notes = body.notes?.trim() || "";
    const items = body.items;

    if (!employeeId) {
      return Response.json({ success: false, message: "Please select an employee" }, { status: 400 });
    }

    if (!Array.isArray(items) || items.length === 0) {
      return Response.json(
        { success: false, message: "Please add at least one product" },
        { status: 400 }
      );
    }

    const employee = await Employee.findOne({ _id: employeeId, status: "ACTIVE" });

    if (!employee) {
      return Response.json(
        { success: false, message: "Selected employee was not found or is inactive" },
        { status: 404 }
      );
    }

    const staffWarehouseId = getUserWarehouseId(currentUser);
    const requestedQuantityByInventory = new Map<string, number>();

    for (const item of items) {
      const inventoryId = String(item.inventoryId || "");
      const quantity = Number(item.quantity);
      if (!inventoryId || !Number.isInteger(quantity) || quantity <= 0) {
        return Response.json(
          { success: false, message: "Invalid product or quantity" },
          { status: 400 }
        );
      }
      requestedQuantityByInventory.set(
        inventoryId,
        (requestedQuantityByInventory.get(inventoryId) || 0) + quantity
      );
    }

    // A quantity split creates two lines for one inventory record. Validate the
    // combined request before deducting either line so a bad split cannot leave
    // stock partially deducted.
    const stockRows = await Inventory.find({
      _id: { $in: [...requestedQuantityByInventory.keys()] },
    })
      .select("_id quantity warehouseId")
      .lean();

    if (stockRows.length !== requestedQuantityByInventory.size) {
      return Response.json(
        { success: false, message: "One or more selected inventory items were not found" },
        { status: 404 }
      );
    }

    for (const stockRow of stockRows) {
      const inventoryId = String(stockRow._id);
      const requestedQuantity = requestedQuantityByInventory.get(inventoryId) || 0;
      if (
        currentUser.role === "STAFF" &&
        staffWarehouseId &&
        String(stockRow.warehouseId) !== staffWarehouseId.toString()
      ) {
        return Response.json(
          { success: false, message: "You can issue products only from your assigned warehouse" },
          { status: 403 }
        );
      }
      if (stockRow.quantity < requestedQuantity) {
        return Response.json(
          {
            success: false,
            message: `Insufficient stock. Available: ${stockRow.quantity}, Requested: ${requestedQuantity}`,
          },
          { status: 400 }
        );
      }
    }

    const issueItems: IEmployeeIssueItem[] = [];
    let totalQuantity = 0;
    let totalValue = 0;

    for (const item of items) {
      const inventoryId = item.inventoryId;
      const qtyNum = Number(item.quantity);

      if (!inventoryId || !Number.isInteger(qtyNum) || qtyNum <= 0) {
        return Response.json(
          { success: false, message: "Invalid product or quantity" },
          { status: 400 }
        );
      }

      const inventory = await Inventory.findById(inventoryId)
        .populate("productId")
        .populate("warehouseId")
        .populate("rackId");

      if (!inventory) {
        return Response.json(
          { success: false, message: `Inventory item not found for ID ${inventoryId}` },
          { status: 404 }
        );
      }

      if (
        currentUser.role === "STAFF" &&
        staffWarehouseId &&
        inventory.warehouseId._id.toString() !== staffWarehouseId.toString()
      ) {
        return Response.json(
          { success: false, message: "You can issue products only from your assigned warehouse" },
          { status: 403 }
        );
      }

      if (inventory.quantity < qtyNum) {
        const productName =
          typeof inventory.productId === "object" && "name" in inventory.productId
            ? inventory.productId.name
            : "Selected product";
        return Response.json(
          {
            success: false,
            message: `Insufficient stock for "${productName}". Available: ${inventory.quantity}, Requested: ${qtyNum}`,
          },
          { status: 400 }
        );
      }

      const product = inventory.productId as typeof Product.prototype;
      const warehouse = inventory.warehouseId as typeof Warehouse.prototype;
      const rack = inventory.rackId as typeof Rack.prototype;
      const unitPrice = Number(product.price) || 0;
      const lineValue = unitPrice * qtyNum;

      const newQty = inventory.quantity - qtyNum;
      inventory.quantity = newQty;
      inventory.status = getNextStatus(newQty);
      await inventory.save();

      totalQuantity += qtyNum;
      totalValue += lineValue;

      const warrantyMonths = Number(item.warrantyMonths) || 0;
      const warrantyStartDate = item.warrantyStartDate ? new Date(item.warrantyStartDate) : new Date();
      let warrantyEndDate = item.warrantyEndDate ? new Date(item.warrantyEndDate) : undefined;
      if (!warrantyEndDate && warrantyMonths > 0) {
        warrantyEndDate = new Date(warrantyStartDate);
        warrantyEndDate.setMonth(warrantyEndDate.getMonth() + warrantyMonths);
      }

      const serviceIntervalMonths = Number(item.serviceIntervalMonths) || 0;

      const isReusable = item.productType === "REUSABLE";
      const returnDueDays = isReusable
        ? Math.max(1, Number(item.returnDueDays) || 30)
        : 0;
      const returnDueDate = isReusable
        ? item.returnDueDate
          ? new Date(item.returnDueDate)
          : new Date(Date.now() + returnDueDays * 86400000)
        : undefined;

      issueItems.push({
        inventoryId: inventory._id,
        productId: product._id,
        productName: product.name || "Product",
        sku: product.sku || "N/A",
        productType: isReusable ? "REUSABLE" : "NON_REUSABLE",
        returnDueDays,
        returnDueDate,
        lastRenewedDate: undefined,
        renewalCount: 0,
        renewalHistory: [],
        warehouseId: warehouse._id,
        warehouseName: warehouse.name || "Warehouse",
        rackId: rack._id,
        rackName: rack.name || "Rack",
        quantity: qtyNum,
        unitPrice,
        totalValue: lineValue,
        serialNumber: item.serialNumber?.trim() || undefined,
        warrantyMonths,
        warrantyStartDate,
        warrantyEndDate,
        serviceIntervalMonths,
        serviceCount: 0,
        serviceHistory: [],
        holdingStatus: item.holdingStatus || "ACTIVE",
        serviceNotes: item.serviceNotes?.trim() || undefined,
      });
    }

    const now = new Date();
    const dateStr = now.toISOString().slice(0, 10).replace(/-/g, "");
    const randomSuffix = Math.floor(1000 + Math.random() * 9000);
    const issueNumber = `EMP-${dateStr}-${randomSuffix}`;

    const newIssue = await EmployeeIssue.create({
      issueNumber,
      employeeId: employee._id,
      employeeName: employee.name,
      employeeEmail: employee.email || "",
      employeePhone: employee.phone || "",
      employeeDepartment: employee.department || "",
      reason,
      siteName,
      items: issueItems,
      totalItems: issueItems.length,
      totalQuantity,
      totalValue,
      notes,
      issuedBy: currentUser._id,
      issuedByName: currentUser.name,
    });

    // Log Outward Stock Movement for each item
    try {
      for (const item of issueItems) {
        await StockMovement.create({
          productId: item.productId,
          productName: item.productName,
          sku: item.sku,
          warehouseId: item.warehouseId,
          warehouseName: item.warehouseName,
          rackId: item.rackId,
          rackName: item.rackName,
          productType: item.productType,
          movementType: "OUTWARD",
          reason: "EMPLOYEE_ISSUE",
          quantity: item.quantity,
          unitPrice: item.unitPrice,
          totalValue: item.totalValue,
          serialNumber: item.serialNumber,
          referenceId: newIssue._id.toString(),
          referenceNumber: `ISSUE #${issueNumber}`,
          entityName: `${employee.name} (${employee.department || "Staff"})`,
          entityId: employee._id.toString(),
          notes: notes || `Issued for ${reason}`,
          performedBy: currentUser._id,
          performedByName: currentUser.name,
        });
      }
    } catch (logErr) {
      console.error("Failed to log stock movements in POST employee-issues:", logErr);
    }

    return Response.json(
      {
        success: true,
        message: "Employee issue saved and stock updated successfully",
        data: newIssue,
      },
      { status: 201 }
    );
  } catch (error) {
    if (error instanceof Error && error.message === "FORBIDDEN") {
      return Response.json({ success: false, message: "This account has view-only access" }, { status: 403 });
    }
    if (error instanceof Error && error.message === "UNAUTHORIZED") {
      return Response.json({ success: false, message: "Not authenticated" }, { status: 401 });
    }

    console.error("POST /api/employee-issues error:", error);
    return Response.json(
      {
        success: false,
        message: "Failed to issue products to employee",
        error: error instanceof Error ? error.message : String(error),
      },
      { status: 500 }
    );
  }
}
