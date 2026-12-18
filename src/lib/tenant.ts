import { Prisma } from "@prisma/client";

type Args = Record<string, unknown>;

const models = new Map(Prisma.dmmf.datamodel.models.map((m) => [m.name, m]));
export const TENANT_MODELS: ReadonlySet<string> = new Set(
  Prisma.dmmf.datamodel.models
    .filter((m) => m.fields.some((f) => f.name === "firmId"))
    .map((m) => m.name),
);

const APPEND_ONLY = new Set(["AuditLog", "ActivityLog"]);
const FILTERED = new Set([
  "findUnique",
  "findUniqueOrThrow",
  "findFirst",
  "findFirstOrThrow",
  "findMany",
  "count",
  "aggregate",
  "groupBy",
  "update",
  "updateMany",
  "updateManyAndReturn",
  "delete",
  "deleteMany",
  "upsert",
]);
const CREATES = new Set(["create", "createMany", "createManyAndReturn"]);
const CHANGES = new Set([
  "update",
  "updateMany",
  "updateManyAndReturn",
  "upsert",
  "delete",
  "deleteMany",
]);

export class TenantViolation extends Error {}

/**
 * Relations inside `data` can move a row to another firm (`connect` copies the other row's firm_id),
 * so only scalar ids are allowed, plus nested creates of children under their parent.
 */
function checkData(modelName: string, data: unknown, nested: boolean): void {
  if (Array.isArray(data)) return data.forEach((item) => checkData(modelName, item, nested));
  if (!data || typeof data !== "object") return;
  const model = models.get(modelName)!;
  for (const [key, value] of Object.entries(data as Args)) {
    if (value === undefined) continue;
    if (nested && key === "firmId")
      throw new TenantViolation("firmId cannot be set in nested data");
    const field = model.fields.find((f) => f.name === key);
    if (field?.kind !== "object") continue;
    const operations = Object.entries((value ?? {}) as Args);
    if (!field.isList || operations.some(([op]) => op !== "create" && op !== "createMany")) {
      throw new TenantViolation(`Set ids directly instead of writing the "${key}" relation`);
    }
    for (const [op, payload] of operations) {
      const rows = op === "createMany" ? (payload as Args).data : payload;
      checkData(field.type, rows, true);
    }
  }
}

function withoutFirm(data: unknown): Args {
  const copy = { ...(data as Args) };
  delete copy.firmId;
  return copy;
}

/** Returns the arguments that are safe to run for this firm, or throws. */
export function scopeArgs(model: string, operation: string, args: Args, firmId: string): Args {
  const next: Args = { ...args };

  if (model === "Firm") {
    // A firm may read and update only its own row. Creating and deleting firms is a platform action.
    if (
      !["findUnique", "findUniqueOrThrow", "findFirst", "findFirstOrThrow", "update"].includes(
        operation,
      )
    ) {
      throw new TenantViolation(`Firm.${operation} is not allowed`);
    }
    next.where = { ...(args.where as Args), id: firmId };
    if (operation === "update") checkData(model, args.data, false);
    return next;
  }

  if (!TENANT_MODELS.has(model)) {
    // Templates and statutory rates are shared reference data: read only.
    const readable = model === "WorkflowTemplate" || model === "StatutoryRate";
    if (readable && operation.startsWith("find")) return next;
    throw new TenantViolation(`${model}.${operation} is not available to a firm`);
  }
  if (APPEND_ONLY.has(model) && CHANGES.has(operation)) {
    throw new TenantViolation(`${model} is append only`);
  }
  if (!FILTERED.has(operation) && !CREATES.has(operation)) {
    throw new TenantViolation(`${model}.${operation} is not supported`);
  }

  if (FILTERED.has(operation)) next.where = { ...(args.where as Args), firmId };

  if (CREATES.has(operation)) {
    checkData(model, args.data, false);
    const stamp = (row: unknown) => ({ ...(row as Args), firmId });
    next.data = Array.isArray(args.data) ? args.data.map(stamp) : stamp(args.data);
  } else if (operation === "upsert") {
    checkData(model, args.create, false);
    checkData(model, args.update, false);
    next.create = { ...(args.create as Args), firmId };
    next.update = withoutFirm(args.update);
  } else if (operation.startsWith("update")) {
    checkData(model, args.data, false);
    next.data = withoutFirm(args.data);
  }
  return next;
}
