import ts from "typescript";
import fs from "node:fs";
import path from "node:path";
export type AdminRoute = {
  method: string;
  path: string;
  file: string;
  line: number;
  direct_admin_guard: boolean;
  handler_calls: string[];
};
function files(dir: string): string[] {
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .flatMap((e) =>
      e.isDirectory()
        ? files(path.join(dir, e.name))
        : [path.join(dir, e.name)],
    )
    .filter((f) => f.endsWith(".ts"));
}
export function inventoryAdminRoutes(root = "apps/api/src"): AdminRoute[] {
  const inventory: AdminRoute[] = [];
  for (const file of files(root)) {
    const text = fs.readFileSync(file, "utf8"),
      sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    function visit(n: ts.Node) {
      if (
        ts.isCallExpression(n) &&
        ts.isPropertyAccessExpression(n.expression) &&
        ["get", "post", "patch", "put", "delete"].includes(
          n.expression.name.text,
        )
      ) {
        const [first, ...handlers] = n.arguments;
        if (
          first &&
          ts.isStringLiteral(first) &&
          /^\/api\/v1\/admin(?:\/|$)/.test(first.text)
        ) {
          const calls: string[] = [];
          function scan(x: ts.Node) {
            if (ts.isCallExpression(x) && ts.isIdentifier(x.expression))
              calls.push(x.expression.text);
            ts.forEachChild(x, scan);
          }
          handlers.forEach(scan);
          inventory.push({
            method: n.expression.name.text.toUpperCase(),
            path: first.text,
            file,
            line: sf.getLineAndCharacterOfPosition(n.getStart()).line + 1,
            direct_admin_guard: calls.includes("admin"),
            handler_calls: [...new Set(calls)],
          });
        }
      }
      ts.forEachChild(n, visit);
    }
    visit(sf);
  }

  return inventory.sort(
    (a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method),
  );
}
