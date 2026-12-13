import { readdirSync, readFileSync } from "node:fs";
import { validate } from "./sdk/sdk.ts";
for (const file of readdirSync("manifests")) {
  const m = validate(JSON.parse(readFileSync("manifests/" + file, "utf8")));
  if (file !== m.id + ".json") throw Error("标识与文件名不一致");
  console.log(m.id, m.version);
}
