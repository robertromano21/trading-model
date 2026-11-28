import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createPaperModels } from "./paper-models.js";
import { createPaperPromotion } from "./paper-promotion.js";

const root = fileURLToPath(new URL("../", import.meta.url));
const localEnv = join(root, ".env.local");
if (existsSync(localEnv)) process.loadEnvFile(localEnv);
const dataDir = resolve(process.env.PRICES_DATA_DIR || join(root, "Massive"));
const promotion = createPaperPromotion({ dataDir, paperModels: createPaperModels(dataDir) });
const result = promotion.review({ background: true });
console.log(`Managed paper promotion: ${result.state ?? result.summary.phase}`);
